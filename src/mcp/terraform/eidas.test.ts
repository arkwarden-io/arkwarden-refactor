import { describe, expect, it } from "vitest";
import {
  type EidasSealLevel,
  eidasSealFor,
  grantsEuPresumption,
} from "#app/mcp/terraform/eidas";
import type { SignatureMetadata } from "#app/mcp/terraform/signing";

const signed: SignatureMetadata = {
  algorithm: "Ed25519",
  public_key:
    "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----\n",
  fingerprint_sha256: "a".repeat(64),
  detached_signature: "infraweaver-evidence.json.sig",
};

describe("eidasSealFor", () => {
  it("declares a signed bundle as a SIMPLE seal, never higher", () => {
    const seal = eidasSealFor(signed);
    expect(seal.level).toBe("simple");
    expect(seal.eu_presumption).toBe(false);
  });

  /**
   * `none` and `simple` are deliberately different values. An unsigned bundle
   * has no integrity protection at all; a simple seal really does prove the
   * bytes are unmodified. Collapsing them would understate a signed bundle and
   * — far worse — overstate an unsigned one.
   */
  it("declares an unsigned bundle as `none`, distinctly from `simple`", () => {
    const seal = eidasSealFor(null);
    expect(seal.level).toBe("none");
    expect(seal.eu_presumption).toBe(false);
    expect(seal.asserts).toContain("unsigned");
    expect(seal.does_not_assert).toContain("no cryptographic protection");
  });

  /**
   * THE CLAIM THIS BLOCK EXISTS TO BOUND. A reader in procurement sees
   * "ed25519" and can reasonably assume a legal seal. The declaration has to
   * name the two things it is NOT — advanced (Art. 36) and qualified (Art. 35)
   * — and say plainly that no Art. 35(2) presumption follows.
   */
  it("spells out that a simple seal is neither advanced nor qualified", () => {
    const { does_not_assert } = eidasSealFor(signed);
    expect(does_not_assert).toMatch(/ADVANCED/);
    expect(does_not_assert).toMatch(/QUALIFIED/);
    expect(does_not_assert).toMatch(/Art\. 36/);
    expect(does_not_assert).toMatch(/Art\. 35\(2\)/);
    expect(does_not_assert).toMatch(/presumption/i);
  });

  /** Art. 41 time stamps are a separate qualified service. `generated_at` is
   *  the signer's own claim about time and must not read as attested. */
  it("says the bundle's own timestamp is not independently attested", () => {
    expect(eidasSealFor(signed).does_not_assert).toMatch(/Art\. 41/);
    expect(eidasSealFor(signed).does_not_assert).toMatch(/generated_at/);
  });

  /**
   * The QTSP and timestamp fields are absent by construction today, and their
   * ABSENCE is the honest signal that no trust service is involved. A future
   * change that starts emitting them without real QTSP onboarding would be the
   * exact failure this whole block guards against.
   */
  it("carries no QTSP or timestamp — none exists yet", () => {
    for (const sig of [signed, null]) {
      const seal = eidasSealFor(sig);
      expect(seal.qtsp).toBeUndefined();
      expect(seal.timestamp).toBeUndefined();
    }
  });

  it("never claims a level the code cannot currently produce", () => {
    for (const sig of [signed, null]) {
      expect(["none", "simple"]).toContain(eidasSealFor(sig).level);
    }
  });

  it("always states both halves of the claim", () => {
    for (const sig of [signed, null]) {
      const seal = eidasSealFor(sig);
      expect(seal.asserts.length).toBeGreaterThan(20);
      expect(seal.does_not_assert.length).toBeGreaterThan(20);
    }
  });
});

describe("grantsEuPresumption", () => {
  /** Only a qualified seal gets the Art. 35(2) presumption. Asserted in one
   *  place so the QTSP work can't accidentally widen it. */
  it("is true for `qualified` alone", () => {
    const levels: EidasSealLevel[] = [
      "none",
      "simple",
      "advanced",
      "qualified",
    ];
    expect(levels.filter(grantsEuPresumption)).toEqual(["qualified"]);
  });

  it("agrees with every seal the builder currently emits", () => {
    for (const sig of [signed, null]) {
      const seal = eidasSealFor(sig);
      expect(seal.eu_presumption).toBe(grantsEuPresumption(seal.level));
    }
  });
});
