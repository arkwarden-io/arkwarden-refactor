import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  evaluateSpec,
  type PolicyRuleSpec,
  selfTestSpec,
  validateSpec,
} from "#app/mcp/terraform/policyAuthor";

/**
 * §5.2 cross-repo contract — the ENGINE side.
 *
 * `contracts/policy-rule-selftest.json` pins the rule-spec semantics that this
 * module and the Cloud's `policy-rule-spec.ts` must agree on. The Cloud refuses
 * a vacuous rule when a compliance officer saves it; this module refuses one
 * when the agent tries to emit it. If the two ever disagree, an org can store a
 * rule the engine would never have emitted — a policy that reads as enforced and
 * denies nothing, which is the single failure mode §5.2 exists to prevent.
 *
 * Both repos carry their own copy of the fixture and both read their own, so a
 * one-sided change fails a test rather than drifting silently. See
 * `contracts/README.md`.
 */

type ContractCase = {
  name: string;
  spec: PolicyRuleSpec;
  valid: boolean;
  selfTest?: { passed: boolean; deniesSomething: boolean };
  evaluate?: { values: Record<string, unknown>; violates: boolean }[];
};

const contract = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../contracts/policy-rule-selftest.json", import.meta.url)),
    "utf-8",
  ),
) as { version: number; cases: ContractCase[] };

describe("§5.2 policy-rule contract — engine side", () => {
  it("reads a contract with cases (a silently-empty fixture would pass everything)", () => {
    expect(contract.version).toBe(1);
    expect(contract.cases.length).toBeGreaterThan(5);
  });

  for (const c of contract.cases) {
    describe(c.name, () => {
      const errors = validateSpec(c.spec);

      it(c.valid ? "is a valid spec" : "is REFUSED as invalid", () => {
        expect(errors.length === 0).toBe(c.valid);
      });

      if (c.selfTest) {
        it(`self-tests: passed=${c.selfTest.passed}, denies_something=${c.selfTest.deniesSomething}`, () => {
          const report = selfTestSpec(c.spec);
          expect(report.passed).toBe(c.selfTest?.passed);
          expect(report.denies_something).toBe(c.selfTest?.deniesSomething);
        });
      }

      for (const [i, ev] of (c.evaluate ?? []).entries()) {
        it(`evaluate #${i} → violates=${ev.violates}`, () => {
          expect(evaluateSpec(c.spec, ev.values).violates).toBe(ev.violates);
        });
      }
    });
  }
});
