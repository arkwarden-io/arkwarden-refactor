import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { resolveWithinCwd } from "#app/mcp/pathSafety";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import {
  ExternalFindingsFile,
  indexTfResources,
  mapExternalFindings,
} from "#app/mcp/terraform/cspm";
import { docUrlsForGroup, ruleDocUrl } from "#app/mcp/terraform/decisions";
import { SEVERITY_RANK, type Severity, skipResult } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";

export const IngestExternalFindingsParams = type({
  "path?": type.string.describe(
    "path to a CSPM / external-findings JSON file. Defaults to $TERRAMEND_EXTERNAL_FINDINGS_PATH, then ./external-findings.json.",
  ),
  "severity_threshold?": type("'critical' | 'high' | 'medium' | 'low' | 'info'").describe(
    "minimum severity to report (default: the run's configured threshold, else low).",
  ),
  "group_by?": type("'file' | 'rule'").describe(
    "'file' (default) makes one group per file; 'rule' groups a single rule across files.",
  ),
});

/** Read every `.tf` file under `cwd` into `{ file, hcl }` pairs for the resource index. */
function readTfFiles(cwd: string): { file: string; hcl: string }[] {
  const out: { file: string; hcl: string }[] = [];
  for (const file of walkTfFiles(cwd)) {
    try {
      out.push({ file, hcl: readFileSync(join(cwd, file), "utf8") });
    } catch {
      // unreadable file — skip, the index just won't include it
    }
  }
  return out;
}

export function IngestExternalFindingsTool(ctx: LocalToolContext) {
  return tool({
    name: "ingest_external_findings",
    description:
      "Ingest a CSPM / external cloud-security feed (Wiz, Orca, Prisma, or any tool) and map each alert " +
      "to the exact Terraform resource in the repo, so a runtime cloud finding can enter Remediate WITHOUT " +
      "Terramend holding cloud credentials — the customer's tool holds them and emits the JSON; we only read " +
      "its output. Alerts are matched to a resource by Terraform address, then type+name, then by correlating " +
      "a cloud id / ARN against the resource block's values. Mapped alerts become `reviewer`-source concerns " +
      "at the resource's file:line and return the SAME { concerns, groups, summary } shape as terraform_scan; " +
      "as `reviewer` concerns they are not-code-verifiable by the ✗→✓ re-scan unless the misconfig also fires " +
      "a local scanner rule (rely on terraform_validate + your explanation). Alerts that can't be tied to a " +
      "resource in code are returned under `unmapped` — never dropped, never a fabricated finding. Returns " +
      "`found: false` (never an error) when no feed is present.",
    parameters: IngestExternalFindingsParams,
    execute: execute(async ({ path, severity_threshold, group_by }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied `path` to the workspace (no arbitrary
      // file read); the env-var fallback is operator-controlled, so it stays free.
      const feedPath = path
        ? resolveWithinCwd(cwd, path)
        : process.env.TERRAMEND_EXTERNAL_FINDINGS_PATH || join(cwd, "external-findings.json");
      let raw: string;
      try {
        raw = readFileSync(feedPath, "utf8");
      } catch {
        return skipResult(
          "external_findings_not_found",
          `no external-findings file at ${feedPath} (set the path arg or $TERRAMEND_EXTERNAL_FINDINGS_PATH)`,
          { key: "found", reasonKey: "reason", extra: { concerns: [], groups: [], unmapped: [] } },
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw || "{}");
      } catch {
        return skipResult("external_findings_parse_error", `could not parse JSON at ${feedPath}`, {
          key: "found",
          reasonKey: "reason",
          extra: { concerns: [], groups: [], unmapped: [] },
        });
      }
      const feed = ExternalFindingsFile(parsed);
      if (feed instanceof type.errors) {
        return skipResult(
          "external_findings_invalid",
          `external-findings file at ${feedPath} does not match the expected shape: ${feed.summary}`,
          { key: "found", reasonKey: "reason", extra: { concerns: [], groups: [], unmapped: [] } },
        );
      }

      const index = indexTfResources(readTfFiles(cwd));
      const { concerns: mapped, unmapped } = mapExternalFindings(feed.findings, index);

      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const minRank = SEVERITY_RANK[threshold];
      const grouping = group_by ?? ctx.payload.grouping ?? "file";
      const autonomyThreshold = (ctx.payload.autonomyThreshold as Severity | undefined) ?? "high";

      // Same concerns→result pipeline as terraform_scan / read_findings, so Remediate
      // consumes an ingested CSPM feed identically to a native scan.
      const {
        active,
        suppressed,
        groups,
        batchPlan,
        bySeverity: by_severity,
      } = buildConcernResult(ctx, mapped, {
        cwd,
        minRank,
        grouping,
        autonomyThreshold,
        // an external feed is a narrow concern source — join any prior scan
        // baseline so a later ✗→✓ verify doesn't read the workspace as regressions.
        baselineMode: "merge",
      });

      log.info(
        `» ingest_external_findings: ${active.length} concern(s) ≥ ${threshold} from ${feedPath}` +
          (unmapped.length ? `, ${unmapped.length} unmapped` : "") +
          (suppressed.length ? ` (${suppressed.length} suppressed)` : "") +
          ` (${groups.length} ${grouping}-group(s))`,
      );

      return toolOk({
        found: true,
        source_file: feedPath,
        grouping,
        summary: {
          total: active.length,
          suppressed: suppressed.length,
          unmapped: unmapped.length,
          groups: groups.length,
          by_severity,
        },
        groups: groups.map((g) => ({ ...g, doc_urls: docUrlsForGroup(g, active) })),
        batch_plan: batchPlan,
        concerns: active.map((c) => ({ ...c, doc_url: ruleDocUrl(c) })),
        // Surfaced honestly so an alert with no matching resource in code is visible,
        // not silently swallowed — the operator can widen the repo or fix the mapping.
        unmapped,
      });
    }),
  });
}
