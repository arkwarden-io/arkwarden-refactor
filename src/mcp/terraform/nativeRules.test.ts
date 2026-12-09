import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_NAME } from "#app/brand";
import { mapConcernToControls } from "#app/mcp/crosswalk";
import {
  BAND_SEVERITY,
  bandVerdictReason,
  NATIVE_RULES,
  NATIVE_SOURCE,
  nativeRuleOf,
} from "#app/mcp/terraform/nativeRules";
import { SEVERITY_RANK } from "#app/mcp/terraform/types";

describe("the native rule registry", () => {
  it("uses the emitted-artifact wordmark as its source, so our SARIF round-trips", () => {
    // `mapSarifDriver` keys on this: a report we emit must come back as native
    // (and therefore ✗→✓ verifiable), not collapse to `reviewer`.
    expect(NATIVE_SOURCE).toBe(TOOL_NAME);
  });

  it("has unique ids", () => {
    const ids = NATIVE_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("looks up by both the bare and the namespaced form", () => {
    expect(nativeRuleOf("secret-persisted-to-state")?.id).toBe("secret-persisted-to-state");
    expect(nativeRuleOf("arkwarden:secret-persisted-to-state")?.id).toBe(
      "secret-persisted-to-state",
    );
    expect(nativeRuleOf("trivy:AVD-AWS-0088")).toBeNull();
  });

  it("states BOTH what each rule asserts and what it refuses to assert", () => {
    // The pair is the honesty contract the report and the evidence bundle quote
    // verbatim — a rule that only says what it found invites the reader to infer
    // the rest.
    for (const rule of NATIVE_RULES) {
      expect(rule.asserts.length, rule.id).toBeGreaterThan(40);
      expect(rule.doesNotAssert.length, rule.id).toBeGreaterThan(40);
    }
  });

  it("never lets a non-verified band present as a high/critical violation", () => {
    for (const [band, severity] of Object.entries(BAND_SEVERITY)) {
      if (band === "verified") continue;
      expect(SEVERITY_RANK[severity], band).toBeLessThanOrEqual(SEVERITY_RANK.medium);
    }
  });

  it("gives every non-verified band a verdict reason, and `verified` none", () => {
    for (const rule of NATIVE_RULES) {
      const reason = bandVerdictReason(rule);
      if (rule.band === "verified") expect(reason, rule.id).toBeNull();
      else expect(reason, rule.id).toContain(rule.doesNotAssert);
    }
  });

  it("every rule that makes a compliance claim maps to at least one crosswalk theme", () => {
    // A finding with no control citation is a severity with no meaning to an
    // assessor — the whole point of the crosswalk.
    //
    // `style` rules are the deliberate exception, and the assertion INVERTS for
    // them rather than being dropped. A style finding is about the FORM of the
    // code — a legacy interpolation wrapper, a variable with no description —
    // and no control framework has anything to say about it. Forcing a citation
    // would put NCSC Principle 5 on a missing `description`, which is exactly
    // the forced mapping `mapConcernToControls` says an empty result is better
    // than. Asserting they map to NOTHING is what keeps the exemption honest: a
    // style rule whose wording drifts into matching `encryption-at-rest` fails
    // here and forces a decision, rather than quietly inheriting a theme it did
    // not earn.
    for (const rule of NATIVE_RULES) {
      const { themes } = mapConcernToControls({
        rule_id: `${NATIVE_SOURCE}:${rule.id}`,
        evidence: rule.asserts,
      });
      if (rule.category === "style") expect(themes, rule.id).toEqual([]);
      else expect(themes.length, rule.id).toBeGreaterThan(0);
    }
  });

  it("keeps every style rule in the advisory band", () => {
    // The exemption above is only defensible because a style rule never presents
    // as a violation: `advisory` renders as `not-code-verifiable` and floors at
    // `low`. A `verified` style rule would be a compliance `fail` citing no
    // control at all — the one combination the crosswalk exists to prevent.
    for (const rule of NATIVE_RULES) {
      if (rule.category === "style") expect(rule.band, rule.id).toBe("advisory");
    }
  });
});

/**
 * The pack's prose, held to the pack.
 *
 * `docs/native-rules.md` is hand-written — deliberately, since most of its value
 * is the reasoning behind each rule and nothing can render that. What it must
 * not do is silently fall behind the registry: two rules were added and the doc
 * went on saying "Sixteen findings" and listing three version-requirement rules
 * where there were four, so a reader was being told the pack is smaller than it
 * is. These two assertions are the cheapest thing that would have caught that,
 * and neither constrains how the prose is written.
 */
describe("docs/native-rules.md", () => {
  const doc = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "docs", "native-rules.md"),
    "utf8",
  );

  it("names every rule in the registry", () => {
    const undocumented = NATIVE_RULES.map((r) => r.id).filter((id) => !doc.includes(`\`${id}\``));
    expect(
      undocumented,
      `add a section to docs/native-rules.md for: ${undocumented.join(", ")}`,
    ).toEqual([]);
  });

  it("states the pack's real size", () => {
    // Spelled out, as the doc spells them. These are the two headline numbers a
    // reader takes on trust and cannot check without opening the source.
    const WORDS = [
      "zero",
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
      "ten",
      "eleven",
      "twelve",
      "thirteen",
      "fourteen",
      "fifteen",
      "sixteen",
      "seventeen",
      "eighteen",
      "nineteen",
      "twenty",
      "twenty-one",
      "twenty-two",
      "twenty-three",
      "twenty-four",
      "twenty-five",
      "twenty-six",
      "twenty-seven",
      "twenty-eight",
      "twenty-nine",
      "thirty",
      "thirty-one",
      "thirty-two",
    ];
    const capitalise = (w: string | undefined): string =>
      w === undefined ? "" : w[0]?.toUpperCase() + w.slice(1);
    const total = WORDS[NATIVE_RULES.length];
    const mapped = WORDS[NATIVE_RULES.filter((r) => r.category !== "style").length];
    expect(total, "the registry outgrew this test's number words").toBeDefined();
    expect(mapped).toBeDefined();

    expect(doc).toContain(`${capitalise(total)} findings are the exception`);
    expect(doc).toContain(`${capitalise(mapped)} of the ${total} map through the crosswalk`);
  });

  it("words the cloud-name rules for every cloud they cover, not Azure alone", () => {
    for (const id of ["name-invalid", "name-off-convention"]) {
      expect(nativeRuleOf(id)?.asserts, id).toMatch(/Azure, Google Cloud or AWS/);
    }
  });
});
