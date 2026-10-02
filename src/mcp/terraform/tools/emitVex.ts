import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { errorMessage } from "@infraweaver-io/core/errors";
import { resolveWithinCwd } from "@infraweaver-io/sandbox/pathSafety";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import { runAssessmentPipeline } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { writeEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import {
  buildInTotoStatement,
  keylessBundlePath,
  keylessSigningPossible,
  keylessSignStatement,
} from "#app/mcp/terraform/keyless";
import { loadSigningKey, signatureMetadata, signBytes } from "#app/mcp/terraform/signing";
import type { Severity } from "#app/mcp/terraform/types";
import {
  buildVexDocument,
  CYCLONEDX_COMPATIBLE_SPEC_VERSION,
  CYCLONEDX_SPEC_VERSION,
  DEFAULT_VEX_PATH,
} from "#app/mcp/terraform/vex";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";

const TerraformEmitVexParams = type({
  "output_path?": type.string.describe(
    `where to write the CycloneDX VEX (default: ./${DEFAULT_VEX_PATH}). Commit it so the compliance/ path is the auditable trail.`,
  ),
  "severity_threshold?": type("'critical' | 'high' | 'medium' | 'low' | 'info'").describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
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
      "(`exploitable` for a code-verified violation, `in_triage` for a human-decision control) — " +
      "`not_affected` is NEVER emitted for an unfired control. UUIDs are name-based (deterministic for " +
      "the same commit + generation time); when INFRAWEAVER_SIGNING_KEY is set the document is signed " +
      "(detached Ed25519 `.sig` beside the file, public key + fingerprint embedded in the metadata " +
      "properties so it verifies offline). It NEVER modifies Terraform or opens a PR. Pairs with " +
      `\`terraform_emit_evidence\` (${PRODUCT_NAME}'s own schema) and \`terraform_emit_oscal\` (GRC import).`,
    parameters: TerraformEmitVexParams,
    execute: execute(async ({ output_path, severity_threshold }) => {
      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const { cwd, open } = await runAssessmentPipeline(ctx, threshold);

      // SECURITY: confine the agent-supplied path to the workspace (same guard
      // as terraform_emit_evidence / terraform_emit_sarif).
      const target = resolveWithinCwd(cwd, output_path ?? DEFAULT_VEX_PATH);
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
      // the default compliance/ dir may not exist yet on a first run.
      mkdirSync(dirname(target), { recursive: true });
      writeEmittedArtefact(ctx.toolState, target, bytes);
      // same signing contract as the evidence bundle: detached signature over
      // the exact bytes the artefact holds on disk.
      if (signingKey)
        writeEmittedArtefact(ctx.toolState, sigPath, `${signBytes(bytes, signingKey)}\n`);

      // Second tier: keyless Sigstore attestation of the VEX (opt-in, CI-only,
      // best-effort — same contract as terraform_emit_evidence). Binds the exact
      // VEX bytes to the workflow OIDC identity, logged to Rekor.
      let keylessBundleFile: string | undefined;
      if (keylessSigningPossible()) {
        try {
          const statement = buildInTotoStatement({
            subjectName: basename(target),
            artifactBytes: bytes,
            predicate: {
              spec_version: CYCLONEDX_SPEC_VERSION,
              vulnerabilities: doc.vulnerabilities.length,
              generated_at: doc.metadata.timestamp,
              subject: { repo: gh.repository, ref: gh.refName, commit: gh.sha },
            },
          });
          const sigstoreBundle = await keylessSignStatement(statement);
          keylessBundleFile = keylessBundlePath(target);
          writeEmittedArtefact(
            ctx.toolState,
            keylessBundleFile,
            `${JSON.stringify(sigstoreBundle, null, 2)}\n`,
          );
          log.info(`» terraform_emit_vex: keyless Sigstore attestation → ${keylessBundleFile}`);
        } catch (e) {
          log.warning(
            `» terraform_emit_vex: keyless signing failed (VEX still emitted): ${errorMessage(e)}`,
          );
        }
      }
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
        keyless_signed: keylessBundleFile !== undefined,
        ...(keylessBundleFile ? { keyless_bundle_path: keylessBundleFile } : {}),
        note: `${basename(target)} is CycloneDX ${CYCLONEDX_SPEC_VERSION} (ECMA-424 2nd ed.), written inside the ${CYCLONEDX_COMPATIBLE_SPEC_VERSION} structural subset so older consumers still parse it — attach it to the compliance trail or feed it to an SBOM-aware scanner.`,
      });
    }),
  });
}
