import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWithinCwd } from "@arkwarden/sandbox/pathSafety";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, skipResult, tool, toolOk } from "#app/mcp/shared";
import { listOpenRemediationPrs } from "#app/mcp/staleFix";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import {
  buildDriftStatement,
  classifyForgotten,
  comparesWithConfiguration,
  detectDrift,
  driftToConcerns,
  filterProviderNoise,
  isSupportedPlanFormat,
  PlanDocument,
  summarizeActionInvocations,
} from "#app/mcp/terraform/planDrift";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  docUrlsForGroup,
  findActionTriggers,
  indexTfResources,
  ruleDocUrl,
  SEVERITY_RANK,
  SEVERITY_SCHEMA,
  type Severity,
  walkTfFiles,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { actionEnv } from "#app/utils/processEnv";

const DetectPlanDriftParams = type({
  "path?": type.string.describe(
    "path to a `terraform show -json` plan artifact. Defaults to $ARKWARDEN_PLAN_JSON_PATH, then ./plan.json.",
  ),
  "severity_threshold?": SEVERITY_SCHEMA.describe(
    "minimum severity to report (default: the run's configured threshold, else low).",
  ),
  "noise_fields?": type("string[]").describe(
    "extra attribute names to treat as provider-computed noise, in addition to the built-in " +
      "per-provider defaults (aws tags_all, google effective_labels/terraform_labels). An update whose " +
      "ENTIRE diff is noise fields is excluded from drift and listed under `noise_filtered` instead.",
  ),
  "noise_filter?": type("boolean").describe(
    "set false to disable the provider-noise filter entirely and report every mutating change as drift " +
      "(default true).",
  ),
});

/** Read every `.tf` file under `cwd` into `{ file, hcl }` pairs for the resource index. */
function readTfFiles(cwd: string): { file: string; hcl: string }[] {
  const out: { file: string; hcl: string }[] = [];
  for (const file of walkTfFiles(cwd)) {
    try {
      out.push({ file, hcl: readFileSync(join(cwd, file), "utf8") });
    } catch {
      // unreadable file — skip
    }
  }
  return out;
}

