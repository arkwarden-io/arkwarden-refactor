import { type } from "arktype";
import { runAssessmentPipeline } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
import { resolveWithinCwdKeepingName } from "#app/mcp/pathWithinCwd";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { writeEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import {
  buildOscalAssessmentResults,
  DEFAULT_OSCAL_PATH,
  OSCAL_VERSION,
} from "#app/mcp/terraform/oscal";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import type { Severity } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";
import { scanContextOf } from "#app/utils/run/findingDetails";

const TerraformEmitOscalParams = type({
  "output_path?": type.string.describe(
    `where to write the OSCAL Assessment Results (default: ./${DEFAULT_OSCAL_PATH}). Commit it so the compliance/ path is the auditable, GRC-importable trail.`,
  ),
});

export function TerraformEmitOscalTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_oscal",
    description:
      "Emit the read-only assessment as strict NIST OSCAL 1.1.2 ASSESSMENT RESULTS JSON (default " +
      `\`${DEFAULT_OSCAL_PATH}\`) — the same indicative crosswalk assessment as ` +
      "`terraform_emit_evidence`, but in the format a GRC tool that imports OSCAL (compliance-trestle / C2P / " +
      "Auditree) ingests directly. Every open concern becomes a `not-satisfied` finding against the control " +
      "objective it touches, with its five-status verdict carried as a prop; UUIDs are deterministic so " +
      "re-runs diff cleanly. It NEVER modifies Terraform or opens a PR, and is INDICATIVE (crosswalk-derived, " +
      "no formal assessment plan) — never an audit verdict and never a satisfied it can't code-verify. Use " +
      "this only when a buyer's GRC tooling actually consumes OSCAL; otherwise `terraform_emit_evidence` is lighter.",
    parameters: TerraformEmitOscalParams,
    execute: execute(async ({ output_path }) => {
      // the operator's threshold only: a threshold the model picks could drop real findings from an
      // artefact that is signed or committed as evidence
      const threshold: Severity = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
      const { cwd, scorecard, crosswalk } = await runAssessmentPipeline(
        scanContextOf(ctx),
        threshold,
        () => suppliedPlanFor(ctx),
      );

      // SECURITY: confine the agent-supplied path to the workspace (same guard as
      // terraform_emit_evidence / terraform_emit_sarif).
      const target = resolveWithinCwdKeepingName(cwd, output_path ?? DEFAULT_OSCAL_PATH);
      const gh = githubContext();
      const doc = buildOscalAssessmentResults({
        scorecard,
        crosswalk,
        subject: {
          scanned_dir: cwd,
          repo: gh.repository,
          ref: gh.refName,
          commit: gh.sha,
        },
        generatedAt: new Date().toISOString(),
      });
      // (the default compliance/ dir may not exist yet on a first run; the writer creates it)
      writeEmittedArtefact(ctx.toolState, cwd, target, `${JSON.stringify(doc, null, 2)}\n`);
      const result = doc["assessment-results"].results[0];
      const findings = result?.findings.length ?? 0;
      log.info(
        `» terraform_emit_oscal: ${scorecard.posture} — ${findings} OSCAL finding(s) → ${target}`,
      );
      return toolOk({
        output_path: target,
        posture: scorecard.posture,
        findings,
        oscal_version: OSCAL_VERSION,
      });
    }),
  });
}
