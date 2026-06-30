import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type } from "arktype";
import { isGuardedModeName, partitionStatefulDestroy } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { resolveWithinCwd } from "#app/mcp/pathSafety";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import {
  type CostBreakdown,
  classifyCostEscalation,
  computeCostDelta,
  infracostBaseline,
  parseInfracostBreakdown,
  parseInfracostResources,
  runInfracostBreakdown,
} from "#app/mcp/terraform/cost";
import { checkVersionCurrency } from "#app/mcp/terraform/currency";
import {
  classifyRefusal,
  clusterByLocation,
  computeConfidence,
  docUrlsForGroup,
  type PreventiveControl,
  preventiveControlFor,
  ruleDocUrl,
} from "#app/mcp/terraform/decisions";
import {
  buildSarifReport,
  parseFindingsFile,
} from "#app/mcp/terraform/findings";
import { resolveRoots } from "#app/mcp/terraform/paths";
import {
  aggregatePlans,
  classifyDestructive,
  comparePlanStability,
  computeBlastRadius,
  isPureMovePlan,
  type PlanSummary,
  parseTerraformPlanJson,
  type RootPlan,
} from "#app/mcp/terraform/plan";
import {
  fetchModuleDetail,
  searchRegistryModules,
  splitModuleAddress,
} from "#app/mcp/terraform/registry";
import { riskScore, topRisks } from "#app/mcp/terraform/risk";
import { runScannersCached } from "#app/mcp/terraform/scannerCache";
import {
  changedTerraformFiles,
  checkArgumentsAgainstSchema,
  collectProviderRequirements,
  computeRegressions,
  computeRemediationVerdict,
  partitionByKey,
  regressionIdsByKey,
  runScanners,
  scanFmt,
  scanTflint,
  scanValidate,
} from "#app/mcp/terraform/scanners";
import { run } from "#app/mcp/terraform/subprocess";
import {
  auditNativeSkips,
  suppressConcerns,
} from "#app/mcp/terraform/suppressions";
import {
  type Concern,
  concernKeyOf,
  dedupe,
  isTerraformConcern,
  SEVERITY_RANK,
  type Severity,
  skipped,
  skipResult,
  sortConcerns,
} from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { registryHosts, resolveModuleCredentialEnv } from "#app/utils/registryAuth";
import { resolveToolSelection } from "#app/utils/toolSelection";

export const TerraformScanParams = type({
  "scan_scope?": type("'full' | 'diff'").describe(
    "'full' (default) scans the whole workspace; 'diff' limits concerns to Terraform files changed vs the base branch.",
  ),
  "severity_threshold?": type(
    "'critical' | 'high' | 'medium' | 'low' | 'info'",
  ).describe(
    "minimum severity to report (default: low). 'info' includes everything.",
  ),
  "group_by?": type("'file' | 'rule'").describe(
    "'file' (default) makes one group per file (smaller blast radius per PR). 'rule' groups a single rule's concerns across ALL files into one group — use for sweeping, low-risk rules (e.g. 'add tags everywhere') so they become one PR instead of many.",
  ),
  "download_external_modules?": type("boolean").describe(
    "default false. When true, checkov resolves and scans INSIDE registry/git modules — REQUIRED for the refactor b.4 path (adopting a third-party module): scanning with it OFF would stop looking inside the adopted module and silently drop its findings (a false ✗→✓ / 'finding-laundering'). Leave off for normal Terraform-only scans (faster, offline).",
  ),
});

