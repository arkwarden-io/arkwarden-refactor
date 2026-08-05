import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { loadSigningKey, verifyBytes } from "#app/mcp/terraform/signing";
import { buildSbomSignature, signSbomFile } from "../scripts/sign-sbom.ts";

/** A throwaway Ed25519 key as the base64-encoded PKCS#8 PEM `INFRAWEAVER_SIGNING_KEY`
 *  is expected to carry — the same encoding the runtime signer loads. */
function freshKeyEnv(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return Buffer.from(pem, "utf8").toString("base64");
}

afterEach(() => {
  delete process.env.INFRAWEAVER_SIGNING_KEY;
});

describe("buildSbomSignature", () => {
  it("produces a detached signature that verifies against the embedded public key", () => {
    const key = loadSigningKey(freshKeyEnv());
    if (!key) throw new Error("expected a key");
    const bytes = '{"bomFormat":"CycloneDX","specVersion":"1.6"}\n';

    const { signature, metadata } = buildSbomSignature(bytes, key);

    expect(metadata.algorithm).toBe("Ed25519");
    expect(metadata.detached_signature).toBe("infraweaver.cdx.json.sig");
    expect(metadata.fingerprint_sha256).toBe(key.fingerprint);
    expect(verifyBytes(bytes, signature, metadata.public_key)).toBe(true);
  });

  it("fails verification when the signed bytes are tampered with", () => {
    const key = loadSigningKey(freshKeyEnv());
    if (!key) throw new Error("expected a key");
    const { signature, metadata } = buildSbomSignature("original", key);
    expect(verifyBytes("tampered", signature, metadata.public_key)).toBe(false);
  });
});

describe("signSbomFile", () => {
  it("fails closed when no key is configured", () => {
    // key check runs before any file IO, so no SBOM file is needed here.
    expect(() => signSbomFile("/nonexistent", false)).toThrow(
      /INFRAWEAVER_SIGNING_KEY is not set/,
    );
  });

  it("skips (returns null, writes nothing) with --allow-unsigned when no key is set", () => {
    expect(signSbomFile("/nonexistent", true)).toBeNull();
  });
});
