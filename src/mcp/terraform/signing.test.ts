import { generateKeyPairSync } from "node:crypto";
import { isSensitiveEnvName } from "@infraweaver-io/core/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSigningKey, SIGNING_KEY_ENV } from "#app/mcp/terraform/signing";

/**
 * Pins the env-var name this product reads, that `loadSigningKey()` still
 * defaults to reading it, and — load-bearing — that the name is one the secret
 * filter actually redacts. The signing mechanism itself (load / sign / verify /
 * fingerprint / metadata) is covered by `@infraweaver-io/attest`'s own suite.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

/** a fresh Ed25519 key in the shape the operator supplies: base64 PKCS#8 PEM. */
function freshKeyB64(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }).toString()).toString(
    "base64",
  );
}

describe("signing key binding", () => {
  it("binds to the branded env var name", () => {
    expect(SIGNING_KEY_ENV).toBe("INFRAWEAVER_SIGNING_KEY");
  });

  it("defaults to reading the key out of that env var", () => {
    vi.stubEnv(SIGNING_KEY_ENV, freshKeyB64());
    expect(loadSigningKey()).not.toBeNull();
  });

  it("returns null when unset — the honest-unsigned path", () => {
    vi.stubEnv(SIGNING_KEY_ENV, undefined);
    expect(loadSigningKey()).toBeNull();
  });

  it("names the env var in the failure so the operator knows what to fix", () => {
    vi.stubEnv(SIGNING_KEY_ENV, "not-a-pem-at-all");
    expect(() => loadSigningKey()).toThrow(SIGNING_KEY_ENV);
  });

  it("the chosen env var name is caught by the sensitive-name redaction", () => {
    // The _KEY suffix is what makes the value redacted from logs and stripped
    // from every subprocess env by the default-deny filter. Renaming this var to
    // something without a recognised suffix would silently leak the private key.
    expect(isSensitiveEnvName(SIGNING_KEY_ENV)).toBe(true);
  });
});
