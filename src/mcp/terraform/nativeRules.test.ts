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
    expect(nativeRuleOf("secret-persisted-to-state")?.id).toBe(
      "secret-persisted-to-state",
    );
    expect(nativeRuleOf("infraweaver:secret-persisted-to-state")?.id).toBe(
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
      expect(SEVERITY_RANK[severity], band).toBeLessThanOrEqual(
        SEVERITY_RANK.medium,
      );
    }
  });

  it("gives every non-verified band a verdict reason, and `verified` none", () => {
    for (const rule of NATIVE_RULES) {
      const reason = bandVerdictReason(rule);
      if (rule.band === "verified") expect(reason, rule.id).toBeNull();
      else expect(reason, rule.id).toContain(rule.doesNotAssert);
    }
  });

  it("every rule maps to at least one crosswalk theme", () => {
    // A finding with no control citation is a severity with no meaning to an
    // assessor — the whole point of the crosswalk.
    for (const rule of NATIVE_RULES) {
      const { themes } = mapConcernToControls({
        rule_id: `${NATIVE_SOURCE}:${rule.id}`,
        evidence: rule.asserts,
      });
      expect(themes.length, rule.id).toBeGreaterThan(0);
    }
  });
});
