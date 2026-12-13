import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { renderStandardsReportMarkdown, standardsReport } from "#app/mcp/terraform/standardsReport";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import { log } from "#app/utils/cli";

const TerraformStandardsReportParams = type({
  "markdown?": "boolean",
});

export function TerraformStandardsReportTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_standards_report",
    description:
      "The STANDARDS report for a Terraform estate — what conventions this repository actually " +
      "follows, where it departs from them, and what is already conforming. A different question " +
      "from terraform_assess, which is a SECURITY posture scorecard driven by scanner severity; " +
      "this is a rendering over the frozen native rule set and runs no scanner of its own. " +
      "Returns (1) `conventions` — observations counted off the tree (module pinning, provider " +
      "pinning, root version constraints, typed variables, documented module interfaces), each " +
      "with `adopted`/`total` and a verdict of followed / mixed / not-followed / NOT-APPLICABLE; " +
      "(2) `violations` — native findings from rules that state a defect, one row per rule; " +
      "(3) `convention_departures` — findings from the six `style` rules, counted APART because " +
      "they cite no compliance control by design and gate nothing; (4) `conforming` — rules that " +
      "ran and found nothing; (5) `inconclusive` — rules that could NOT run (the two provider-" +
      "schema-backed ones, when the directory is not `terraform init`-ed). " +
      "Two honesty rules it will not break: a convention dimension with nothing to observe is " +
      "`not-applicable`, NEVER `followed` — a repo with no module calls has no pinning convention; " +
      "and a rule that did not run is never listed as conforming. Deterministic: the same tree " +
      "renders the same report and the same counts every run. Pass `markdown: true` for the " +
      "rendered handover document as well as the structured data.",
    parameters: TerraformStandardsReportParams,
    execute: execute(async ({ markdown }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // The walk alone answers "is there anything here at all"; reading every
      // file's CONTENTS to ask it made the empty case cost a full tree read and
      // the ordinary case cost one more than the report itself needs.
      if (walkTfFiles(cwd).length === 0) {
        return toolOk({
          conventions: [],
          violations: [],
          convention_departures: [],
          conforming: [],
          inconclusive: [],
          summary: {
            violations: 0,
            convention_departures: 0,
            conforming: 0,
            inconclusive: 0,
            applicable_rules: 0,
            clean: true,
          },
          note: "no `.tf` files found in the workspace — nothing to report on",
        });
      }
      const report = await standardsReport(cwd, {
        identifierStyle: ctx.payload.identifierStyle,
        naming: ctx.payload.naming,
        plan: suppliedPlanFor(ctx),
      });
      scanSessionOf(ctx.toolState).standardsReport = report;
      log.info(
        `» terraform_standards_report: ${report.summary.violations} violation(s), ` +
          `${report.summary.convention_departures} convention departure(s), ` +
          `${report.summary.conforming} conforming` +
          (report.summary.inconclusive > 0 ? `, ${report.summary.inconclusive} not checked` : ""),
      );
      return toolOk({
        ...report,
        ...(markdown ? { markdown: renderStandardsReportMarkdown(report) } : {}),
      });
    }),
  });
}
