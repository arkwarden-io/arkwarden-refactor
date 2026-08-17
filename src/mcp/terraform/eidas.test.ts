import { describe, expect, it } from "vitest";
import { eidasSealFor } from "#app/mcp/terraform/eidas";

/**
 * Pins the brand binding: the unsigned-case text in the SIGNED BYTES must name
 * this product's actual signing-key env var, so an operator reading the seal
 * block knows the exact setting to fix. The declaration mechanism itself (tier
 * vocabulary, never-overclaim derivation) is covered by
 * `@infraweaver-io/attest`'s own suite.
 */
describe("eidas binding", () => {
  it("names INFRAWEAVER_SIGNING_KEY in the unsigned declaration", () => {
    const seal = eidasSealFor(null);
    expect(seal.level).toBe("none");
    expect(seal.does_not_assert).toContain("INFRAWEAVER_SIGNING_KEY unset");
  });

  it("still declares a signed bundle as a SIMPLE seal, never higher", () => {
    const seal = eidasSealFor({
      algorithm: "Ed25519",
      public_key: "-----BEGIN PUBLIC KEY-----\nMCow…\n-----END PUBLIC KEY-----\n",
      fingerprint_sha256: "ab".repeat(32),
      detached_signature: "infraweaver-evidence.json.sig",
    });
    expect(seal.level).toBe("simple");
    expect(seal.eu_presumption).toBe(false);
  });
});
