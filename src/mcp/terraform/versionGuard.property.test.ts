import { test } from "@fast-check/vitest";
import fc from "fast-check";
import { satisfies } from "verkit";
import { describe, expect } from "vitest";
import { classifyCurrency, terraformConstraintToRange } from "#app/mcp/terraform/currency";
import { majorsAdmitted, pinnedMajor, spansMajors } from "#app/mcp/terraform/versionGuard";

// The guard decides what an autonomous upgrade may change on its own, and the
// currency check decides what gets proposed. Both rest on translating Terraform
// constraints into semver ranges; these hold the translation to Terraform's own
// semantics for every version, not just the examples in the unit tests.

const part = fc.nat({ max: 30 });
const version = fc.tuple(part, part, part);
const text = ([a, b, c]: [number, number, number]) => `${a}.${b}.${c}`;

describe("terraformConstraintToRange (properties)", () => {
  test.prop([version, version])("`~> X.Y.Z` floats the patch only", ([x, y, z], v) => {
    const range = terraformConstraintToRange(`~> ${x}.${y}.${z}`);
    const [a, b, c] = v;
    expect(satisfies(text(v), range ?? "")).toBe(a === x && b === y && c >= z);
  });

  test.prop([part, part, version])("`~> X.Y` floats minor and patch", (x, y, v) => {
    const range = terraformConstraintToRange(`~> ${x}.${y}`);
    const [a, b] = v;
    expect(satisfies(text(v), range ?? "")).toBe(a === x && b >= y);
  });

  test.prop([version, version])("`= X.Y.Z` and a bare version admit exactly one", (pin, v) => {
    for (const constraint of [`= ${text(pin)}`, text(pin)]) {
      expect(satisfies(text(v), terraformConstraintToRange(constraint) ?? "")).toBe(
        text(v) === text(pin),
      );
    }
  });

  test.prop([version, version, version])(
    "comma-separated comparators AND together",
    (lo, hi, v) => {
      const range = terraformConstraintToRange(`>= ${text(lo)}, < ${text(hi)}`) ?? "";
      expect(satisfies(text(v), range)).toBe(
        satisfies(text(v), `>=${text(lo)}`) && satisfies(text(v), `<${text(hi)}`),
      );
    },
  );
});

describe("major classification (properties)", () => {
  test.prop([part, part])("`~> X.Y` is pinned to major X", (x, y) => {
    expect(pinnedMajor(`~> ${x}.${y}`)).toBe(x);
    expect(spansMajors(`~> ${x}.${y}`)).toBe(false);
  });

  test.prop([fc.nat({ max: 39 }), fc.integer({ min: 1, max: 40 })])(
    "`>= A.0, < B.0.0` admits exactly the majors A..B-1",
    (a, width) => {
      const b = Math.min(a + width, 41);
      const expected = Array.from({ length: b - a }, (_, i) => a + i);
      expect(majorsAdmitted(`>= ${a}.0, < ${b}.0.0`)).toEqual(expected);
      expect(spansMajors(`>= ${a}.0, < ${b}.0.0`)).toBe(expected.length > 1);
    },
  );
});

describe("classifyCurrency (properties)", () => {
  test.prop([fc.array(version, { minLength: 1, maxLength: 12 }), version])(
    "the verdict is consistent with the versions it was given",
    (published, pin) => {
      const available = published.map(text);
      const verdict = classifyCurrency({ constraint: `~> ${pin[0]}.${pin[1]}`, available });
      // latest is the newest published version
      for (const v of available) expect(satisfies(v, `<=${verdict.latest}`)).toBe(true);
      // what it calls satisfying really satisfies, and "outdated" means "not latest"
      if (verdict.newestSatisfying !== null) {
        const floor = `${pin[0]}.${pin[1]}.0`;
        expect(satisfies(verdict.newestSatisfying, `>=${floor} <${pin[0] + 1}.0.0`)).toBe(true);
      }
      expect(verdict.outdated).toBe(verdict.newestSatisfying !== verdict.latest);
      expect(verdict.majorsBehind).toBeGreaterThanOrEqual(0);
    },
  );

  test.prop([fc.array(version, { maxLength: 12 })])(
    "no constraint is never outdated",
    (published) => {
      expect(classifyCurrency({ constraint: null, available: published.map(text) }).outdated).toBe(
        false,
      );
    },
  );
});