export function TerraformScanTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_scan",
    description:
      "Scan the Terraform in the workspace against best practices using the deterministic check tools " +
      "(terraform fmt, terraform validate, tflint, trivy, checkov). Returns a stable, severity-ranked " +
      "list of `concerns` — each is one best-practice issue with a content-derived `id`, the producing " +
      "`source`, `rule_id`, `severity`, the `location` (file + line), and a `remediation_hint`. Concerns " +
      "are also rolled up into `groups` (one per file): different scanners flag the same defect under " +
      "different rule ids, so remediate ONE group per PR (its `id` is the branch/PR key; its `concern_ids` " +
      "are what the ✗→✓ re-scan must confirm cleared) rather than one PR per concern. Scanners that aren't " +
      "installed are reported as skipped (they never fail the scan). Also returns `co_located` (concerns " +
      "different scanners flagged at the same file:line — fix as ONE canonical change), " +
      "`refusal_candidates` (concerns whose fix needs a human decision — prefer a structured refusal over " +
      "guessing), and `prevention` (a CI guardrail per rule that stops it recurring).",
    parameters: TerraformScanParams,
    execute: execute(
      async ({
        scan_scope,
        severity_threshold,
        group_by,
        download_external_modules,
      }) => {
        const cwd = ctx.payload.cwd ?? process.cwd();
        // precedence: explicit tool arg > the run's configured severity_threshold > "low"
        const configured = ctx.payload.severityThreshold as
          | Severity
          | undefined;
        const threshold: Severity = severity_threshold ?? configured ?? "low";
        const minRank = SEVERITY_RANK[threshold];
        const scope = scan_scope ?? ctx.payload.scanScope ?? "full";

        // the unified tool selection (licence gate + allow/deny) and the optional
        // module credentials (git-transport + private-registry token), both derived
        // from the run payload so the scan and its ✗→✓ verification re-scan see the
        // identical toolchain.
        const selection = resolveToolSelection(ctx.payload);
        const terraformEnv = resolveModuleCredentialEnv(ctx.payload, {
          sshKeyDir: ctx.tmpdir,
        });
        if (selection.unknownTokens.length > 0) {
          log.warning(
            `» tools_enabled: ignoring unrecognised tool(s) [${selection.unknownTokens.join(", ")}]`,
          );
        }

        // read-only scan path: cache by Terraform-tree content hash so a repeated
        // scan on an UNCHANGED tree is instant. Self-invalidating (any edit busts the
        // hash). The ✗→✓ verifier below uses runScanners DIRECTLY — never the cache —
        // so verification always re-scans fresh.
        const outcomes = runScannersCached(cwd, {
          selection,
          terraformEnv,
          downloadExternalModules: download_external_modules,
        });

        // diff scope: keep only concerns in Terraform files changed vs the base.
        let scopeNote: string | undefined;
        let changed: Set<string> | null = null;
        if (scope === "diff") {
          changed = changedTerraformFiles(cwd);
          if (changed === null) {
            scopeNote =
              "diff scope requested but the base branch could not be determined — scanned full instead";
          }
        }
        const inScope = (c: Concern): boolean =>
          changed === null
            ? true
            : changed.has(
                c.location.file.replace(/\\/g, "/").replace(/^\.\//, ""),
              );

        // grouping mode: by-file (default, smaller per-PR blast radius) or
        // by-rule (one PR per rule across all files — for sweeping low-risk rules).
        const grouping = group_by ?? ctx.payload.grouping ?? "file";
        const autonomyThreshold =
          (ctx.payload.autonomyThreshold as Severity | undefined) ?? "high";
        // shared concerns→result pipeline (baseline capture, filter, suppress, group,
        // batch, tally) — also backs read_findings so both stay source-agnostic.
        const result = buildConcernResult(
          ctx,
          outcomes.flatMap((o) => o.concerns),
          {
            cwd,
            minRank,
            grouping,
            autonomyThreshold,
            inScope,
          },
        );
        const {
          active,
          suppressed,
          groups,
          batchPlan,
          bySeverity: by_severity,
        } = result;
        // the reported (post-filter) set — read at end-of-run by finalizeSuccessRun
        // to emit the SARIF artifact + findings outputs.
        ctx.toolState.lastScanConcerns = result.annotated;

        // Native scanner-skip directives (#checkov:skip / #tfsec:ignore / #trivy:ignore)
        // are honoured by their OWN scanner — so the finding never reaches Terramend's
        // gate or posture. Surface the ORPHANS (a skip with no corresponding concern)
        // so a directive that silently hides a real issue stays auditable. Matched
        // against the raw scan set (pre-threshold) so a below-threshold concern that
        // DID fire isn't reported as a false orphan.
        const nativeSkipAudit = auditNativeSkips(
          walkTfFiles(cwd),
          outcomes.flatMap((o) => o.concerns),
          (rel) => {
            try {
              return readFileSync(join(cwd, rel), "utf-8");
            } catch {
              return null;
            }
          },
        );

        // concerns different scanners flagged at the same file:line (one
        // canonical fix); concerns whose fix needs a human decision (prefer
        // a structured refusal); the preventive control per distinct rule.
        const coLocated = clusterByLocation(active);
        const refusalCandidates = active
          .map((c) => ({ id: c.id, ...classifyRefusal(c) }))
          .filter((r) => r.refuse)
          .map((r) => ({ concern_id: r.id, reason: r.reason }));
        const prevention: Record<string, PreventiveControl> = {};
        for (const c of active) {
          if (prevention[c.rule_id]) continue;
          const control = preventiveControlFor(c);
          if (control) prevention[c.rule_id] = control;
        }

        const ran = outcomes.filter((o) => o.ran).map((o) => o.source);
        const skippedScanners = outcomes
          .filter((o) => !o.ran)
          .map((o) => ({ source: o.source, reason: o.skipped_reason }));

        log.info(
          `» terraform_scan: ${active.length} concern(s) ≥ ${threshold} from [${ran.join(", ")}] ` +
            `(${groups.length} ${grouping}-group(s))` +
            (suppressed.length ? ` (${suppressed.length} suppressed)` : "") +
            (skippedScanners.length
              ? ` (skipped: ${skippedScanners.map((s) => s.source).join(", ")})`
              : ""),
        );

        return toolOk({
          scanned_dir: cwd,
          scope: changed === null ? "full" : "diff",
          ...(scopeNote ? { scope_note: scopeNote } : {}),
          grouping,
          scanners_ran: ran,
          scanners_skipped: skippedScanners,
          // licence-aware tool posture: which non-permissive tools are off
          // for want of an explicit opt-in, and which were explicitly disabled.
          tool_selection: {
            licence_gated: selection.gated,
            disabled: selection.disabled,
          },
          summary: {
            total: active.length,
            suppressed: suppressed.length,
            groups: groups.length,
            by_severity,
          },
          groups: groups.map((g) => ({
            ...g,
            doc_urls: docUrlsForGroup(g, active),
          })),
          batch_plan: batchPlan,
          // cross-tool co-location, refusal candidates, prevention.
          co_located: coLocated,
          refusal_candidates: refusalCandidates,
          prevention,
          top_risks: topRisks(active, 5),
          concerns: active.map((c) => ({
            ...c,
            doc_url: ruleDocUrl(c),
            risk_score: riskScore(c),
          })),
          ...(nativeSkipAudit.orphans.length
            ? {
                orphan_native_skips: nativeSkipAudit.orphans.map((s) => ({
                  file: s.file,
                  line: s.line,
                  tool: s.tool,
                  rule: s.rule,
                  reason: s.reason,
                  ...(s.expires ? { expires: s.expires } : {}),
                })),
              }
            : {}),
          ...(suppressed.length
            ? {
                suppressed: suppressed.map((c) => ({
                  id: c.id,
                  rule_id: c.rule_id,
                  severity: c.severity,
                  location: c.location,
                  suppression: c.suppression,
                })),
              }
            : {}),
        });
      },
    ),
  });
}

export const TerraformValidateParams = type({
  "paths?": type.string
    .array()
    .describe(
      "optional list of file globs/paths to limit fmt+lint to; omit to check the whole workspace",
    ),
});

