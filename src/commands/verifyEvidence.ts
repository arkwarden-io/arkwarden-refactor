/**
 * `infraweaver verify-evidence <bundle> <sig> <pubkey>` — offline verification of
 * a signed compliance artefact (the evidence bundle or the CycloneDX VEX).
 *
 * Checks the detached Ed25519 signature (`<bundle>.sig`, base64) over the
 * bundle's EXACT bytes against the SPKI public-key PEM. No network, no private
 * key, no GitHub context — an auditor can run it anywhere. Exit 0 = signature
 * OK; exit 1 = verification failed / unreadable input.
 */
import { readFileSync } from "node:fs";
import { EVIDENCE_FILE, PRODUCT_NAME } from "#app/brand";
import { publicKeyFingerprint, verifyBytes } from "#app/mcp/terraform/signing";

interface VerifyEvidenceCliParams {
  args: string[];
  prog: string;
  showHelp?: boolean;
}

function printUsage(params: {
  stream: typeof console.log;
  prog: string;
}): void {
  params.stream(
    `usage: ${params.prog} verify-evidence <bundle> <sig> <pubkey>\n`,
  );
  params.stream(
    `verify a ${PRODUCT_NAME} compliance artefact's detached Ed25519 signature:`,
  );
  params.stream(
    `  <bundle>   the signed file (e.g. compliance/${EVIDENCE_FILE})`,
  );
  params.stream(
    "  <sig>      the detached signature beside it (base64, e.g. …-evidence.json.sig)",
  );
  params.stream(
    "  <pubkey>   the signer's public key (SPKI PEM — also embedded in the bundle's",
  );
  params.stream("             `signature.public_key` metadata)");
  params.stream("");
  params.stream(
    "exits 0 when the signature verifies over the bundle's exact bytes, 1 otherwise.",
  );
}

function readFileOrExit(path: string, what: string): Buffer {
  try {
    return readFileSync(path);
  } catch (e) {
    console.error(
      `could not read the ${what} at ${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
}

export async function runVerifyEvidenceCli(
  params: VerifyEvidenceCliParams,
): Promise<void> {
  if (
    params.showHelp ||
    params.args.includes("--help") ||
    params.args.includes("-h")
  ) {
    printUsage({ stream: console.log, prog: params.prog });
    return;
  }
  const positional = params.args.filter((a) => !a.startsWith("-"));
  if (positional.length !== 3) {
    console.error(`expected exactly 3 arguments, got ${positional.length}\n`);
    printUsage({ stream: console.error, prog: params.prog });
    process.exit(1);
  }
  const [bundlePath, sigPath, pubkeyPath] = positional as [
    string,
    string,
    string,
  ];
  const bundle = readFileOrExit(bundlePath, "bundle");
  const sig = readFileOrExit(sigPath, "signature").toString("utf8");
  const pubkey = readFileOrExit(pubkeyPath, "public key").toString("utf8");

  if (verifyBytes(bundle, sig, pubkey)) {
    let fingerprint = "";
    try {
      fingerprint = ` (key sha256:${publicKeyFingerprint(pubkey)})`;
    } catch {
      /* verified above, so the key parsed — fingerprint is best-effort display */
    }
    console.log(
      `signature OK — ${bundlePath} verifies under the supplied Ed25519 key${fingerprint}`,
    );
    return;
  }
  console.error(
    `signature verification FAILED — ${bundlePath} does not verify under ${pubkeyPath} ` +
      "(the file was modified, the signature belongs to different bytes, or the key is wrong)",
  );
  process.exit(1);
}
