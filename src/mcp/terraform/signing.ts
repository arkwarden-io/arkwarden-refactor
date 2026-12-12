/**
 * Detached Ed25519 signing for the compliance artefacts (the evidence bundle in
 * [[evidence]] and the CycloneDX VEX in [[vex]]) — the "signed evidence" story.
 *
 * Design constraints:
 *   - **Sign the exact bytes written to disk.** The builders are deterministic
 *     (same inputs ⇒ same bytes), so the detached `.sig` covers the file verbatim.
 *   - **`node:crypto` only** — Ed25519 is a pure scheme, no new dependency.
 *   - **Honest when unsigned.** Key unset ⇒ the artefact records an explicit
 *     `"signature": null`. A key that is SET but malformed throws.
 *
 * `ARKWARDEN_SIGNING_KEY` matches the `_KEY` suffix in the shared
 * SENSITIVE_PATTERNS, so it is redacted from logs and stripped from every
 * subprocess env by the default-deny filter.
 *
 * Verify side: `arkwarden-refactor verify-evidence <bundle> <sig> <pubkey> --fingerprint <sha256>` (src/cli.ts →
 * commands/verifyEvidence.ts) re-checks a bundle offline with only the pinned public key.
 */
import { loadSigningKey as loadSharedSigningKey, type SigningKey } from "@arkwarden/attest/signing";
import { ENV_PREFIX } from "#app/brand";
import { readRawEnv } from "#app/utils/processEnv";

export type { SignatureMetadata, SigningKey } from "@arkwarden/attest/signing";
export { signatureMetadata, signBytes, verifyBytes } from "@arkwarden/attest/signing";

/** Env var carrying the base64-encoded PKCS#8 Ed25519 private key PEM. */
export const SIGNING_KEY_ENV = `${ENV_PREFIX}SIGNING_KEY`;

/**
 * Load the signing key from the env. Returns null when unset/empty (the
 * honest-unsigned path); throws when a key is present but not a valid Ed25519
 * PKCS#8 PEM — a configured signer that can't sign is an operator error, never a
 * silent downgrade.
 */
export function loadSigningKey(
  raw: string | undefined = readRawEnv(SIGNING_KEY_ENV),
): SigningKey | null {
  return loadSharedSigningKey(raw, { envName: SIGNING_KEY_ENV });
}
