import { describe, expect, it } from "vitest";
import { NATIVE_RULE_SCANNERS } from "#app/mcp/terraform/nativeRuleScanners";
import { NATIVE_RULES } from "#app/mcp/terraform/nativeRules";
import { pushInto } from "#app/utils/collect";

/**
 * The declared set and the executed set are one set.
 *
 * These are the assertions that turn the registry from a convention into a
 * contract: before it existed, a rule could sit in `NATIVE_RULES` with nothing
 * running it (a rule that can never fire, reported as "conforming" forever), or
 * a scanner could emit an id no rule declared (a finding with no band, no
 * category and no compliance mapping). Neither was detectable.
 */
describe("native rule registry", () => {
  const declared = new Set(NATIVE_RULES.map((r) => r.id));
  const claimed = NATIVE_RULE_SCANNERS.flatMap((s) => s.rules);

  it("runs every declared rule", () => {
    const missing = [...declared].filter((id) => !claimed.includes(id));
    expect(missing, `declared in NATIVE_RULES but no scanner produces them: ${missing}`).toEqual(
      [],
    );
  });

  it("declares every rule it runs", () => {
    const undeclared = claimed.filter((id) => !declared.has(id));
    expect(undeclared, `produced by a scanner but absent from NATIVE_RULES: ${undeclared}`).toEqual(
      [],
    );
  });

  it("assigns each rule to exactly one scanner", () => {
    const owners = new Map<string, string[]>();
    for (const s of NATIVE_RULE_SCANNERS) {
      for (const id of s.rules) pushInto(owners, id, s.name);
    }
    const shared = [...owners.entries()].filter(([, names]) => names.length > 1);
    expect(shared, `claimed by more than one scanner: ${JSON.stringify(shared)}`).toEqual([]);
  });

  it("gives every scanner a distinct name and at least one rule", () => {
    const names = NATIVE_RULE_SCANNERS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    expect(NATIVE_RULE_SCANNERS.filter((s) => s.rules.length === 0)).toEqual([]);
  });
});
