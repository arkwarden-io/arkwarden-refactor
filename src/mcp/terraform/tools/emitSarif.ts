import { writeFileSync } from "node:fs";
import { errorMessage } from "@infraweaver-io/core/errors";
import { resolveWithinCwd } from "@infraweaver-io/sandbox/pathSafety";
import { type } from "arktype";
import { SARIF_FILE } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { buildSarifReport } from "#app/mcp/terraform/findings";
import {
  checkovFrameworksFor,
  detectIacLanguages,
  inLanguageScope,
  resolveLanguageScope,
} from "#app/mcp/terraform/iacLanguages";
import { runScanners } from "#app/mcp/terraform/scanners";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppressConcerns } from "#app/mcp/terraform/suppressions";
import {
  dedupe,
  SEVERITY_RANK,
  type Severity,
  skipResult,
  sortConcerns,
} from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { resolveToolSelection } from "#app/utils/prompt/toolSelection";
import { resolveModuleCredentialEnv } from "#app/utils/setup/registryAuth";

export const TerraformEmitSarifParams = type({
  "output_path?": type.string.describe(
    `where to write the SARIF file (default: ./${SARIF_FILE} in the workspace). Upload it with github/codeql-action/upload-sarif to populate the repo's Security tab.`,
  ),
  "severity_threshold?": type("'critical' | 'high' | 'medium' | 'low' | 'info'").describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
  ),
});

export function TerraformEmitSarifTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_sarif",
    description:
      "Emit the current best-practice scan as a SARIF 2.1.0 file for GitHub code-scanning. Re-runs " +
      `the scanners and writes a SARIF report (default \`${SARIF_FILE}\`) that a later workflow step uploads ` +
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
      // Mirror the Assess pillar's multi-language scope so the Security tab reflects
      // exactly what the assessment reports — Terraform plus every other IaC language
      // the scanners parse (scoped by `iac_languages`), not Terraform alone.
      const languageScope = resolveLanguageScope(ctx.payload.iacLanguages, detectIacLanguages(cwd));
      // same selection + module-fetch credential as terraform_scan, so the
      // SARIF report mirrors exactly what a scan reports (no extra gated tools).
      const outcomes = runScanners(cwd, {
        selection: resolveToolSelection(ctx.payload),
        terraformEnv: resolveModuleCredentialEnv(ctx.payload, {
          sshKeyDir: ctx.tmpdir,
        }),
        checkovFrameworks: checkovFrameworksFor(languageScope.scanned),
        toolsNetwork: ctx.payload.toolsNetwork,
        // the SAME threshold everywhere a scan happens. A verifier running on a
        // different one would report a finding resolved because the knob moved.
        repeatedLiteralThreshold: ctx.payload.repeatedLiteralThreshold,
      });
      const inScope = inLanguageScope(languageScope);
      const concerns = suppressConcerns(
        sortConcerns(dedupe(outcomes.flatMap((o) => o.concerns)))
          .filter(inScope)
          .filter((c) => SEVERITY_RANK[c.severity] >= minRank),
        cwd,
      );
      const suppressedCount = concerns.filter((c) => c.suppression).length;
      const report = buildSarifReport(concerns);
      // SECURITY: confine the agent-supplied output_path to the workspace so it
      // can't be used to clobber arbitrary files on the runner (the action
      // process runs outside the shell sandbox). Computed BEFORE the try so an
      // escape attempt surfaces as a clear error, not a "write failed" skip.
      const target = resolveWithinCwd(cwd, output_path ?? SARIF_FILE);
      try {
        writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      } catch (e) {
        return skipResult(
          "sarif_write_failed",
          `could not write SARIF to ${target}: ${errorMessage(e)}`,
        );
      }
      // record the agent-emitted path so the end-of-run findings-output safety
      // net (finalizeSuccessRun) defers to this file instead of rewriting it.
      scanSessionOf(ctx.toolState).emittedSarifPath = target;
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
