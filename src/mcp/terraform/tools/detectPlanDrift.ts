import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { resolveWithinCwd } from "#app/mcp/pathSafety";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { indexTfResources } from "#app/mcp/terraform/cspm";
import { docUrlsForGroup, ruleDocUrl } from "#app/mcp/terraform/decisions";
import { detectDrift, driftToConcerns, PlanDocument } from "#app/mcp/terraform/planDrift";
import { SEVERITY_RANK, type Severity, skipResult } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";

export const DetectPlanDriftParams = type({
  "path?": type.string.describe(
    "path to a `terraform show -json` plan artifact. Defaults to $TERRAMEND_PLAN_JSON_PATH, then ./plan.json.",
  ),
  "severity_threshold?": type("'critical' | 'high' | 'medium' | 'low' | 'info'").describe(
    "minimum severity to report (default: the run's configured threshold, else low).",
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
      "state with code. Each drifted resource becomes a `reviewer`-source concern at its file:line (returning " +
      "the SAME { concerns, groups, summary } shape as terraform_scan); as drift it is not-code-verifiable by " +
      "the ✗→✓ re-scan (reconciling needs live cloud access — a human decision; Terramend never applies). " +
      "Drift whose address isn't in code is returned under `unlocated`. DETECTION ONLY — never edits, applies, " +
      "or opens a PR. Returns `found: false` (never an error) when no plan artifact is present.",
    parameters: DetectPlanDriftParams,
    execute: execute(async ({ path, severity_threshold }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied `path` to the workspace; the env-var
      // fallback is operator-controlled, so it stays unconfined.
      const planPath = path
        ? resolveWithinCwd(cwd, path)
        : process.env.TERRAMEND_PLAN_JSON_PATH || join(cwd, "plan.json");
      let raw: string;
      try {
        raw = readFileSync(planPath, "utf8");
      } catch {
        return skipResult(
          "plan_artifact_not_found",
          `no plan artifact at ${planPath} (write one with \`terraform show -json plan.out > plan.json\`, ` +
            `or set the path arg / $TERRAMEND_PLAN_JSON_PATH)`,
          { key: "found", reasonKey: "reason", extra: { concerns: [], groups: [], unlocated: [] } },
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
          { key: "found", reasonKey: "reason", extra: { concerns: [], groups: [], unlocated: [] } },
        );
      }

      const drift = detectDrift(document);
      const index = indexTfResources(readTfFiles(cwd));
      const byAddress = new Map(index.map((e) => [e.address, e]));
      const { concerns: driftConcerns, unlocated } = driftToConcerns(drift, (address) => {
        const e = byAddress.get(address);
        return e ? { file: e.file, line: e.line } : null;
      });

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
      });

      log.info(
        `» detect_plan_drift: ${active.length} drifted resource(s) ≥ ${threshold} from ${planPath}` +
          (unlocated.length ? `, ${unlocated.length} unlocated` : "") +
          (suppressed.length ? ` (${suppressed.length} suppressed)` : ""),
      );

      return toolOk({
        found: true,
        source_file: planPath,
        drift: active.length > 0,
        summary: {
          drifted: active.length,
          suppressed: suppressed.length,
          unlocated: unlocated.length,
          groups: groups.length,
          by_severity,
        },
        groups: groups.map((g) => ({ ...g, doc_urls: docUrlsForGroup(g, active) })),
        batch_plan: batchPlan,
        concerns: active.map((c) => ({ ...c, doc_url: ruleDocUrl(c) })),
        // A resource that drifted but isn't in code (e.g. deleted from the config but
        // still in state) — surfaced honestly, not hidden.
        unlocated,
      });
    }),
  });
}