export function TerraformValidateTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_validate",
    description:
      "Fast pre-PR gate. Runs `terraform fmt -check`, `terraform validate` (per Terraform root — " +
      "multi-root aware, see `roots_validated`), and `tflint` over the " +
      "workspace and returns whether the Terraform is well-formed and idiomatic. Also reports `providers` " +
      "— the pinned provider requirements (name + source + version constraint + resolved `major`): " +
      "honour the pinned major when writing a fix, because argument names and valid blocks differ across " +
      "provider majors, and a 'correct' fix for the wrong major just breaks `plan`. Call this AFTER " +
      "applying a fix and BEFORE opening a PR — never open a PR whose `terraform_validate` did not pass.",
    parameters: TerraformValidateParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // honour the same licence gate + module-fetch credential as
      // terraform_scan: tflint (MPL-2.0) runs only when opted in; validate's init
      // gets the credential so a private cross-repo module resolves.
      const selection = resolveToolSelection(ctx.payload);
      const terraformEnv = resolveModuleCredentialEnv(ctx.payload, {
        sshKeyDir: ctx.tmpdir,
      });
      // `terraform validate` runs per-root (multi-root aware); fmt + tflint are
      // recursive over the whole tree.
      const fmtOutcome = scanFmt(cwd);
      const validateOutcome = scanValidate(cwd, terraformEnv);
      const tflintOutcome = selection.enabled("tflint")
        ? scanTflint(cwd)
        : skipped(
            "tflint",
            selection.offReason("tflint") ?? "disabled by tools_enabled",
          );

      // PRE-EXISTING `terraform fmt` drift (captured by the pre-fix scan, before
      // any edit) is not this run's to fix: forcing a whole-file reformat to
      // clear style drift the file already had is exactly what bloats a scoped
      // remediation diff. Such drift is surfaced as advisory `preexisting_fmt_drift`
      // and kept out of the `passed` gate; only NEW drift (a file the agent's
      // edit left unformatted) gates. With no baseline captured (validate called
      // before any scan), fall back to gating on all drift — pre-change behaviour.
      const baselineDrift = ctx.toolState.baselineFmtDriftFiles;
      const isPreexisting = (c: (typeof fmtOutcome.concerns)[number]) =>
        baselineDrift?.includes(c.location.file) ?? false;
      const gatingFmtConcerns = fmtOutcome.concerns.filter(
        (c) => !isPreexisting(c),
      );
      const preexistingFmtDrift = [
        ...new Set(
          fmtOutcome.concerns.filter(isPreexisting).map((c) => c.location.file),
        ),
      ];

      const remaining = sortConcerns(
        dedupe([
          ...gatingFmtConcerns,
          ...validateOutcome.concerns,
          ...tflintOutcome.concerns,
        ]),
      );
      const ran = [fmtOutcome, validateOutcome, tflintOutcome]
        .filter((c) => c.ran)
        .map((c) => c.source);
      // count of roots where terraform ran but `validate -json` couldn't be
      // parsed — a real failure, not a clean tree. We genuinely don't know if
      // those roots are valid, so `passed` must fail closed below rather than
      // silently treating an un-validated root as passing.
      const unvalidatedRoots = validateOutcome.unvalidated ?? 0;
      // surface the pinned provider majors so the fix targets the right
      // argument schema (deterministic, read straight from required_providers).
      const providers = collectProviderRequirements(cwd);
      const roots = resolveRoots(cwd).map((r) => r.relDir || ".");
      // cross-check the arguments actually written in the workspace
      // against the INSTALLED provider's schema, so an argument that's invalid
      // for the pinned provider major (a "correct" fix for the wrong version) is
      // caught here, before the PR, instead of surfacing as a `plan` failure.
      // Deterministic and degrades green (omitted) when the schema isn't
      // available (terraform not installed / dir not init-ed).
      const schemaCheck = checkArgumentsAgainstSchema(cwd);
      return toolOk({
        // `passed` stays gated on fmt + validate + tflint only — those are
        // authoritative (fmt counts only NEW drift; see preexisting_fmt_drift).
        // The schema cross-check is a high-signal ADVISORY (a conservative HCL
        // parse), surfaced separately so a parser edge case can never wrongly
        // block a valid fix. Fails closed when a root ran but couldn't be
        // validated: an un-validated root is "unknown", not "clean".
        passed: remaining.length === 0 && unvalidatedRoots === 0,
        checks_ran: ran,
        // true when ≥1 Terraform root could not be validated (terraform ran but
        // its `-json` output was unparseable). When set, `passed` is false even
        // with no remaining_issues — re-run after fixing the root's init/state,
        // or inspect it by hand; do NOT treat the clean issue list as a pass.
        validate_incomplete: unvalidatedRoots > 0,
        remaining_issues: remaining,
        // ADVISORY (does not gate `passed`): files that already failed
        // `terraform fmt` at the pre-fix baseline. Reformatting them would pull
        // unrelated lines into a scoped fix — leave them, or sweep repo-wide
        // formatting in a separate `fix rule terraform-fmt` PR.
        preexisting_fmt_drift: preexistingFmtDrift,
        providers,
        // arguments written in the workspace that are NOT in the
        // installed provider's schema (would break `plan` on the pinned major).
        // `schema_checked` is false when the schema was unavailable (terraform
        // not installed / dir not init-ed) — then `unknown_arguments` is empty
        // and you should rely on `terraform_plan` to catch a bad argument.
        schema_checked: schemaCheck.checked,
        unknown_arguments: schemaCheck.unknown_arguments,
        // the Terraform roots `validate` covered (each was init+validate'd).
        roots_validated: roots,
      });
    }),
  });
}

export const TerraformVerifyRemediationParams = type({
  concern_ids: type.string
    .array()
    .describe(
      "the `concern_ids` of the group being remediated (from the original terraform_scan). the tool re-runs the scanners and reports which are now resolved vs still present.",
    ),
  "download_external_modules?": type("boolean").describe(
    "default false. Set true when verifying a refactor that ADOPTED a third-party module, so the re-scan looks INSIDE the adopted module — otherwise findings hidden in the module would vanish and falsely read as resolved (finding-laundering). Must match the resolution used for the baseline scan.",
  ),
});

export function TerraformVerifyRemediationTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_verify_remediation",
    description:
      "Deterministic ✗→✓ proof for a remediation. Re-runs the scanners and partitions the given " +
      "`concern_ids` into `resolved` (gone from the re-scan) and `remaining` (still present), with a " +
      "`verified` flag that is true ONLY when every id is gone. Also reports `regressions` — NEW concern " +
      "ids the fix introduced that were not in the pre-fix scan: when `has_regressions` is true the " +
      "PR must be labelled `needs-human` and the new concerns listed. Finally returns a deterministic " +
      "`confidence` (high/medium/low) computed from the verification evidence (verified + no " +
      "regressions + plan idempotency + blast radius + cost direction) — render it as a PR label/badge. " +
      "Call this AFTER pushing the fix branch and build the PR's Validation section from its result — do " +
      "NOT eyeball a scan or self-report resolution. A concern may be listed as ✓ resolved only if it " +
      "appears in `resolved`.",
    parameters: TerraformVerifyRemediationParams,
    execute: execute(async ({ concern_ids, download_external_modules }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // re-scan with the SAME selection + module-fetch credential the
      // scan used, so a licence-gated tool is consistently off across baseline +
      // verification and the ✗→✓ partition stays apples-to-apples. Carry the
      // external-module resolution through too so the re-scan can't launder
      // findings hidden inside an adopted module.
      const outcomes = runScanners(cwd, {
        selection: resolveToolSelection(ctx.payload),
        terraformEnv: resolveModuleCredentialEnv(ctx.payload, {
          sshKeyDir: ctx.tmpdir,
        }),
        downloadExternalModules: download_external_modules,
      });
      const currentConcerns = dedupe(outcomes.flatMap((o) => o.concerns));
      const currentIds = currentConcerns.map((c) => c.id);
      // line-INDEPENDENT keys: verify on (source|rule|file), not the line-pinned
      // id, so a fix that shifts lines (almost every fix) can't make an unfixed
      // concern look resolved nor a pre-existing one look like a regression.
      const currentKeys = new Set(currentConcerns.map((c) => concernKeyOf(c)));

      // Map each requested id → its key via the original scan's concerns
      // (lastScanConcerns). Ids we can't key-map (verify called without a prior
      // scan this run — e.g. a bare findings.json) fall back to exact-id matching.
      const keyById = new Map(
        (ctx.toolState.lastScanConcerns ?? []).map(
          (c) => [c.id, concernKeyOf(c)] as const,
        ),
      );
      const keyed: { id: string; key: string }[] = [];
      const unkeyed: string[] = [];
      for (const id of concern_ids) {
        const key = keyById.get(id);
        if (key !== undefined) keyed.push({ id, key });
        else unkeyed.push(id);
      }
      const keyedVerdict = partitionByKey(keyed, currentKeys);
      const fallbackVerdict = computeRemediationVerdict(
        unkeyed,
        new Set(currentIds),
      );
      const resolved = [...keyedVerdict.resolved, ...fallbackVerdict.resolved];
      const remaining = [
        ...keyedVerdict.remaining,
        ...fallbackVerdict.remaining,
      ];
      const verified = remaining.length === 0;

      // concerns the fix INTRODUCED, on the SAME line-independent key basis
      // (a pre-existing concern that merely shifted lines is NOT a regression).
      // Prefer baseline keys; fall back to the legacy raw-id diff only when keys
      // weren't captured (no scan this run) — then report as unknown if neither is.
      const baselineKeys = ctx.toolState.baselineConcernKeys;
      const baselineIds = ctx.toolState.baselineConcernIds;
      const regressions = baselineKeys
        ? regressionIdsByKey(
            currentConcerns.map((c) => ({ id: c.id, key: concernKeyOf(c) })),
            new Set(baselineKeys),
          )
        : baselineIds
          ? computeRegressions(baselineIds, currentIds)
          : [];
      const regressionsKnown =
        baselineKeys !== undefined || baselineIds !== undefined;

      // deterministic confidence from the evidence on hand.
      const confidence = computeConfidence({
        verified,
        regressionCount: regressions.length,
        idempotent: ctx.toolState.lastIdempotent,
        blastTier: ctx.toolState.lastBlastTier,
        costDirection: ctx.toolState.lastCostDirection,
      });

      const ran = outcomes.filter((o) => o.ran).map((o) => o.source);
      log.info(
        `» terraform_verify_remediation: ${resolved.length}/${concern_ids.length} resolved` +
          ` (${remaining.length} still present` +
          (regressionsKnown ? `, ${regressions.length} regression(s)` : "") +
          `) — confidence: ${confidence.level} — from [${ran.join(", ")}]`,
      );
      return toolOk({
        verified,
        resolved_count: resolved.length,
        remaining_count: remaining.length,
        resolved,
        remaining,
        // regression guard
        has_regressions: regressions.length > 0,
        regressions,
        ...(regressionsKnown
          ? {}
          : {
              regressions_note:
                "no pre-fix baseline captured (run terraform_scan first) — regressions not checked",
            }),
        // confidence label
        confidence: confidence.level,
        confidence_reasons: confidence.reasons,
        scanners_ran: ran,
      });
    }),
  });
}

