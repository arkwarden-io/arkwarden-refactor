import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadSigningKey,
  signatureMetadata,
  signBytes,
  verifyBytes,
} from "#app/mcp/terraform/signing";
import { buildSbomSignature, signSbomFile } from "../scripts/sign-sbom.ts";

/** A throwaway Ed25519 key as the base64-encoded PKCS#8 PEM `ARKWARDEN_SIGNING_KEY`
 *  is expected to carry — the same encoding the runtime signer loads. */
function freshKeyEnv(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return Buffer.from(pem, "utf8").toString("base64");
}

afterEach(() => {
  delete process.env.ARKWARDEN_SIGNING_KEY;
});

describe("buildSbomSignature", () => {
  it("produces a detached signature that verifies against the embedded public key", () => {
    const key = loadSigningKey(freshKeyEnv());
    if (!key) throw new Error("expected a key");
    const bytes = '{"bomFormat":"CycloneDX","specVersion":"1.6"}\n';

    const { signature, metadata } = buildSbomSignature(bytes, key);

    expect(metadata.algorithm).toBe("Ed25519");
    expect(metadata.detached_signature).toBe("arkwarden.cdx.json.sig");
    expect(metadata.fingerprint_sha256).toBe(key.fingerprint);
    expect(verifyBytes(bytes, signature, metadata.public_key)).toBe(true);
  });

  it("writes what the shared signing package writes", () => {
    const key = loadSigningKey(freshKeyEnv());
    if (!key) throw new Error("expected a key");
    expect(buildSbomSignature("bytes", key)).toEqual({
      signature: signBytes("bytes", key),
      metadata: signatureMetadata(key, "arkwarden.cdx.json.sig"),
    });
  });

  it("fails verification when the signed bytes are tampered with", () => {
    const key = loadSigningKey(freshKeyEnv());
    if (!key) throw new Error("expected a key");
    const { signature, metadata } = buildSbomSignature("original", key);
    expect(verifyBytes("tampered", signature, metadata.public_key)).toBe(false);
  });
});

describe("signSbomFile", () => {
  it("signs the SBOM with the key in the environment, verifiably", () => {
    const b64 = freshKeyEnv();
    const dir = mkdtempSync(join(tmpdir(), "sign-sbom-"));
    try {
      writeFileSync(join(dir, "arkwarden.cdx.json"), '{"bomFormat":"CycloneDX"}\n');
      process.env.ARKWARDEN_SIGNING_KEY = b64;
      expect(signSbomFile(dir, false)).toBe(loadSigningKey(b64)?.fingerprint);
      const meta = JSON.parse(readFileSync(join(dir, "arkwarden.cdx.json.sig.json"), "utf8"));
      expect(
        verifyBytes(
          readFileSync(join(dir, "arkwarden.cdx.json")),
          readFileSync(join(dir, "arkwarden.cdx.json.sig"), "utf8"),
          meta.public_key,
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a key that is set but unusable", () => {
    process.env.ARKWARDEN_SIGNING_KEY = Buffer.from("not a key").toString("base64");
    expect(() => signSbomFile("/nonexistent", true)).toThrow(/is not a base64-encoded PKCS#8/);
  });

  it("fails closed when no key is configured", () => {
    // key check runs before any file IO, so no SBOM file is needed here.
    expect(() => signSbomFile("/nonexistent", false)).toThrow(/ARKWARDEN_SIGNING_KEY is not set/);
  });

  it("skips (returns null, writes nothing) with --allow-unsigned when no key is set", () => {
    expect(signSbomFile("/nonexistent", true)).toBeNull();
  });
});
