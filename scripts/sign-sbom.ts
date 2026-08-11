/**
 * Ed25519-signs the release SBOM (`infraweaver.cdx.json`) so a consumer can prove the
 * dependency inventory they hold is the one Infraweaver published — the signing companion
 * to `generate-sbom.ts`. `npm publish --provenance` + `attest-build-provenance` already
 * bind the SBOM to *this build*; this adds an offline, key-based signature verifiable
 * with nothing but the public key, mirroring Cloud's `EVIDENCE_SIGNING_KEY` story and
 * reusing the exact same primitive as the action's runtime evidence signing
 * (`src/mcp/terraform/signing.ts`, verified by `infraweaver verify-evidence`).
 *
 * Produces two sibling files next to the SBOM:
 *   - `infraweaver.cdx.json.sig`      — the base64 detached Ed25519 signature over the
 *                                     exact SBOM bytes.
 *   - `infraweaver.cdx.json.sig.json` — the public key (SPKI PEM) + sha256 fingerprint +
 *                                     algorithm, so a verifier needs no side channel.
 *
 * Key: `INFRAWEAVER_SIGNING_KEY` (base64-encoded PKCS#8 Ed25519 PEM) — the same env var
 * the runtime signer reads. **Fail-closed**: an unset key aborts (a "sign" step that
 * silently produces nothing is a footgun), a set-but-malformed key throws loudly. Pass
 * `--allow-unsigned` to skip when no key is configured (local runs / pre-secret rollout).
 *
 * - run: `pnpm run sign:sbom` (after `pnpm run sbom`) → infraweaver.cdx.json.sig(.json)
 * - core signing is covered offline in `test/sign-sbom.test.ts`.
 */
import { writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadSigningKey,
  signBytes,
  SIGNING_KEY_ENV,
  type SignatureMetadata,
  signatureMetadata,
  type SigningKey,
} from "#app/mcp/terraform/signing";

const scriptDir = dirname(fileURLToPath(import.meta.url));

const SBOM_FILE = "infraweaver.cdx.json";
const SIG_FILE = `${SBOM_FILE}.sig`;
const SIG_META_FILE = `${SBOM_FILE}.sig.json`;

/** Detached signature + verifier-facing metadata for the exact SBOM bytes. */
export function buildSbomSignature(
  bytes: string | Buffer,
  key: SigningKey,
): { signature: string; metadata: SignatureMetadata } {
  return {
    signature: signBytes(bytes, key),
    metadata: signatureMetadata(key, SIG_FILE),
  };
}

/** Read the SBOM, sign it, and write the `.sig` + `.sig.json` siblings. Returns the
 *  key fingerprint (for the caller to log). Throws when no key is configured unless
 *  `allowUnsigned` is set, in which case it returns null and writes nothing. */
export function signSbomFile(
  dir: string,
  allowUnsigned: boolean,
): string | null {
  const key = loadSigningKey();
  if (!key) {
    if (allowUnsigned) return null;
    throw new Error(
      `${SIGNING_KEY_ENV} is not set — cannot sign ${SBOM_FILE}. Set it (base64-encoded ` +
        "PKCS#8 Ed25519 PEM) or pass --allow-unsigned to publish the SBOM unsigned.",
    );
  }
  const bytes = readFileSync(join(dir, SBOM_FILE));
  const { signature, metadata } = buildSbomSignature(bytes, key);
  writeFileSync(join(dir, SIG_FILE), `${signature}\n`);
  writeFileSync(
    join(dir, SIG_META_FILE),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );
  return key.fingerprint;
}

// pathToFileURL (not a `file://${argv[1]}` template) so the check also works on
// Windows, where argv[1] is a backslashed path with a drive letter.
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const allowUnsigned = process.argv.includes("--allow-unsigned");
  const dir = join(scriptDir, "..");
  const fingerprint = signSbomFile(dir, allowUnsigned);
  if (fingerprint === null) {
    process.stdout.write(
      `${SIGNING_KEY_ENV} unset — skipping SBOM signature (--allow-unsigned)\n`,
    );
  } else {
    process.stdout.write(
      `signed ${join(dir, SBOM_FILE)} → ${SIG_FILE} (key ${fingerprint})\n`,
    );
  }
}