export const InfracostDiffParams = type({});

export function InfracostDiffTool(ctx: LocalToolContext) {
  return tool({
    name: "infracost_diff",
    description:
      "Estimate the monthly cost impact of the remediation. Runs Infracost on the current (fixed) " +
      "Terraform and, when the base branch is resolvable, on the base version too — returning the " +
      "monthly cost delta so a security fix that meaningfully raises spend can be flagged rather than " +
      "merged blindly. Auto-skips (never fails) when INFRACOST_API_KEY is unset or the infracost CLI " +
      "is absent — cost analysis is opt-in. Call it after the fix is committed and, when it returns " +
      "`ran: true`, fold a one-line cost note into the PR body.",
    parameters: InfracostDiffParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const key = process.env.INFRACOST_API_KEY || undefined;
      if (!key) {
        return skipResult(
          "infracost_key_unset",
          "INFRACOST_API_KEY not set — cost analysis is opt-in",
        );
      }
      const cur = runInfracostBreakdown(cwd, key);
      if (cur.missing)
        return skipResult("infracost_not_installed", "infracost not installed");
      if (cur.status !== 0) {
        return skipResult(
          "infracost_failed",
          `infracost breakdown failed: ${cur.stderr.trim().slice(0, 300) || "unknown error"}`,
        );
      }
      let current: CostBreakdown;
      try {
        current = parseInfracostBreakdown(cur.stdout);
      } catch {
        return skipResult(
          "infracost_parse_error",
          "could not parse infracost json output",
        );
      }
      const baseline = infracostBaseline(cwd, key, ctx.tmpdir);
      const delta = computeCostDelta(baseline, current);
      // per-resource breakdown (top drivers) for a collapsed <details> in the PR.
      const topResources = parseInfracostResources(cur.stdout).slice(0, 10);
      // record the cost direction for the confidence label.
      ctx.toolState.lastCostDirection = delta.direction;
      // escalate to human review when the increase crosses the
      // operator's threshold.
      const escalation = classifyCostEscalation(
        delta.deltaMonthly,
        ctx.payload.costIncreaseBlockUsd,
      );
      log.info(
        `» infracost_diff: current ${delta.currentMonthly ?? "?"} ${delta.currency}/mo` +
          (delta.deltaMonthly !== null
            ? `, delta ${delta.deltaMonthly >= 0 ? "+" : ""}${delta.deltaMonthly}`
            : " (no baseline)") +
          (escalation.escalate ? " ⚠ COST ESCALATION (needs-human)" : ""),
      );
      return toolOk({
        ran: true,
        currency: delta.currency,
        current_monthly_cost: delta.currentMonthly,
        baseline_monthly_cost: delta.baselineMonthly,
        monthly_delta: delta.deltaMonthly,
        direction: delta.direction,
        // when true, label the PR needs-human (large spend increase).
        needs_human: escalation.escalate,
        ...(escalation.reason
          ? { cost_escalation_reason: escalation.reason }
          : {}),
        // per-resource cost drivers (top 10) for a collapsed <details> block.
        ...(topResources.length ? { top_resource_costs: topResources } : {}),
        ...(delta.deltaMonthly === null
          ? {
              note: "Baseline cost unavailable (no base ref or unpriced) — reporting current monthly cost only.",
            }
          : {}),
      });
    }),
  });
}

export const TerraformEmitSarifParams = type({
  "output_path?": type.string.describe(
    "where to write the SARIF file (default: ./terramend.sarif in the workspace). Upload it with github/codeql-action/upload-sarif to populate the repo's Security tab.",
  ),
  "severity_threshold?": type(
    "'critical' | 'high' | 'medium' | 'low' | 'info'",
  ).describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
  ),
});

