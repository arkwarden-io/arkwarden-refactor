import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  loadSigningKey,
  publicKeyFingerprint,
  SIGNATURE_ALGORITHM,
  SIGNING_KEY_ENV,
  signatureMetadata,
  signBytes,
  verifyBytes,
} from "#app/mcp/terraform/signing";
import { isSensitiveEnvName } from "#app/utils/secrets";

/** a fresh Ed25519 keypair in the exact shape the operator supplies: the
 * PKCS#8 private PEM base64-encoded, plus the SPKI public PEM for verification. */
function freshKey(): { b64: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    b64: Buffer.from(pem, "utf8").toString("base64"),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

describe("loadSigningKey", () => {
  it("returns null when the env value is unset or blank (honest-unsigned path)", () => {
    expect(loadSigningKey(undefined)).toBeNull();
    expect(loadSigningKey("")).toBeNull();
    expect(loadSigningKey("   ")).toBeNull();
  });

  it("loads a base64-encoded PKCS#8 Ed25519 PEM and derives the public half", () => {
    const { b64, publicPem } = freshKey();
    const key = loadSigningKey(b64);
    expect(key).not.toBeNull();
    expect(key!.publicKeyPem).toBe(publicPem);
    // fingerprint is sha256 of the SPKI DER, hex — recomputable from the PEM alone.
    expect(key!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(publicKeyFingerprint(publicPem)).toBe(key!.fingerprint);
  });

  it("throws on a set-but-malformed key rather than silently emitting unsigned", () => {
    expect(() => loadSigningKey("not-a-pem-at-all")).toThrow(SIGNING_KEY_ENV);
    // a valid base64 of something that isn't a PEM
    expect(() =>
      loadSigningKey(Buffer.from("hello").toString("base64")),
    ).toThrow(SIGNING_KEY_ENV);
  });

  it("rejects a non-Ed25519 key", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => loadSigningKey(Buffer.from(pem).toString("base64"))).toThrow(
      /Ed25519/,
    );
  });
});

describe("signBytes / verifyBytes", () => {
  it("round-trips a detached signature over the exact bytes", () => {
    const { b64, publicPem } = freshKey();
    const key = loadSigningKey(b64)!;
    const bytes = `{"schema":"infraweaver-evidence/v0.2"}\n`;
    const sig = signBytes(bytes, key);
    expect(verifyBytes(bytes, sig, publicPem)).toBe(true);
    // whitespace around the base64 (a file with a trailing newline) still verifies.
    expect(verifyBytes(bytes, `${sig}\n`, publicPem)).toBe(true);
  });

  it("fails verification on tampered bytes or the wrong key", () => {
    const a = freshKey();
    const b = freshKey();
    const key = loadSigningKey(a.b64)!;
    const bytes = "artefact bytes";
    const sig = signBytes(bytes, key);
    expect(verifyBytes("artefact bytes (tampered)", sig, a.publicPem)).toBe(
      false,
    );
    expect(verifyBytes(bytes, sig, b.publicPem)).toBe(false);
  });

  it("returns false (never throws) on garbage signature or key material", () => {
    const { b64, publicPem } = freshKey();
    const key = loadSigningKey(b64)!;
    const sig = signBytes("x", key);
    expect(verifyBytes("x", "%%% not base64 %%%", publicPem)).toBe(false);
    expect(
      verifyBytes(
        "x",
        sig,
        "-----BEGIN PUBLIC KEY-----\ngarbage\n-----END PUBLIC KEY-----",
      ),
    ).toBe(false);
  });
});

describe("signatureMetadata", () => {
  it("embeds the public half + fingerprint, never the signature itself", () => {
    const { b64, publicPem } = freshKey();
    const key = loadSigningKey(b64)!;
    const meta = signatureMetadata(key, "infraweaver-evidence.json.sig");
    expect(meta).toEqual({
      algorithm: SIGNATURE_ALGORITHM,
      public_key: publicPem,
      fingerprint_sha256: key.fingerprint,
      detached_signature: "infraweaver-evidence.json.sig",
    });
  });
});

describe("secret hygiene", () => {
  it("the signing key env name is caught by the sensitive-name redaction", () => {
    // _KEY suffix ⇒ redacted from logs and stripped from every subprocess env
    // by the default-deny filter in utils/secrets.ts.
    expect(isSensitiveEnvName(SIGNING_KEY_ENV)).toBe(true);
  });
});
