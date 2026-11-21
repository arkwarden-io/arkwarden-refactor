import { readFileSync } from "node:fs";
import { resolveWithinCwd } from "@infraweaver-io/sandbox/pathSafety";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { listOpenRemediationPrs } from "#app/mcp/staleFix";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { cappedSummary, SeedCapParams, seedCapsFrom } from "#app/mcp/terraform/coverage";
import { docUrlsForGroup, ruleDocUrl } from "#app/mcp/terraform/decisions";
import { parseFindingsFile } from "#app/mcp/terraform/findings";
import { type Concern, SEVERITY_RANK, type Severity, skipResult } from "#app/mcp/terraform/types";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
import { log } from "#app/utils/cli";
import { actionEnv } from "#app/utils/processEnv";

const ReadFindingsParams = type({
  "path?": type.string.describe(
    "path to the Assessor's findings.json. Defaults to $INFRAWEAVER_FINDINGS_PATH, then ./findings.json in the workspace.",
  ),
  "severity_threshold?": type("'critical' | 'high' | 'medium' | 'low' | 'info'").describe(
    "minimum severity to report (default: the run's configured threshold, else low).",
  ),
  "group_by?": type("'file' | 'rule'").describe(
    "'file' (default) makes one group per file; 'rule' groups a single rule across all files into one group.",
  ),
  ...SeedCapParams,
});

export function ReadFindingsTool(ctx: LocalToolContext) {
  return tool({
    name: "read_findings",
    description:
      "Load best-practice concerns from a terraform-reviewer (Assessor) findings.json INSTEAD of running " +
      "the scanners. Returns the SAME { concerns, groups, summary } shape as terraform_scan, so Remediate " +
      "consumes it identically. `human_only` findings and non-Terraform files are dropped. Concerns from " +
      "checkov / tflint / terraform-fmt re-verify deterministically (✗→✓); findings exclusive to the reviewer " +
      `(tfsec / infracost / llm) carry source \`reviewer\` and can't be reproduced by ${PRODUCT_NAME}'s scanners, so ` +
      "terraform_verify_remediation will report them unresolved — rely on terraform_validate + your explanation " +
      "for those. Returns `found: false` (never an error) when no findings.json is present.",
    parameters: ReadFindingsParams,
    execute: execute(async (input) => {
      const { path, severity_threshold, group_by } = input;
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied `path` AND the repo-relative default
      // so neither is an arbitrary file-read primitive. The default is confined
      // too because it resolves inside the PR's own checkout — committing
      // `findings.json` as a symlink aims it anywhere on the runner without
      // needing to influence the agent. Only $INFRAWEAVER_FINDINGS_PATH stays
      // unconfined: it comes from the operator's workflow, not the pull request.
      const envFindingsPath = actionEnv.INFRAWEAVER_FINDINGS_PATH;
      const findingsPath =
        path || !envFindingsPath ? resolveWithinCwd(cwd, path ?? "findings.json") : envFindingsPath;
      let raw: string;
      try {
        raw = readFileSync(findingsPath, "utf8");
      } catch {
        return skipResult(
          "findings_not_found",
          `no findings.json at ${findingsPath} (set the path arg or $INFRAWEAVER_FINDINGS_PATH)`,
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
      const autonomyThreshold = (ctx.payload.autonomyThreshold as Severity | undefined) ?? "high";
      const {
        active,
        suppressed,
        groups,
        batchPlan,
        bySeverity: by_severity,
        capped,
      } = buildConcernResult(ctx, parsed, {
        cwd,
        minRank,
        grouping,
        autonomyThreshold,
        seedCaps: seedCapsFrom(input),
        openRemediationPrs: await listOpenRemediationPrs(ctx),
      });
      const cappedBlock = cappedSummary(capped);

      log.info(
        `» read_findings: ${active.length} concern(s) ≥ ${threshold} from ${findingsPath}` +
          (suppressed.length ? ` (${suppressed.length} suppressed)` : "") +
          (cappedBlock ? ` (${cappedBlock.count} capped)` : "") +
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
        ...(cappedBlock ? { capped: cappedBlock } : {}),
        // LLM01. These concerns were parsed out of a file in the workspace —
        // a SARIF or findings.json the repo supplied — so every `evidence`
        // string arrives from outside with no provenance at all. Same notice as
        // the other concern-producing tools; see `mcp/untrustedContent.ts`.
        untrusted_data: UNTRUSTED_DATA_NOTICE,
      });
    }),
  });
}