export function TerraformEmitSarifTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_sarif",
    description:
      "Emit the current best-practice scan as a SARIF 2.1.0 file for GitHub code-scanning. Re-runs " +
      "the scanners and writes a SARIF report (default `terramend.sarif`) that a later workflow step uploads " +
      "with `github/codeql-action/upload-sarif`, surfacing every concern in the repo's Security tab with the " +
      "right severity + doc link. This is the EMIT side (the inverse of `read_findings`' SARIF INGEST) — use " +
      "it when the goal is to REPORT findings to code-scanning rather than open a remediation PR. Degrades " +
      "green: writes an empty-result report when the tree is clean.",
    parameters: TerraformEmitSarifParams,
    execute: execute(async ({ output_path, severity_threshold }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const minRank = SEVERITY_RANK[threshold];
      // same selection + module-fetch credential as terraform_scan, so the
      // SARIF report mirrors exactly what a scan reports (no extra gated tools).
      const outcomes = runScanners(cwd, {
        selection: resolveToolSelection(ctx.payload),
        terraformEnv: resolveModuleCredentialEnv(ctx.payload, {
          sshKeyDir: ctx.tmpdir,
        }),
      });
      const concerns = suppressConcerns(
        sortConcerns(dedupe(outcomes.flatMap((o) => o.concerns)))
          .filter(isTerraformConcern)
          .filter((c) => SEVERITY_RANK[c.severity] >= minRank),
        cwd,
      );
      const suppressedCount = concerns.filter((c) => c.suppression).length;
      const report = buildSarifReport(concerns);
      // SECURITY: confine the agent-supplied output_path to the workspace so it
      // can't be used to clobber arbitrary files on the runner (the action
      // process runs outside the shell sandbox). Computed BEFORE the try so an
      // escape attempt surfaces as a clear error, not a "write failed" skip.
      const target = resolveWithinCwd(cwd, output_path ?? "terramend.sarif");
      try {
        writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      } catch (e) {
        return skipResult(
          "sarif_write_failed",
          `could not write SARIF to ${target}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      // record the agent-emitted path so the end-of-run findings-output safety
      // net (finalizeSuccessRun) defers to this file instead of rewriting it.
      ctx.toolState.emittedSarifPath = target;
      log.info(
        `» terraform_emit_sarif: ${concerns.length} result(s)` +
          (suppressedCount ? ` (${suppressedCount} suppressed)` : "") +
          ` → ${target}`,
      );
      return toolOk({
        sarif_path: target,
        result_count: concerns.length,
        suppressed_count: suppressedCount,
        rule_count: report.runs?.[0]?.tool?.driver?.rules?.length ?? 0,
        note: "Upload with github/codeql-action/upload-sarif to populate the repo's Security tab.",
      });
    }),
  });
}

const PLAN_JSON_ARGS = [
  "plan",
  "-input=false",
  "-no-color",
  "-lock=false",
  "-json",
];

interface RootPlanOutcome {
  ran: boolean;
  skipReason?: string | undefined;
  summary?: PlanSummary | undefined;
  stable?: boolean | undefined;
  stabilityReason?: string | undefined;
  planText?: string | undefined;
}

/** init + plan (+ a stability re-plan + a human-readable plan) in a SINGLE root.
 * Used by terraform_plan once per discovered root. */
function planOneRoot(
  absDir: string,
  creds: Record<string, string>,
): RootPlanOutcome {
  const init = run(
    "terraform",
    ["init", "-input=false", "-no-color"],
    absDir,
    creds,
  );
  if (init.missing)
    return { ran: false, skipReason: "terraform not installed" };
  if (init.status !== 0) {
    return {
      ran: false,
      skipReason: `terraform init failed: ${init.stderr.trim().slice(0, 200) || "unknown error"}`,
    };
  }
  const plan = run("terraform", PLAN_JSON_ARGS, absDir, creds);
  if (plan.status !== 0) {
    return {
      ran: false,
      skipReason: `terraform plan failed: ${plan.stderr.trim().slice(0, 200) || "unknown error"}`,
    };
  }
  const summary = parseTerraformPlanJson(plan.stdout);
  const hasChanges =
    summary.add + summary.change + summary.destroy > 0 ||
    summary.changed.length > 0;

  // stability: re-plan once and compare (only when there's a change).
  let stable = true;
  let stabilityReason: string | undefined;
  if (hasChanges) {
    const plan2 = run("terraform", PLAN_JSON_ARGS, absDir, creds);
    if (plan2.status === 0) {
      const s = comparePlanStability(
        summary,
        parseTerraformPlanJson(plan2.stdout),
      );
      stable = s.stable;
      stabilityReason = s.reason;
    }
  }
  // human-readable plan for the PR <details> block (separate non-json run).
  let planText: string | undefined;
  if (hasChanges) {
    const readable = run(
      "terraform",
      ["plan", "-input=false", "-no-color", "-lock=false"],
      absDir,
      creds,
    );
    if (readable.status === 0 && readable.stdout.trim())
      planText = readable.stdout.trim().slice(0, 12_000);
  }
  return { ran: true, summary, stable, stabilityReason, planText };
}

// env vars that signal a cloud provider credential is present — terraform plan
// needs live provider/backend access, so we only attempt it when one is set.
const CLOUD_CRED_SIGNALS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_PROFILE",
  "AWS_ROLE_ARN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "ARM_CLIENT_ID",
  "ARM_USE_OIDC",
  "AZURE_CLIENT_ID",
  "GOOGLE_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
] as const;

function hasCloudCredentials(): boolean {
  return CLOUD_CRED_SIGNALS.some((k) => !!process.env[k]);
}

// env vars terraform/providers legitimately consume, re-admitted past the
// secret-stripping `run()` env for the plan invocation. Terramend is BYOK
// across providers (Anthropic / OpenAI / Google Gemini / …), so NONE of those
// LLM keys may leak into the terraform subprocess. PREFIXES are only ones that
// can't collide with a provider key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
// `GEMINI_API_KEY` carry no cloud prefix; the bare `GOOGLE_` prefix is
// deliberately NOT used — it would re-admit `GOOGLE_GENERATIVE_AI_API_KEY`).
// GCP creds are matched by exact NAME / the safe `GOOGLE_CLOUD_` prefix instead.
const CLOUD_CRED_PREFIXES = [
  "AWS_",
  "ARM_",
  "AZURE_",
  "GCLOUD_",
  "GOOGLE_CLOUD_",
  "TF_VAR_",
  "TF_TOKEN_",
  "TF_CLI_",
];
const CLOUD_CRED_NAMES = new Set([
  "GOOGLE_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_KEYFILE_JSON",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_PROJECT",
  "GOOGLE_REGION",
  "GOOGLE_ZONE",
  "GOOGLE_IMPERSONATE_SERVICE_ACCOUNT",
]);

// LLM/model-provider credentials that collide with a cloud PREFIX above and so
// must be explicitly denied — otherwise a BYOK key would leak into the terraform
// subprocess. `AWS_BEARER_TOKEN_BEDROCK` (Amazon Bedrock) matches `AWS_`;
// `AZURE_OPENAI_*` matches `AZURE_`. NB `AWS_REGION` (also a Bedrock env var) is
// a legitimate cloud/terraform setting and is intentionally NOT denied. Keep in
// sync with the provider `envVars` in src/models.ts.
const LLM_CRED_DENY = new Set([
  "AWS_BEARER_TOKEN_BEDROCK",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
]);

export function collectCloudCredentials(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (LLM_CRED_DENY.has(k)) continue; // never leak a model-provider key, even if it matches a cloud prefix
    if (
      CLOUD_CRED_PREFIXES.some((p) => k.startsWith(p)) ||
      CLOUD_CRED_NAMES.has(k)
    )
      env[k] = v;
  }
  return env;
}

export const TerraformPlanParams = type({});

export function TerraformPlanTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_plan",
    description:
      "Run `terraform plan` and report the planned change summary (resources to add / change / destroy), " +
      "any resource that would be DESTROYED or REPLACED, a blast-radius score (how much the fix touches), " +
      "and a plan-stability check (a second plan must match the first — a perpetual-diff smell otherwise). " +
      "Opt-in and degrades green — it auto-skips (returns `ran: false`, never fails the run) when no cloud " +
      "credentials are detected, terraform is not installed, or init/plan can't complete (plan needs live " +
      "provider/backend access). Call it after a fix to attach the real-world effect to the PR and surface " +
      "destructive changes for human review. **Multi-root aware:** it plans EVERY Terraform root in the repo " +
      "(`roots_planned`) and aggregates — counts summed, destructive/blast unioned — so you don't loop " +
      "yourself. Returns `plan_text` (the full human-readable plan(s), for a collapsed <details> block) and " +
      "`needs_human` (true when a high blast radius, a stateful destroy/replace, or a non-deterministic plan " +
      "means a human must review). Blast-radius pre-flight: `blocked_destructive` lists the stateful " +
      "destroy/replaces NOT covered by `allow_replace`, and `push_will_block: true` means a push in this " +
      "committing mode WOULD be blocked by the destroy guardrail — abandon now, before committing/pushing, " +
      "rather than wasting the round-trip. For an M2 modularization refactor, `refactor_safe: true` is the gate: " +
      "the plan is purely `moved` state operations (every resource address preserved via `moved {}` blocks, " +
      "zero add/change/destroy) — if a modularization PR's plan is NOT refactor_safe, fix the moved blocks " +
      "rather than accepting resource churn.",
    parameters: TerraformPlanParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      if (!hasCloudCredentials()) {
        return skipResult(
          "no_cloud_credentials",
          "no cloud credentials detected — terraform plan needs provider/backend access; skipped (add AWS/Azure/GCP creds or an OIDC role to enable it)",
        );
      }
      // fold the optional module credentials into the plan env so `terraform init`
      // can resolve a private cross-repo `git::` module (GIT_CONFIG_*) or a private
      // registry module (TF_TOKEN_<host>). Neither key namespace collides with the
      // cloud creds; the operator-supplied registry token is added here because
      // collectCloudCredentials() only sees a TF_TOKEN_* that's already in the env.
      const creds = {
        ...collectCloudCredentials(),
        ...(resolveModuleCredentialEnv(ctx.payload, {
          sshKeyDir: ctx.tmpdir,
        }) ?? {}),
      };

      // multi-root: plan EACH root (example-estate: terraform/ + terraform/core/) and
      // aggregate. resolveRoots falls back to [cwd] for a single-root repo, so
      // behaviour there is identical to before.
      const roots = resolveRoots(cwd);
      const perRoot = roots.map((r) => ({
        dir: r.relDir || ".",
        outcome: planOneRoot(r.absDir, creds),
      }));
      const ran = perRoot.filter((p) => p.outcome.ran);
      if (ran.length === 0) {
        // every root skipped — surface the first reason (e.g. not installed / init failed).
        const reason =
          perRoot[0]?.outcome.skipReason ??
          "no terraform root could be planned";
        const code = reason.includes("not installed")
          ? "terraform_not_installed"
          : reason.includes("init failed")
            ? "terraform_init_failed"
            : "terraform_plan_failed";
        return skipResult(code, `terraform plan skipped — ${reason}`);
      }

      const rootPlans: RootPlan[] = ran.map((p) => ({
        dir: p.dir,
        summary: p.outcome.summary!,
        stable: p.outcome.stable!,
      }));
      const agg = aggregatePlans(rootPlans);
      const classified = classifyDestructive(agg.destructive);
      const blastRadius = computeBlastRadius(agg.changed);
      // record the UNION across roots so the push-time destroy-block guardrail
      // blocks if ANY root would destroy/replace a stateful resource.
      ctx.toolState.plannedDestroy = {
        stateful: classified.stateful,
        ephemeral: classified.ephemeral,
      };
      // Blast-radius pre-flight: surface, at PLAN time, which stateful
      // destroy/replaces are NOT covered by the operator's `allow_replace` —
      // i.e. what the push-time destroy guardrail (assertNoBlockedDestroy) would
      // block. A committing mode can then abandon BEFORE the wasted commit/push
      // round-trip rather than discovering the block at push. `push_will_block`
      // is the same predicate the guardrail uses (guarded mode + uncovered
      // stateful destroy); read-only modes never push, so it is false there.
      const allowReplace = ctx.payload.allowReplace ?? [];
      const { blocked: blockedDestructive } = partitionStatefulDestroy(
        classified.stateful,
        allowReplace,
      );
      const pushWillBlock =
        isGuardedModeName(ctx.toolState.selectedMode) && blockedDestructive.length > 0;
      // record the blast tier + idempotency for the confidence label.
      ctx.toolState.lastBlastTier = blastRadius.tier;
      ctx.toolState.lastIdempotent = agg.idempotent;

      // per-root human-readable plans, headed by root, for the PR <details>.
      const planTextParts = ran
        .filter((p) => p.outcome.planText)
        .map((p) =>
          ran.length > 1
            ? `### Root: ${p.dir}\n${p.outcome.planText}`
            : p.outcome.planText,
        );
      const planText = planTextParts.length
        ? planTextParts.join("\n\n").slice(0, 20_000)
        : undefined;
      const idempotencyWarning = ran.find((p) => !p.outcome.stable)?.outcome
        .stabilityReason;

      // deterministic escalation to human review.
      const escalationReasons: string[] = [];
      if (blastRadius.tier === "high") {
        escalationReasons.push(
          `high blast radius (${blastRadius.resourceCount} resources / ${blastRadius.modules.length} modules)`,
        );
      }
      if (classified.stateful.length > 0) {
        escalationReasons.push(
          `${classified.stateful.length} stateful resource(s) would be destroyed/replaced`,
        );
      }
      if (!agg.idempotent)
        escalationReasons.push("non-deterministic plan (perpetual-diff smell)");

      log.info(
        `» terraform_plan: +${agg.add} ~${agg.change} -${agg.destroy} across ${ran.length} root(s) ` +
          `[blast: ${blastRadius.tier}, ${blastRadius.resourceCount} res / ${blastRadius.modules.length} mod]` +
          (agg.hasDestroyOrReplace
            ? ` (DESTRUCTIVE: ${agg.destructive.length}, stateful: ${classified.stateful.length})`
            : "") +
          (agg.idempotent ? "" : " ⚠ UNSTABLE (non-deterministic plan)") +
          (escalationReasons.length ? " ⚠ needs-human" : ""),
      );
      return toolOk({
        ran: true,
        roots_planned: ran.map((p) => p.dir),
        to_add: agg.add,
        to_change: agg.change,
        to_destroy: agg.destroy,
        has_destroy_or_replace: agg.hasDestroyOrReplace,
        destructive: agg.destructive,
        // data-bearing resources that would be lost — these block the push
        // unless allowed via `allow_replace`.
        stateful_destructive: classified.stateful,
        // blast-radius pre-flight: the stateful destroy/replaces NOT covered by
        // `allow_replace` (what the push-time guardrail would block), and whether
        // a push in this mode would actually be blocked — so a committing mode can
        // abandon before the wasted commit/push instead of failing at push.
        ...(blockedDestructive.length ? { blocked_destructive: blockedDestructive } : {}),
        push_will_block: pushWillBlock,
        // how much this fix touches; `high` should force human review.
        blast_radius: blastRadius,
        // false when any root's second plan disagreed (perpetual-diff smell).
        idempotent: agg.idempotent,
        idempotency_warning: idempotencyWarning,
        // state-only moves and the modularization no-op gate.
        moved_count: agg.moved.length,
        ...(agg.moved.length ? { moved: agg.moved.slice(0, 50) } : {}),
        refactor_safe: isPureMovePlan(agg),
        // deterministic escalation to human review.
        needs_human: escalationReasons.length > 0,
        ...(escalationReasons.length
          ? { needs_human_reasons: escalationReasons }
          : {}),
        // full human-readable plan(s) for a collapsed <details> block.
        ...(planText ? { plan_text: planText } : {}),
        // roots where plan couldn't run (no backend creds for that root, etc.).
        ...(perRoot.some((p) => !p.outcome.ran)
          ? {
              roots_skipped: perRoot
                .filter((p) => !p.outcome.ran)
                .map((p) => ({ dir: p.dir, reason: p.outcome.skipReason })),
            }
          : {}),
      });
    }),
  });
}