export function DetectPlanDriftTool(ctx: LocalToolContext) {
  return tool({
    name: "detect_plan_drift",
    description:
      "Detect infrastructure DRIFT from a `terraform show -json` plan artifact WITHOUT holding cloud " +
      "credentials — the customer's CI runs `terraform plan` (where the creds live) and writes the plan out " +
      "as JSON; this reads that artifact. The sovereign, zero-credential companion to running terraform_plan " +
      "against live state. On a run whose CODE is unchanged (a scheduled drift workflow), every mutating " +
      "`resource_changes[]` entry is drift: a resource updated/deleted/replaced/recreated to reconcile live " +
      "state with code. A `-refresh-only` plan has no `resource_changes`: its `resource_drift[]` entries are " +
      "reported instead, and `compared_with` is then `state` (the last applied state), not `configuration`. Each drifted resource becomes a `reviewer`-source concern at its file:line (returning " +
      "the SAME { concerns, groups, summary } shape as terraform_scan); as drift it is not-code-verifiable by " +
      `the ✗→✓ re-scan (reconciling needs live cloud access — a human decision; ${PRODUCT_NAME} never applies). ` +
      "Drift whose address isn't in code is returned under `unlocated`. DETECTION ONLY — never edits, applies, " +
      "or opens a PR. Returns `found: false` (never an error) when no plan artifact is present.",
    parameters: DetectPlanDriftParams,
    execute: execute(async ({ path, severity_threshold, noise_fields, noise_filter }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied `path` AND the repo-relative
      // default; only the operator-set env var stays unconfined. The default
      // resolves inside the PR's own checkout, so a committed `plan.json`
      // symlink would read anywhere on the runner with no agent involvement.
      const envPlanPath = actionEnv.ARKWARDEN_PLAN_JSON_PATH;
      const planPath =
        path || !envPlanPath ? resolveWithinCwd(cwd, path ?? "plan.json") : envPlanPath;
      let raw: string;
      try {
        raw = readFileSync(planPath, "utf8");
      } catch {
        return skipResult(
          "plan_artifact_not_found",
          `no plan artifact at ${planPath} (write one with \`terraform show -json plan.out > plan.json\`, ` +
            `or set the path arg / $ARKWARDEN_PLAN_JSON_PATH)`,
          {
            key: "found",
            reasonKey: "reason",
            extra: { concerns: [], groups: [], unlocated: [] },
          },
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw || "{}");
      } catch {
        return skipResult("plan_artifact_parse_error", `could not parse JSON at ${planPath}`, {
          key: "found",
          reasonKey: "reason",
          extra: { concerns: [], groups: [], unlocated: [] },
        });
      }
      const document = PlanDocument(parsed);
      if (document instanceof type.errors) {
        return skipResult(
          "plan_artifact_invalid",
          `plan artifact at ${planPath} is not a terraform show -json document: ${document.summary}`,
          {
            key: "found",
            reasonKey: "reason",
            extra: { concerns: [], groups: [], unlocated: [] },
          },
        );
      }

      // Forward-compat: an unknown MAJOR schema means we may be reading a
      // document we do not understand, so say so rather than report a
      // confident 'no drift' derived from keys that may have moved.
      const formatSupported = isSupportedPlanFormat(document.format_version);
      const comparedWithConfiguration = comparesWithConfiguration(document);
      // Provider-noise filter: an update whose ENTIRE diff is provider-computed
      // bookkeeping (aws tags_all, …) is not an operator touching infra. Kept
      // auditable — filtered items are returned, never silently dropped.
      const { kept: drift, filtered: noiseFiltered } =
        noise_filter === false
          ? { kept: detectDrift(document), filtered: [] }
          : filterProviderNoise(detectDrift(document), noise_fields ?? []);
      // State-only removals: the cloud object survives but leaves management, so
      // every later drift scan is blind to it. Reported as a coverage gap — and
      // a STATEFUL forget (a database leaving management) escalates to
      // needs-human: after it, a data-bearing object exists with no destroy
      // protection, no drift visibility, and nothing in code saying so.
      const forgotten = classifyForgotten(document);
      const statefulForgotten = forgotten.filter((f) => f.stateful);
      const tfFiles = readTfFiles(cwd);
      const index = indexTfResources(tfFiles);
      const byAddress = new Map(index.map((e) => [e.address, e]));
      const { concerns: driftConcerns, unlocated } = driftToConcerns(drift, (address) => {
        const e = byAddress.get(address);
        return e ? { file: e.file, line: e.line } : null;
      });
      // Runtime↔static correlation: `action_invocations` is
      // the plan saying "THIS apply invokes provider actions" — the runtime
      // counterpart of the static `imperative-action-trigger` finding. Each
      // invocation is marked with whether a lifecycle trigger in the repo's HCL
      // declares it, so an invocation NOT declared in code stands out.
      const declaredActionRefs = new Set(
        tfFiles.flatMap(({ hcl }) => findActionTriggers(hcl).flatMap((t) => t.actions)),
      );
      // The plan addresses a module-nested invocation absolutely
      // (`module.m.action.t.n`) while the HCL trigger writes the local form
      // (`action.t.n`) — compare with the module path stripped, or every
      // correctly-declared nested action reads as declared_in_code: false.
      const localActionRef = (address: string) => address.replace(/^(?:module\.[^.]+\.)+/, "");
      const actionInvocations = summarizeActionInvocations(document).map((inv) => ({
        ...inv,
        declared_in_code: declaredActionRefs.has(localActionRef(inv.address)),
      }));

      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const minRank = SEVERITY_RANK[threshold];
      const autonomyThreshold = (ctx.payload.autonomyThreshold as Severity | undefined) ?? "high";

      const {
        active,
        suppressed,
        groups,
        batchPlan,
        bySeverity: by_severity,
      } = buildConcernResult(ctx, driftConcerns, {
        cwd,
        minRank,
        grouping: "file",
        autonomyThreshold,
        // drift is a narrow concern source — join any prior scan baseline so a
        // later ✗→✓ verify doesn't read the whole workspace as regressions.
        baselineMode: "merge",
        openRemediationPrs: await listOpenRemediationPrs(ctx),
      });

      log.info(
        `» detect_plan_drift: ${active.length} drifted resource(s) ≥ ${threshold} from ${planPath}` +
          (noiseFiltered.length ? `, ${noiseFiltered.length} noise-filtered` : "") +
          (unlocated.length ? `, ${unlocated.length} unlocated` : "") +
          (statefulForgotten.length ? `, ${statefulForgotten.length} STATEFUL forget(s)` : "") +
          (suppressed.length ? ` (${suppressed.length} suppressed)` : ""),
      );

      const coverageGap = formatSupported
        ? undefined
        : `plan artifact declares format_version ${document.format_version} — this parser reads 1.x; ` +
          "results may be incomplete";

      // Record the drift statement for terraform_emit_evidence: drift (with the
      // forgotten blind-spot list and any coverage gap) enters the SIGNED
      // bundle instead of dying as a run verdict. The statement is built from
      // the UNTHRESHOLDED drift set — evidence must not shrink with a
      // reporting preference.
      scanSessionOf(ctx.toolState).lastDrift = buildDriftStatement({
        sourceFile: planPath,
        kept: drift,
        filtered: noiseFiltered,
        forgotten,
        unlocated: unlocated.length,
        coverageGaps: coverageGap ? [coverageGap] : [],
        comparedWithConfiguration,
      });

      const needsHumanReasons = statefulForgotten.map(
        (f) =>
          `plan forgets STATEFUL resource ${f.address} (${f.type}) — after this apply it keeps existing ` +
          "with no destroy protection and no drift visibility; confirm the removal is intentional",
      );

      return toolOk({
        found: true,
        source_file: planPath,
        drift: active.length > 0,
        compared_with: comparedWithConfiguration ? "configuration" : "state",
        summary: {
          drifted: active.length,
          suppressed: suppressed.length,
          noise_filtered: noiseFiltered.length,
          unlocated: unlocated.length,
          groups: groups.length,
          by_severity,
        },
        groups: groups.map((g) => ({
          ...g,
          doc_urls: docUrlsForGroup(g, active),
        })),
        batch_plan: batchPlan,
        concerns: active.map((c) => ({ ...c, doc_url: ruleDocUrl(c) })),
        // A resource that drifted but isn't in code (e.g. deleted from the config but
        // still in state) — surfaced honestly, not hidden.
        unlocated,
        // Drift excluded as provider-computed bookkeeping (aws tags_all, …) —
        // listed field-by-field so the filtering is auditable, never silent.
        noise_filtered: noiseFiltered,
        // Resources the plan would drop from state while the real object keeps
        // existing. NOT drift and NOT a destroy — but after this, drift detection
        // can no longer see them, so the gap is stated rather than assumed away.
        // Each entry carries `stateful`; a stateful forget escalates below.
        forgotten,
        // Provider actions THIS plan will invoke (TF 1.15 `action_invocations`) —
        // the runtime counterpart of the static `imperative-action-trigger`
        // finding; `declared_in_code: false` means the plan invokes an action no
        // lifecycle trigger in the repo declares.
        action_invocations: actionInvocations,
        // Deterministic escalation (mirrors terraform_plan's needs_human): a
        // stateful resource leaving management is a human decision, not a verdict.
        needs_human: needsHumanReasons.length > 0,
        needs_human_reasons: needsHumanReasons,
        ...(coverageGap ? { coverage_gap: coverageGap } : {}),
      });
    }),
  });
}
