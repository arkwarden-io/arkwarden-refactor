import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  evaluateSpec,
  type PolicyRuleSpec,
  selfTestSpec,
  validateSpec,
} from "@infraweaver-io/policy-spec/spec";
import { describe, expect, it } from "vitest";
import { describeWithSibling } from "../../../test/siblings.ts";

/**
 * The policy-rule cross-repo contract — the ENGINE side.
 *
 * `contracts/policy-rule-selftest.json` pins the rule-spec semantics. Both sides
 * used to carry their own implementation of them and this fixture was what held
 * the two together; `@infraweaver-io/policy-spec` now declares them once, so what
 * this file tests changed with it. It is an ACCEPTANCE test on the installed
 * package: the version this engine resolves still answers every pinned case the
 * way the contract says.
 *
 * That is not redundant with the package's own suite, which tests source in its
 * workspace. This tests the built artifact this repo actually imports, at the
 * version the lockfile pins — which is what a bad upgrade would break.
 *
 * The stake is unchanged: the Cloud refuses a vacuous rule when a compliance
 * officer saves it; the engine refuses one when the agent tries to emit it. If
 * the two disagree, an org stores a rule the engine will never emit — a policy
 * that reads as enforced and denies nothing.
 *
 * DO NOT DELETE THE FIXTURE. The package's `spec.test.ts` reads it from this
 * checkout as one of its two sibling corpora, so removing it here silently
 * narrows that suite instead of failing anything. See `contracts/README.md`.
 */

type ContractCase = {
  name: string;
  spec: PolicyRuleSpec;
  valid: boolean;
  selfTest?: { passed: boolean; deniesSomething: boolean };
  evaluate?: { values: Record<string, unknown>; violates: boolean }[];
};

const CONTRACT_PATH = fileURLToPath(
  new URL("../../../contracts/policy-rule-selftest.json", import.meta.url),
);

// The Cloud UI's copy, when it is checked out as a sibling (local dev, and CI).
const SIBLING_CONTRACT = fileURLToPath(
  new URL("../../../../infraweaver-ui/contracts/policy-rule-selftest.json", import.meta.url),
);

const contract = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as {
  version: number;
  cases: ContractCase[];
};

describe("policy-rule contract — engine side", () => {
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

// The fixture is committed in BOTH repos, and each side's test reads its own copy. Two copies
// can diverge (the Cloud's once lacked a case this one pins), so when the Cloud UI is checked
// out as a sibling the copies must be byte-identical. CI checks the sibling out and sets
// CROSS_REPO_REQUIRED=1, so there a missing sibling fails instead of skipping.
describeWithSibling("policy-rule contract copies", SIBLING_CONTRACT, () => {
  it("this repo's fixture is byte-identical to the Cloud UI's copy", () => {
    const norm = (s: string) => s.replaceAll("\r\n", "\n").trimEnd();
    expect(
      norm(readFileSync(SIBLING_CONTRACT, "utf8")),
      "contracts/policy-rule-selftest.json differs between infraweaver-action and infraweaver-ui — " +
        "update both copies in the same change.",
    ).toBe(norm(readFileSync(CONTRACT_PATH, "utf8")));
  });
});