export const ReadFindingsParams = type({
  "path?": type.string.describe(
    "path to the Assessor's findings.json. Defaults to $TERRAMEND_FINDINGS_PATH, then ./findings.json in the workspace.",
  ),
  "severity_threshold?": type(
    "'critical' | 'high' | 'medium' | 'low' | 'info'",
  ).describe(
    "minimum severity to report (default: the run's configured threshold, else low).",
  ),
  "group_by?": type("'file' | 'rule'").describe(
    "'file' (default) makes one group per file; 'rule' groups a single rule across all files into one group.",
  ),
});

export function ReadFindingsTool(ctx: LocalToolContext) {
  return tool({
    name: "read_findings",
    description:
      "Load best-practice concerns from a terraform-reviewer (Assessor) findings.json INSTEAD of running " +
      "the scanners. Returns the SAME { concerns, groups, summary } shape as terraform_scan, so Remediate " +
      "consumes it identically. `human_only` findings and non-Terraform files are dropped. Concerns from " +
      "checkov / tflint / terraform-fmt re-verify deterministically (✗→✓); findings exclusive to the reviewer " +
      "(tfsec / infracost / llm) carry source `reviewer` and can't be reproduced by Terramend's scanners, so " +
      "terraform_verify_remediation will report them unresolved — rely on terraform_validate + your explanation " +
      "for those. Returns `found: false` (never an error) when no findings.json is present.",
    parameters: ReadFindingsParams,
    execute: execute(async ({ path, severity_threshold, group_by }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied `path` to the workspace so it can't
      // be used as an arbitrary file-read primitive. The env-var fallback is
      // operator-controlled (not agent-controlled), so it stays unconfined.
      const findingsPath = path
        ? resolveWithinCwd(cwd, path)
        : process.env.TERRAMEND_FINDINGS_PATH || join(cwd, "findings.json");
      let raw: string;
      try {
        raw = readFileSync(findingsPath, "utf8");
      } catch {
        return skipResult(
          "findings_not_found",
          `no findings.json at ${findingsPath} (set the path arg or $TERRAMEND_FINDINGS_PATH)`,
          {
            key: "found",
            reasonKey: "reason",
            extra: { concerns: [], groups: [] },
          },
        );
      }
      let parsed: Concern[];
      try {
        // accept BOTH a terraform-reviewer findings.json AND a standard SARIF
        // report (Trivy/Checkov/tflint -o sarif) — the dispatcher detects which.
        parsed = parseFindingsFile(raw, cwd);
      } catch {
        return skipResult(
          "findings_parse_error",
          `could not parse findings file at ${findingsPath}`,
          {
            key: "found",
            reasonKey: "reason",
            extra: { concerns: [], groups: [] },
          },
        );
      }

      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const minRank = SEVERITY_RANK[threshold];

      // same concerns→result pipeline as terraform_scan (baseline, filter,
      // suppress, group, batch, tally), so the rest of the Remediate checklist is
      // source-agnostic. No diff-scope filter — a findings.json is already scoped.
      const grouping = group_by ?? ctx.payload.grouping ?? "file";
      const autonomyThreshold =
        (ctx.payload.autonomyThreshold as Severity | undefined) ?? "high";
      const {
        active,
        suppressed,
        groups,
        batchPlan,
        bySeverity: by_severity,
      } = buildConcernResult(ctx, parsed, {
        cwd,
        minRank,
        grouping,
        autonomyThreshold,
      });

      log.info(
        `» read_findings: ${active.length} concern(s) ≥ ${threshold} from ${findingsPath}` +
          (suppressed.length ? ` (${suppressed.length} suppressed)` : "") +
          ` (${groups.length} ${grouping}-group(s))`,
      );

      return toolOk({
        found: true,
        source_file: findingsPath,
        grouping,
        summary: {
          total: active.length,
          suppressed: suppressed.length,
          groups: groups.length,
          by_severity,
        },
        groups: groups.map((g) => ({
          ...g,
          doc_urls: docUrlsForGroup(g, active),
        })),
        batch_plan: batchPlan,
        concerns: active.map((c) => ({ ...c, doc_url: ruleDocUrl(c) })),
      });
    }),
  });
}

