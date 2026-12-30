import { basename } from "node:path";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import { runAssessmentPipeline } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
import { resolveWithinCwdKeepingName } from "#app/mcp/pathWithinCwd";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { writeEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import { loadSigningKey, signatureMetadata, signBytes } from "#app/mcp/terraform/signing";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import {
  buildVexDocument,
  CYCLONEDX_COMPATIBLE_SPEC_VERSION,
  CYCLONEDX_SPEC_VERSION,
  DEFAULT_VEX_PATH,
} from "#app/mcp/terraform/vex";
import type { Severity } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";
import { scanContextOf } from "#app/utils/run/findingDetails";

const TerraformEmitVexParams = type({
  "output_path?": type.string.describe(
    `where to write the CycloneDX VEX (default: ./${DEFAULT_VEX_PATH}). Commit it so the compliance/ path is the auditable trail.`,
  ),
});

export function TerraformEmitVexTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_vex",
    description:
      `Emit the read-only assessment as a CYCLONEDX ${CYCLONEDX_SPEC_VERSION} VEX document (default ` +
      `\`${DEFAULT_VEX_PATH}\`) — the same open concerns as \`terraform_emit_evidence\`, in the ` +
      "vulnerability-exchange format a downstream SBOM/security scanner ingests directly. Each concern " +
      "becomes one `vulnerabilities[]` entry: the scanner rule id in `id`/`source`, file/line in the " +
      "affected `file` component + properties, and an HONEST `analysis.state` from the five-status verdict " +
      "(`exploitable` for a code-verified violation, `in_triage` for a native rule below the verified band) — " +
      "`not_affected` is NEVER emitted for an unfired control. UUIDs are name-based (deterministic for " +
      "the same commit + generation time); when ARKWARDEN_SIGNING_KEY is set the document is signed " +
      "(detached Ed25519 `.sig` beside the file, public key + fingerprint embedded in the metadata " +
      "properties so it verifies offline). It NEVER modifies Terraform or opens a PR. Pairs with " +
      `\`terraform_emit_evidence\` (${PRODUCT_NAME}'s own schema) and \`terraform_emit_oscal\` (GRC import).`,
    parameters: TerraformEmitVexParams,
    execute: execute(async ({ output_path }) => {
      // the operator's threshold only: a threshold the model picks could drop real findings from an
      // artefact that is signed or committed as evidence
      const threshold: Severity = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
      const { cwd, open } = await runAssessmentPipeline(scanContextOf(ctx), threshold, () =>
        suppliedPlanFor(ctx),
      );

      // SECURITY: confine the agent-supplied path to the workspace (same guard
      // as terraform_emit_evidence / terraform_emit_sarif).
      const target = resolveWithinCwdKeepingName(cwd, output_path ?? DEFAULT_VEX_PATH);
      // load (and validate) the key BEFORE any bytes hit disk — a set-but-
      // malformed key must fail the tool without leaving an unsigned artefact
      // behind for a retry/later step to pick up (same order as evidence.ts).
      const signingKey = loadSigningKey();
      const sigPath = `${target}.sig`;
      const gh = githubContext();
      const doc = buildVexDocument({
        concerns: open,
        subject: {
          scanned_dir: cwd,
          repo: gh.repository,
          ref: gh.refName,
          commit: gh.sha,
        },
        generatedAt: new Date().toISOString(),
        signature: signingKey ? signatureMetadata(signingKey, basename(sigPath)) : null,
      });
      const bytes = `${JSON.stringify(doc, null, 2)}\n`;
      // (the default compliance/ dir may not exist yet on a first run; the writer creates it)
      writeEmittedArtefact(ctx.toolState, cwd, target, bytes);
      // same signing contract as the evidence bundle: detached signature over
      // the exact bytes the artefact holds on disk.
      if (signingKey)
        writeEmittedArtefact(ctx.toolState, cwd, sigPath, `${signBytes(bytes, signingKey)}\n`);

      log.info(
        `» terraform_emit_vex: ${doc.vulnerabilities.length} vulnerability statement(s) → ${target}` +
          (signingKey ? ` (signed ed25519, key ${signingKey.fingerprint.slice(0, 16)}…)` : ""),
      );
      return toolOk({
        output_path: target,
        vulnerabilities: doc.vulnerabilities.length,
        spec_version: CYCLONEDX_SPEC_VERSION,
        signed: signingKey !== null,
        ...(signingKey
          ? {
              signature_path: sigPath,
              key_fingerprint_sha256: signingKey.fingerprint,
            }
          : {}),
        note: `${basename(target)} is CycloneDX ${CYCLONEDX_SPEC_VERSION} (ECMA-424 2nd ed.), written inside the ${CYCLONEDX_COMPATIBLE_SPEC_VERSION} structural subset so older consumers still parse it — attach it to the compliance trail or feed it to an SBOM-aware scanner.`,
      });
    }),
  });
}
