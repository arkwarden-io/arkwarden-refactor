/**
 * The end-of-run step that turns the compliance artefacts the emit tools wrote into the
 * Cloud's signed evidence bundle and uploads it (see `signedEvidence.ts` for the format and
 * `cloud/evidenceUpload.ts` for the upload).
 *
 * Signing is OPT-IN (`ARKWARDEN_KEYLESS_SIGNING=true`): it writes the workflow's identity
 * into the public Rekor log and needs `id-token: write`. Like the Cloud report, the step is
 * best-effort in every part — it never fails the run.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keylessOidcAvailable } from "@arkwarden/attest/keylessOidc";
import { errorMessage } from "@arkwarden/core/errors";
import { PUSH_CONFIRMATIONS_FILE } from "#app/brand";
import { PUSH_CONFIRMATIONS_SCHEMA } from "#app/mcp/pushConfirmation";
import { KEYLESS_SIGNING_ENV, keylessSigningEnabled } from "#app/mcp/terraform/keyless";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { type EvidenceUploadOutcome, uploadSignedEvidence } from "#app/utils/cloud/evidenceUpload";
import {
  assertMessageSignatureBundle,
  BUNDLE_FILE,
  selectEvidenceFiles,
  signSums,
  writeEvidenceDir,
} from "#app/utils/evidence/signedEvidence";
import { runnerEnv } from "#app/utils/processEnv";

/**
 * This process's evidence run id. The Action has no engine run id of its own, so one is made
 * once per process and kept: a second publish in the same run names the same run, and the
 * Cloud's Idempotency-Key (`<run_id>:evidence:<run>:<attempt>`) then answers it as a replay of
 * the first, or refuses other evidence under that key, instead of keeping two bundles.
 */
const RUN_ID = randomUUID();

export async function publishSignedEvidence(input: {
  toolState: ToolState;
  /** the run token of this job: an organisation token is refused by the Cloud */
  apiToken: string | undefined;
  /** replaces the signing and the upload, for tests */
  sign?: typeof signSums;
  retryDelaysMs?: readonly number[];
  deadlineMs?: number;
}): Promise<EvidenceUploadOutcome | undefined> {
  const emitted = scanSessionOf(input.toolState).emittedArtefacts;
  const confirmations = input.toolState.pushConfirmations ?? [];
  if ((!emitted || Object.keys(emitted).length === 0) && confirmations.length === 0) {
    return undefined;
  }
  if (!isBackendConfigured() || !input.apiToken) {
    log.debug("signed evidence skipped: no Cloud backend or no run token");
    return undefined;
  }
  if (!keylessSigningEnabled()) {
    log.info(
      `» the evidence this run emitted is not signed or uploaded: set ${KEYLESS_SIGNING_ENV}=true (and give the job id-token: write) to send it to the Cloud as signed evidence`,
    );
    return undefined;
  }
  if (!keylessOidcAvailable()) {
    log.warning(
      "signed evidence not uploaded: signing needs this job's GitHub OIDC identity (permissions: id-token: write), which this job does not hold",
    );
    return undefined;
  }

  let dir: string | undefined;
  try {
    const { files, skipped } = selectEvidenceFiles(emitted);
    for (const note of skipped) log.warning(`signed evidence: left out ${note}`);
    // what each push was confirmed with is written by the engine, not by an emit tool, so it
    // is built here from the run's record rather than read from a file the agent could touch
    if (confirmations.length > 0) {
      files.push({
        name: PUSH_CONFIRMATIONS_FILE,
        role: "document",
        content: Buffer.from(
          `${JSON.stringify({ schema: PUSH_CONFIRMATIONS_SCHEMA, confirmations }, null, 2)}\n`,
        ),
      });
    }
    if (files.length === 0) return undefined;

    dir = mkdtempSync(join(runnerEnv.RUNNER_TEMP || tmpdir(), "arkwarden-evidence-"));
    const bundle = writeEvidenceDir(dir, {
      files,
      repository: runnerEnv.GITHUB_REPOSITORY ?? "",
      commit: runnerEnv.GITHUB_SHA ?? "",
      workflowRunId: runnerEnv.GITHUB_RUN_ID ?? "",
      runId: RUN_ID,
    });
    const signature = await (input.sign ?? signSums)(bundle.sums);
    // whatever signed it, the Cloud takes a message signature over these exact bytes or nothing
    assertMessageSignatureBundle(signature, bundle.sums);
    writeFileSync(join(dir, BUNDLE_FILE), signature);
    log.info(
      `» signed ${bundle.manifest.files.length} evidence file(s) with this workflow's identity`,
    );

    return await uploadSignedEvidence({
      dir,
      token: input.apiToken,
      ...(input.retryDelaysMs ? { retryDelaysMs: input.retryDelaysMs } : {}),
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    });
  } catch (error) {
    // the message is redacted by the log sink; sigstore-js errors are the likeliest to carry a token
    log.warning(`signed evidence not uploaded: ${errorMessage(error)}`);
    return undefined;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