export const TerraformVersionCurrencyParams = type({});

export function TerraformVersionCurrencyTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_version_currency",
    description:
      "Check the workspace's pinned providers and registry modules against the Terraform Registry's " +
      "published versions — the upgrade intelligence no scanner provides (tflint checks pins EXIST, not " +
      "that they're current). Reports per provider/module the written constraint, the `latest` stable " +
      "version, the newest version the constraint admits, and `outdated`/`majors_behind`; registry " +
      "modules with no version pin are flagged `unpinned` (pin them to `latest`). Remediation contract: " +
      "one `chore(deps)` PR per upgrade group; minor/patch bumps may proceed autonomously; a MAJOR " +
      "bump means the module/provider interface may have changed — apply it only with a `needs-human` " +
      "label, and re-verify every bump with terraform_validate (plus terraform_plan when credentials " +
      "exist; an upgrade that plans destructive changes is never auto). Network-dependent and degrades " +
      "green: per-source lookup failures are reported per row, and an unreachable registry returns " +
      "`ok: false` with code `registry_unreachable` (never an error).",
    parameters: TerraformVersionCurrencyParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const report = await checkVersionCurrency(cwd);
      if (report.lookups_attempted === 0) {
        return toolOk({
          providers: [],
          modules: [],
          outdated_count: 0,
          unpinned_count: 0,
          note: "no provider requirements or registry modules found in the workspace",
        });
      }
      if (report.lookups_failed === report.lookups_attempted) {
        return skipResult(
          "registry_unreachable",
          `all ${report.lookups_attempted} registry lookup(s) failed — registry.terraform.io unreachable from this runner; currency not checked`,
        );
      }
      log.info(
        `» terraform_version_currency: ${report.outdated_count} outdated, ${report.unpinned_count} unpinned ` +
          `across ${report.providers.length} provider(s) + ${report.modules.length} registry module(s)` +
          (report.lookups_failed
            ? ` (${report.lookups_failed} lookup(s) failed)`
            : ""),
      );
      return toolOk({
        providers: report.providers,
        modules: report.modules,
        outdated_count: report.outdated_count,
        unpinned_count: report.unpinned_count,
        ...(report.lookups_failed > 0
          ? {
              note: `${report.lookups_failed} lookup(s) failed — those rows report lookup != "ok"`,
            }
          : {}),
      });
    }),
  });
}

