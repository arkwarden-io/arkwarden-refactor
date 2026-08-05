/**
 * Detached Ed25519 signing for the compliance artefacts (the evidence bundle in
 * [[evidence]] and the CycloneDX VEX in [[vex]]) — the "signed evidence" story.
 *
 * Design constraints, in order:
 *   - **Sign the exact bytes written to disk.** The builders are already
 *     deterministic (same inputs ⇒ same bytes), so no JSON canonicaliser is
 *     needed — the detached `.sig` covers the file verbatim.
 *   - **`node:crypto` only** (`sign`/`verify` with a `null` digest — Ed25519 is
 *     a pure signature scheme); no new dependency.
 *   - **Honest when unsigned.** The private key arrives via env only
 *     (`INFRAWEAVER_SIGNING_KEY`, a base64-encoded PKCS#8 PEM). Unset ⇒ the
 *     artefact records an explicit `"signature": null` — never a fake or
 *     self-referential signature. A key that is SET but malformed throws (a
 *     mis-configured signer must fail loudly, not silently emit unsigned).
 *   - The key name matches the `_KEY` suffix in `utils/secrets.ts`
 *     SENSITIVE_PATTERNS, so it is redacted from logs and stripped from every
 *     subprocess env by the default-deny filter.
 *
 * Verify side: `infraweaver verify-evidence <bundle> <sig> <pubkey>` (src/cli.ts →
 * commands/verifyEvidence.ts) re-checks a bundle offline with only the public key.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";

export const SIGNING_KEY_ENV = "INFRAWEAVER_SIGNING_KEY";
export const SIGNATURE_ALGORITHM = "Ed25519" as const;

export interface SigningKey {
  privateKey: KeyObject;
  /** the public half, SPKI PEM — embedded in artefact metadata so a consumer
   * can verify without any other channel. */
  publicKeyPem: string;
  /** sha256 of the SPKI DER, hex — the short handle a PR body / log names. */
  fingerprint: string;
}

/** metadata embedded in a signed artefact (never the signature itself — the
 * signature covers these bytes, so it must live in the detached `.sig`). */
export interface SignatureMetadata {
  algorithm: typeof SIGNATURE_ALGORITHM;
  public_key: string;
  fingerprint_sha256: string;
  /** sibling file carrying the base64 detached signature. */
  detached_signature: string;
}

/**
 * Load the signing key from the env (base64-encoded PKCS#8 PEM, Ed25519).
 * Returns null when unset/empty (the honest-unsigned path); throws when a key
 * is present but not a valid Ed25519 PKCS#8 PEM — a configured signer that
 * can't sign is an operator error, never a silent downgrade.
 */
export function loadSigningKey(
  raw: string | undefined = process.env[SIGNING_KEY_ENV],
): SigningKey | null {
  const b64 = raw?.trim();
  if (!b64) return null;
  const pem = Buffer.from(b64, "base64").toString("utf8");
  if (!pem.includes("-----BEGIN")) {
    throw new Error(
      `${SIGNING_KEY_ENV} is set but does not decode to a PEM — supply the PKCS#8 private key PEM, base64-encoded`,
    );
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch (e) {
    throw new Error(
      `${SIGNING_KEY_ENV} decodes to a PEM node:crypto cannot parse as a private key: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `${SIGNING_KEY_ENV} must be an Ed25519 key (got ${privateKey.asymmetricKeyType ?? "unknown"})`,
    );
  }
  // derive the public half via a PEM round-trip (the KeyObject overload isn't
  // in the current @types/node surface; the bytes are identical either way).
  const publicKey = createPublicKey(
    privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  );
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  return {
    privateKey,
    publicKeyPem,
    fingerprint: createHash("sha256").update(spkiDer).digest("hex"),
  };
}

/** detached Ed25519 signature over the exact bytes, base64. */
export function signBytes(bytes: string | Buffer, key: SigningKey): string {
  const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  // Ed25519 is a pure scheme: the digest argument MUST be null.
  return cryptoSign(null, data, key.privateKey).toString("base64");
}

/** verify a detached base64 signature against the exact bytes + an SPKI PEM
 * public key. Returns false (never throws) on a malformed signature/key, so a
 * verifier can report FAILED rather than crash on garbage input. */
export function verifyBytes(
  bytes: string | Buffer,
  signatureB64: string,
  publicKeyPem: string,
): boolean {
  try {
    const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
    const publicKey = createPublicKey(publicKeyPem);
    return cryptoVerify(
      null,
      data,
      publicKey,
      Buffer.from(signatureB64.trim(), "base64"),
    );
  } catch {
    return false;
  }
}

/** sha256 fingerprint (hex) of an SPKI PEM public key — the same handle
 * {@link loadSigningKey} derives, computable by a verifier from the PEM alone. */
export function publicKeyFingerprint(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({
    type: "spki",
    format: "der",
  });
  return createHash("sha256").update(der).digest("hex");
}

/** the metadata block an artefact embeds when this key signs it. `sigFile` is
 * the sibling `.sig` filename (relative — beside the artefact). */
export function signatureMetadata(
  key: SigningKey,
  sigFile: string,
): SignatureMetadata {
  return {
    algorithm: SIGNATURE_ALGORITHM,
    public_key: key.publicKeyPem,
    fingerprint_sha256: key.fingerprint,
    detached_signature: sigFile,
  };
}
