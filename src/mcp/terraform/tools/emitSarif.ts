import { errorMessage } from "@arkwarden/core/errors";
import { type } from "arktype";
import { SARIF_FILE } from "#app/brand";
import { runAssessmentPipeline } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
import { resolveWithinCwdKeepingName } from "#app/mcp/pathWithinCwd";
import { execute, skipResult, tool, toolOk } from "#app/mcp/shared";
import { concernsForEgress } from "#app/mcp/terraform/egressRedaction";
import { writeEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import {
  buildSarifReport,
  lineageResolver,
  loadResolvedLedger,
  repoFileReader,
  type Severity,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { scanContextOf } from "#app/utils/run/findingDetails";

const TerraformEmitSarifParams = type({
  "output_path?": type.string.describe(
    `where to write the SARIF file (default: ./${SARIF_FILE} in the workspace). Upload it with github/codeql-action/upload-sarif to populate the repo's Security tab.`,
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
    execute: execute(async ({ output_path }) => {
      // the operator's threshold only: a threshold the model picks could drop real findings from an
      // artefact that is signed or committed as evidence
      const threshold: Severity = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
      // The assessment pipeline itself, not a second copy of its front half.
      // This block used to re-implement detect → scope → scan → filter → suppress,
      // and had already drifted: it omitted `applyScannerAvailability`, so when a
      // covering scanner was licence-gated or absent the scorecard honestly
      // reported a coverage gap while the SARIF still filtered by the pre-check
      // scope — silently claiming Security-tab coverage of a language nothing had
      // scanned. Sharing the pipeline also puts this call on the scanner cache.
      const { cwd, concerns, suppressed } = await runAssessmentPipeline(
        scanContextOf(ctx),
        threshold,
        () => suppliedPlanFor(ctx),
      );
      const suppressedCount = suppressed.length;
      const report = buildSarifReport(concernsForEgress(concerns), {
        lineageOf: lineageResolver(repoFileReader(cwd)),
        resolved: loadResolvedLedger(cwd),
      });
      // SECURITY: confine the agent-supplied output_path to the workspace so it
      // can't be used to clobber arbitrary files on the runner (the action
      // process runs outside the shell sandbox). Computed BEFORE the try so an
      // escape attempt surfaces as a clear error, not a "write failed" skip.
      const target = resolveWithinCwdKeepingName(cwd, output_path ?? SARIF_FILE);
      try {
        // the workspace is shell-writable: write without following a link at the path or in a parent
        writeEmittedArtefact(ctx.toolState, cwd, target, `${JSON.stringify(report, null, 2)}\n`);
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