export const TerraformModuleLookupParams = type({
  source: type("string").describe(
    "the module address. Public registry: `namespace/name/provider` (e.g. `terraform-aws-modules/vpc/aws`, or your own `your-org/networking/aws`); a leading `registry.terraform.io/` is accepted. PRIVATE registry (HCP Terraform / Terraform Enterprise): host-prefix it — `app.terraform.io/your-org/networking/aws` — and the run must supply `registry_token` (+ `registry_host` for a non-default host).",
  ),
  "version?": type("string").describe(
    "pin the lookup to a specific published version (e.g. `5.8.1`); omit for the latest.",
  ),
});

export function TerraformModuleLookupTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_lookup",
    description:
      "Look up a PUBLISHED registry module's interface so you can wire a `module {}` block against its real " +
      "inputs/outputs instead of guessing variable names. Returns the resolved `version`, `description`, " +
      "`verified` (partner) flag, `provider_dependencies`, the `required_inputs` (name, type, default) you MUST " +
      "set, the `optional_inputs` available, and the module `outputs` (reference these by their real names). Use " +
      "it before adopting a third-party module (the refactor third-party-module path) or reusing your " +
      "organisation's own published modules. Works on the public default registry AND on a PRIVATE registry " +
      "(HCP Terraform / Terraform Enterprise) — host-prefix the source (`app.terraform.io/<org>/<name>/<provider>`) " +
      "and the run supplies `registry_token`/`registry_host`; the token is only ever sent to an allow-listed host. " +
      "Network-dependent and degrades green (an unknown / unauthorised / unreachable module returns `ok: false` " +
      "with a `code`, never an error).",
    parameters: TerraformModuleLookupParams,
    execute: execute(async ({ source, version }) => {
      const auth = {
        allowedHosts: registryHosts(ctx.payload.registryHost),
        token: ctx.payload.registryToken,
      };
      const { status, module } = await fetchModuleDetail(source, { version, auth });
      if (status === "unsupported_source") {
        return skipResult(
          "unsupported_source",
          `'${source}' is not a module address (expected namespace/name/provider, or host/namespace/name/provider for a private registry)`,
        );
      }
      const { host } = splitModuleAddress(source);
      if (status === "host_not_allowed") {
        return skipResult(
          "host_not_allowed",
          `private registry host '${host}' is not authorised — add it to the run's registry_host (and supply registry_token) to look up its modules`,
        );
      }
      if (status === "auth_required") {
        return skipResult(
          "auth_required",
          `looking up a private module on '${host}' needs a registry_token (and registry_host) on the run`,
        );
      }
      if (status === "not_found") {
        return skipResult(
          "module_not_found",
          `no published module '${source}'${version ? ` at version ${version}` : ""}`,
        );
      }
      if (status !== "ok" || module === null) {
        return skipResult(
          "registry_unreachable",
          `registry lookup for '${source}' failed — the registry was unreachable from this runner`,
        );
      }
      const required = module.inputs.filter((i) => i.required);
      const optional = module.inputs.filter((i) => !i.required);
      return toolOk({
        source: module.source,
        version: module.version,
        description: module.description,
        verified: module.verified,
        downloads: module.downloads,
        published_at: module.published_at,
        provider_dependencies: module.provider_dependencies,
        inputs_total: module.inputs.length,
        required_inputs: required,
        optional_inputs: optional.map((i) => ({ name: i.name, type: i.type, default: i.default })),
        outputs: module.outputs,
      });
    }),
  });
}

export const TerraformModuleSearchParams = type({
  query: type("string").describe("free-text search, e.g. `vpc`, `eks cluster`, `s3 bucket`."),
  "namespace?": type("string").describe(
    "limit results to one publisher namespace — pass your organisation's registry namespace to surface ONLY your own published modules to reuse.",
  ),
  "provider?": type("string").describe("limit to a provider, e.g. `aws`, `google`, `azurerm`."),
  "verified?": type("boolean").describe("when true, return only partner/verified modules."),
  "limit?": type("number").describe("max results (default 10, clamped to 25)."),
});

export function TerraformModuleSearchTool(_ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_search",
    description:
      "Search the public Terraform Registry for PUBLISHED modules to reuse instead of writing raw resources. " +
      "Set `namespace` to your organisation's registry namespace to surface ONLY your own published modules — " +
      "the fastest way to make a fix reuse your vetted building blocks. Returns ranked `modules` (each with an " +
      "`address` of namespace/name/provider, latest `version`, `description`, `downloads`, `verified`); follow " +
      "up with terraform_module_lookup on a hit to get its inputs/outputs before wiring a `module {}` block. " +
      "Searches the PUBLIC default registry only (private registries aren't searchable via the protocol — look " +
      "those up directly by their `host/namespace/name/provider` address). Network-dependent and degrades green.",
    parameters: TerraformModuleSearchParams,
    execute: execute(async ({ query, namespace, provider, verified, limit }) => {
      const result = await searchRegistryModules({ query, namespace, provider, verified, limit });
      if (result.status !== "ok") {
        return skipResult(
          "registry_unreachable",
          `registry search for '${query}' failed — registry.terraform.io unreachable from this runner`,
        );
      }
      return toolOk({
        query,
        result_count: result.modules.length,
        limit: result.limit,
        ...(namespace ? { namespace } : {}),
        modules: result.modules,
      });
    }),
  });
}
