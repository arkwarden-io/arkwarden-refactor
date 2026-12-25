import { type } from "arktype";
import { countedScorecard, renderAssessmentMarkdown, runAssessmentPipeline } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { incompleteSources } from "#app/mcp/terraform/incompleteSources";
import { recordScanConcerns, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import { SEVERITY_RANK, SEVERITY_SCHEMA, type Severity } from "#app/scan/index";
import { log } from "#app/utils/cli";
import {
  COUNTS_ONLY_NOTE,
  findingDetailsShown,
  scanContextOf,
} from "#app/utils/run/findingDetails";

/** `terraform_assess`, over the read-only pipeline in `mcp/assess.ts`. */

const TerraformAssessParams = type({
  "severity_threshold?": SEVERITY_SCHEMA.describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
  ),
});

export function TerraformAssessTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_assess",
    description:
      "Read-only IaC best-practice ASSESSMENT (the Assess pillar — the scanner engine surfaced as a " +
      "product). Terraform-first, but it also assesses every other IaC language the installed scanners parse " +
      "(CloudFormation, Kubernetes, Helm, Dockerfile, Azure ARM/Bicep, Serverless, Ansible; OpenTofu `.tf`/" +
      "`.tofu`) — scope it with the `iac_languages` input. Runs the deterministic scanners, then returns a " +
      "deterministic `scorecard` (overall `posture` — clean / advisory / action-required, `by_severity` counts, " +
      "a `languages` breadth block, `top_risks`, an indicative compliance-crosswalk summary, and a five-status " +
      "`verification` coverage block) plus a ready-to-post `markdown` report. It NEVER modifies any file or opens " +
      "a PR — use it to report posture (e.g. in a job summary or a CI gate on `posture`). A detected language no " +
      "scanner can read (e.g. Pulumi) is reported under `languages.unsupported`, never silently dropped. Pairs " +
      "with `terraform_emit_sarif` (Security tab), `terraform_emit_evidence` (auditor bundle), and `infracost_diff` " +
      "/ `terraform_version_currency`. For the proven fix loop (Terraform only), use `terraform_scan` + Remediate.",
    parameters: TerraformAssessParams,
    execute: execute(async ({ severity_threshold }) => {
      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";

      const { cwd, selection, languageScope, outcomes, concerns, scorecard, delta } =
        await runAssessmentPipeline(scanContextOf(ctx), threshold, () => suppliedPlanFor(ctx));
      // a mistyped iac_languages token is silently ignored otherwise — surface it
      // like a mistyped tools_enabled token so the operator knows their scope
      // narrowing didn't take.
      if (languageScope.unknown_tokens.length > 0) {
        log.warning(
          `» iac_languages: ignoring unrecognised language(s) [${languageScope.unknown_tokens.join(", ")}]`,
        );
      }
      // Publish the reported concern set (the pipeline already applied suppressions)
      // so finalizeSuccessRun's emitFindingsOutputs + reportToCloud fire — assess IS
      // the report path, but lastScanConcerns was only ever set by terraform_scan
      // (Remediate), so Cloud reporting silently no-opped in Assess.
      recordScanConcerns(
        scanSessionOf(ctx.toolState),
        concerns,
        incompleteSources({
          outcomes,
          cwd,
          minRank: SEVERITY_RANK[threshold],
          languages: languageScope,
        }),
      );
      // On a public repository the report the agent posts counts findings without naming them,
      // and the scorecard it is handed names none either (`details`). The concern set above,
      // which feeds the outputs, the SARIF and the Cloud report, is the full one.
      const shown = findingDetailsShown(ctx.toolState);
      const markdown = renderAssessmentMarkdown(scorecard, {
        delta,
        ...(shown ? {} : { countsOnly: { note: COUNTS_ONLY_NOTE } }),
      });

      const ran = outcomes.filter((o) => o.ran).map((o) => o.source);
      // a mistyped tools_enabled token is otherwise silently ignored; in a
      // read-only assessment that's a footgun (the operator thinks they configured
      // something they didn't). Surface it the same way terraform_scan does.
      if (selection.unknownTokens.length > 0) {
        log.warning(
          `» tools_enabled: ignoring unrecognised tool(s) [${selection.unknownTokens.join(", ")}]`,
        );
      }
      log.info(
        `» terraform_assess: ${scorecard.posture} — ${scorecard.total} concern(s) ` +
          `(${scorecard.compliance.controls_touched} control(s) across ${scorecard.compliance.frameworks.length} framework(s)) ` +
          `across [${scorecard.languages.scanned.join(", ")}] from [${ran.join(", ")}]`,
      );
      return toolOk({
        scanned_dir: cwd,
        scanners_ran: ran,
        // multi-language breadth: the languages detected/scanned + any detected
        // language no scanner could assess (surfaced, never silently dropped).
        languages: {
          detected: languageScope.detected,
          scanned: languageScope.scanned,
          unsupported: languageScope.unsupported,
          unknown_tokens: languageScope.unknown_tokens,
          truncated: languageScope.truncated,
        },
        // parity with terraform_scan: which tools were licence-gated off, which
        // the operator disabled, and which tokens were unrecognised — so the
        // assessment is honest about its own coverage, not silently partial.
        tool_selection: {
          licence_gated: selection.gated,
          disabled: selection.disabled,
          unknown_tokens: selection.unknownTokens,
        },
        scorecard: shown ? scorecard : countedScorecard(scorecard),
        markdown,
        ...(shown
          ? {}
          : {
              details_hidden:
                "This run counts findings (the repository is public, its visibility is unknown, or " +
                "`details: counts` is set): post the markdown as it is, and name no finding " +
                "(rule, file, resource) anywhere a person can read it.",
            }),
      });
    }),
  });
}
