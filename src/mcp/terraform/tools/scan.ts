import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { listOpenRemediationPrs } from "#app/mcp/staleFix";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { incompleteSources } from "#app/mcp/terraform/incompleteSources";
import { EMPTY_NOISE_PROFILE, explainNoiseAdjustment } from "#app/mcp/terraform/noiseProfile";
import { scoreConcern, topRisks } from "#app/mcp/terraform/risk";
import { recordScanConcerns, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
import {
  auditNativeSkips,
  changedTerraformFiles,
  classifyRefusal,
  clusterByLocation,
  detectIacLanguages,
  docUrlsForGroup,
  findReintroduced,
  inChangedFiles,
  isTerraformFile,
  lineageResolver,
  loadBaseline,
  loadResolvedLedger,
  occurrenceKeys,
  type PreventiveControl,
  preventiveControlFor,
  repoFileReader,
  resolveLanguageScope,
  resolveModuleCredentialEnv,
  resolveToolSelection,
  ruleDocUrl,
  runScanners,
  runScannersCached,
  type ScanScanners,
  SEVERITY_RANK,
  SEVERITY_SCHEMA,
  type Severity,
  walkTfFiles,
} from "#app/scan/index";
import { log } from "#app/utils/cli";

/** concerns a `terraform_scan` result carries in full before it pages. */
const DEFAULT_MAX_CONCERNS = 100;

const TerraformScanParams = type({
  "scan_scope?": type("'full' | 'diff'").describe(
    "'full' (default) scans the whole workspace; 'diff' limits concerns to Terraform files changed vs the base branch.",
  ),
  "severity_threshold?": SEVERITY_SCHEMA.describe(
    "minimum severity to report (default: low). 'info' includes everything.",
  ),
  "group_by?": type("'file' | 'rule'").describe(
    "'file' (default) makes one group per file (smaller blast radius per PR). 'rule' groups a single rule's concerns across ALL files into one group — use for sweeping, low-risk rules (e.g. 'add tags everywhere') so they become one PR instead of many.",
  ),
  "max_concerns?": type("number.integer >= 0").describe(
    `most concerns returned in full per call, most severe first (default ${DEFAULT_MAX_CONCERNS}; 0 = all). Every concern is still counted in \`summary\` and listed by id in \`groups\`; when some are left out, \`concerns_paging\` says so and gives the \`concerns_offset\` that returns the next page. A large estate otherwise puts every finding in the model's context, and every later turn re-sends it.`,
  ),
  "concerns_offset?": type("number.integer >= 0").describe(
    "skip this many concerns (most severe first) before returning max_concerns of them: the next page of a scan whose result was paged. A repeated scan of an unchanged tree is served from the scan cache.",
  ),
  "download_external_modules?": type("boolean").describe(
    "default false. When true, checkov resolves and scans INSIDE registry/git modules — REQUIRED for the refactor b.4 path (adopting a third-party module): scanning with it OFF would stop looking inside the adopted module and silently drop its findings (a false ✗→✓ / 'finding-laundering'). A finding inside a module is reported on the line of the `module` block that calls it, naming the module resource. Leave off for normal Terraform-only scans (faster, offline).",
  ),
});

const realScanners: ScanScanners = { runScannersCached, runScanners, changedTerraformFiles };

export async function runScan(
  ctx: LocalToolContext,
  {
    scan_scope,
    severity_threshold,
    group_by,
    max_concerns,
    concerns_offset,
    download_external_modules,
  }: typeof TerraformScanParams.infer,
  scanners: ScanScanners = realScanners,
) {
  const cwd = ctx.payload.cwd ?? process.cwd();
  // precedence: explicit tool arg > the run's configured severity_threshold > "low"
  const configured = ctx.payload.severityThreshold as Severity | undefined;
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
  const outcomes = await scanners.runScannersCached(cwd, {
    selection,
    terraformEnv,
    downloadExternalModules: download_external_modules,
    toolsNetwork: ctx.payload.toolsNetwork,
    // the SAME threshold everywhere a scan happens. A verifier running on a
    // different one would report a finding resolved because the knob moved.
    repeatedLiteralThreshold: ctx.payload.repeatedLiteralThreshold,
    identifierStyle: ctx.payload.identifierStyle,
    naming: ctx.payload.naming,
    // the plan the workflow supplied, for names a variable builds; the verifier gets the same one
    plan: suppliedPlanFor(ctx),
    // and the same variable files, which decide what trivy and checkov see
    varFiles: ctx.payload.varFiles,
  });
  if (ctx.payload.toolsNetwork?.unknown.length) {
    log.warning(
      `» tools_network: ignoring unrecognised token(s) [${ctx.payload.toolsNetwork.unknown.join(", ")}]`,
    );
  }

  // diff scope: keep only concerns in Terraform files changed vs the base.
  let scopeNote: string | undefined;
  let changed: Set<string> | null = null;
  if (scope === "diff") {
    changed = scanners.changedTerraformFiles(cwd);
    if (changed === null) {
      scopeNote =
        "diff scope requested but the base branch could not be determined — scanned full instead";
    }
  }
  const inScope = inChangedFiles(changed);

  // tie-break signals for group order, and the ledger behind `reintroduced`.
  // The baseline here is this checkout's copy: it only orders work, it decides
  // nothing — the gate reads the base-ref copy on its own.
  const resolved = loadResolvedLedger(cwd);
  const priority = {
    // the baseline's keys name each finding's enclosing resource, read from this tree
    lineageOf: lineageResolver(repoFileReader(cwd)),
    reintroducedKeys: new Set(resolved.keys()),
    baselineKeys: loadBaseline(cwd),
    // diff scope already asked git; re-asking after a null answer just repeats
    // the same failed lookup.
    changedFiles: scope === "diff" ? changed : scanners.changedTerraformFiles(cwd),
  };

  // grouping mode: by-file (default, smaller per-PR blast radius) or
  // by-rule (one PR per rule across all files — for sweeping low-risk rules).
  const grouping = group_by ?? ctx.payload.grouping ?? "file";
  const autonomyThreshold = (ctx.payload.autonomyThreshold as Severity | undefined) ?? "high";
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
      priority,
      openRemediationPrs: await listOpenRemediationPrs(ctx),
      linesMatchTree: true,
    },
  );
  const { active, suppressed, groups, batchPlan, bySeverity: by_severity } = result;
  // looked up by the keys the baseline holds: they name each finding's enclosing resource, read from the tree
  const reintroduced = findReintroduced(
    active,
    resolved,
    occurrenceKeys(active, lineageResolver(repoFileReader(cwd))),
  );
  // the reported (post-filter) set — read at end-of-run by finalizeSuccessRun
  // to emit the SARIF artifact + findings outputs.
  recordScanConcerns(
    scanSessionOf(ctx.toolState),
    result.annotated,
    incompleteSources({
      outcomes,
      cwd,
      minRank,
      scoped: changed !== null,
      // this scan is Terraform-only: an assess run of the same tree reports more
      languages: resolveLanguageScope("terraform", detectIacLanguages(cwd)),
      keeps: (c) => isTerraformFile(c.location.file),
    }),
  );
  // a full-workspace scan with a scanner that ran: what the combined verb's pure-refactor exemption rests on
  if (changed === null && outcomes.some((o) => o.ran))
    scanSessionOf(ctx.toolState).fullScanRan = true;
  // G7: the org's fleet-wide dismissal record, seeded at run start. Affects the
  // ORDER of `top_risks` / `risk_score` only — every concern above is already
  // final by this point, and nothing here can remove one.
  const noiseProfile = scanSessionOf(ctx.toolState).noiseProfile ?? EMPTY_NOISE_PROFILE;

  // Native scanner-skip directives (#checkov:skip / #tfsec:ignore / #trivy:ignore)
  // are honoured by their OWN scanner — so the finding never reaches ArkWarden's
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
  // SKIP-1 — hand the orphans to end-of-run reporting as well as to the agent.
  // Until this line they existed only in the tool result the agent read and
  // discarded, so the org never saw the one class of suppression its own
  // dashboard is blind to.
  scanSessionOf(ctx.toolState).orphanNativeSkips = nativeSkipAudit.orphans;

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

  // the result carries a page of the concerns, not all of them: groups, the
  // batch plan and the summary still cover every one, and the rest are one
  // `concerns_offset` away. (The full set stays in the scan session for verify.)
  const pageSize = max_concerns ?? DEFAULT_MAX_CONCERNS;
  const offset = concerns_offset ?? 0;
  const page = active.slice(offset, pageSize === 0 ? undefined : offset + pageSize);
  const nextOffset = offset + page.length;

  const ran = outcomes.filter((o) => o.ran).map((o) => o.source);
  const skippedScanners = outcomes
    .filter((o) => !o.ran)
    .map((o) => ({ source: o.source, reason: o.skipped_reason }));
  const partialScanners = outcomes.flatMap((o) => o.partial ?? []);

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
    // A scanner can RUN and still be partially blind (e.g. the native pack's
    // persisted-secret rule without a provider schema). Listing that here keeps
    // `scanners_ran` from implying full coverage; omitted entirely when empty so
    // the common result shape is unchanged.
    ...(partialScanners.length ? { scanners_partial: partialScanners } : {}),
    // Which scanners ran under egress denial, and how. Reported per scanner
    // from what the subprocess actually got, never from what the input asked
    // for — "kernel" is a network namespace, "partial" the env-contract bound
    // alone. Omitted when no scanner was denied, so the result can't imply a
    // posture no scanner ran under.
    ...(outcomes.some((o) => o.egress_isolation)
      ? {
          egress_isolation: Object.fromEntries(
            outcomes.filter((o) => o.egress_isolation).map((o) => [o.source, o.egress_isolation]),
          ),
        }
      : {}),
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
    top_risks: topRisks(active, 5, noiseProfile),
    // findings the baseline's resolved ledger says were already fixed. Still
    // ordinary concerns in every other respect; omitted when there are none.
    ...(reintroduced.length ? { reintroduced } : {}),
    ...(page.length < active.length
      ? {
          concerns_paging: {
            total: active.length,
            returned: page.length,
            offset,
            next_offset: nextOffset < active.length ? nextOffset : null,
            note:
              nextOffset < active.length
                ? `${active.length - nextOffset} more concern(s) not returned here (most severe first). Their ids are in \`groups\`; call terraform_scan again with concerns_offset=${nextOffset} for the next page, or max_concerns=0 for all.`
                : "no further pages",
          },
        }
      : {}),
    concerns: page.map((c) => {
      const risk = scoreConcern(c, noiseProfile);
      return {
        ...c,
        // for the report's reader: `evidence` and the hint are what a fix needs, and this is prose per concern
        description: undefined,
        doc_url: ruleDocUrl(c),
        risk_score: risk.score,
        // G7: never demote silently — the reason travels with the finding.
        ...(risk.noise ? { noise_reason: explainNoiseAdjustment(risk.noise) } : {}),
      };
    }),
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
    // LLM01. `evidence`, `remediation_hint` and `code_snippet` are written by
    // third-party scanners over source authored by the party under examination,
    // and `orphan_native_skips[].reason` / `suppression.reason` come straight
    // out of a comment in that source (`# checkov:skip=CKV_X: <anything>`). This
    // result is structurally identical to `ingest_external_findings`, which has
    // carried the notice since it shipped — the asymmetry was the defect, not
    // the presence of the field.
    untrusted_data: UNTRUSTED_DATA_NOTICE,
  });
}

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
    execute: execute(async (input) => runScan(ctx, input)),
  });
}
