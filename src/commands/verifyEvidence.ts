/**
 * `arkwarden-refactor verify-evidence <bundle> <sig> <pubkey> (--fingerprint <sha256> |
 * --allow-unpinned)` — offline verification of a signed compliance artefact (the evidence
 * bundle or the CycloneDX VEX).
 *
 * Checks the detached Ed25519 signature over the bundle's EXACT bytes against
 * the SPKI public-key PEM. No network, no private key, no GitHub context — an
 * auditor can run it anywhere. Exit 0 = signature OK; exit 1 = verification
 * failed / unreadable input; exit 2 = refused because neither `--fingerprint` nor
 * `--allow-unpinned` was given.
 */
import { runVerifyEvidenceCli as runSharedVerifyEvidenceCli } from "@arkwarden/attest/verifyEvidence";
import { EVIDENCE_FILE, PRODUCT_NAME } from "#app/brand";

interface VerifyEvidenceCliParams {
  args: string[];
  prog: string;
  showHelp?: boolean;
}

export async function runVerifyEvidenceCli(params: VerifyEvidenceCliParams): Promise<void> {
  return runSharedVerifyEvidenceCli({
    args: params.args,
    prog: params.prog,
    command: "verify-evidence",
    productName: PRODUCT_NAME,
    exampleArtifact: `compliance/${EVIDENCE_FILE}`,
    showHelp: params.showHelp,
  });
}
