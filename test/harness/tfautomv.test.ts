/**
 * I2 — the tfautomv cross-check, executed.
 *
 * Our move set comes from reading HCL trees with no state and no credentials.
 * tfautomv's comes from matching the create/delete pairs of a real plan by their
 * attribute values. Different code, different authors, different licence,
 * different input. Where they agree, the agreement is worth something; where
 * they disagree, one of them is wrong and we would like to know which.
 *
 * Two failure directions, and they are not symmetric:
 *
 *   THEIRS ⊄ OURS  — tfautomv found a relocation we did not. This is the
 *                    dangerous one. `computeEquivalence` hard-fails on an
 *                    uncovered relocation, so a move we never derive is a move
 *                    nobody writes a `moved {}` block for, and the apply
 *                    destroys and recreates the resource.
 *   OURS ⊄ THEIRS  — we claimed a relocation tfautomv could not confirm. Wasteful
 *                    and worth reporting, but a spurious `moved {}` block is
 *                    inert: Terraform ignores one whose `from` does not exist.
 *
 * Reported at BLOCK level. Our proof never evaluates a `for_each`, so it speaks
 * about `resource` blocks; tfautomv reads a plan and speaks about instances. The
 * common denominator is the block, and the gap between the two is not a
 * disagreement — it is G15's territory, checked in its own place.
 *
 * OPT-IN via `INFRAWEAVER_PLAN_ORACLE=1`, and refuses to skip silently: with the
 * flag set and either binary missing, this throws rather than passing quietly.
 */

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadFixtures } from "./contract.ts";
import { terraformAvailable } from "./plan.ts";
import { runStatic } from "./runner.ts";
import { blockLevel, crossCheck, stripMovedBlocks, tfautomvAvailable } from "./tfautomv.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures");
const ENABLED = process.env.INFRAWEAVER_PLAN_ORACLE === "1";
const READY = ENABLED && terraformAvailable() && tfautomvAvailable();

if (ENABLED && !READY) {
  throw new Error(
    "INFRAWEAVER_PLAN_ORACLE=1 but `terraform` and/or `tfautomv` are not on PATH. Refusing to " +
      "skip silently — a cross-check that quietly runs against nothing is worse than one that is off.",
  );
}

// pure-move fixtures only. tfautomv's own documentation is explicit that mixing
// structural with configuration change "leads to bad matches", so a fixture that
// adopts a third-party module is out of scope by design rather than by omission.
const fixtures = loadFixtures(FIXTURES, { planOracle: true }).filter(
  (f) =>
    f.after !== null &&
    f.stateDir !== null &&
    (f.contract.oracles ?? []).includes("O1") &&
    // and not `proposed-unproven` (mc-02): the static check derives NO move for
    // a third-party adoption by design — the module's resources are not in the
    // tree — so there is no set of ours for tfautomv to agree with. O1 owns that
    // fixture; a cross-check against an empty set would only ever report "missed".
    f.contract.expect.refactor !== "proposed-unproven",
);

describe("stripMovedBlocks", () => {
  // Runs unconditionally: this is the step that makes the whole cross-check
  // mean anything, and it is pure string work. If it silently failed to strip,
  // the plan would be clean, tfautomv would find nothing, and the suite would go
  // green having compared two empty sets.
  it("removes the blocks and leaves the rest of the file intact", () => {
    const hcl = [
      'resource "aws_s3_bucket" "a" {}',
      "",
      "moved {",
      "  from = aws_s3_bucket.old",
      "  to   = aws_s3_bucket.a",
      "}",
      "",
      'resource "aws_s3_bucket" "b" {}',
    ].join("\n");
    const stripped = stripMovedBlocks(hcl);
    expect(stripped).not.toContain("moved");
    expect(stripped).toContain('resource "aws_s3_bucket" "a"');
    expect(stripped).toContain('resource "aws_s3_bucket" "b"');
  });

  it("is not fooled by a brace inside a comment", () => {
    const hcl = [
      "moved {",
      "  # was module.a{} before",
      "  from = a.b",
      "  to   = c.d",
      "}",
      "",
      "x = 1",
    ].join("\n");
    expect(stripMovedBlocks(hcl).trim()).toBe("x = 1");
  });

  it("leaves a file with no blocks byte-identical", () => {
    const hcl = 'resource "aws_s3_bucket" "a" {\n  bucket = "x"\n}\n';
    expect(stripMovedBlocks(hcl)).toBe(hcl);
  });
});

describe.skipIf(!READY)("I2 — tfautomv derives the same relocations we do", () => {
  it("has pure-move fixtures with state to cross-check", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  describe.each(fixtures.map((f) => [f.name, f] as const))("%s", (_name, fixture) => {
    it("agrees with our move set, block for block", { timeout: 900_000 }, () => {
      const after = fixture.after as NonNullable<typeof fixture.after>;
      const ours = runStatic(fixture.before, after).equivalence.expected_moves;
      const results = crossCheck(join(fixture.dir, "after"), fixture.stateDir as string);

      // `.` and `""` both name the tree's own top directory — `attributeAddresses`
      // says `.` (posix.dirname of a bare filename) and a hand-built ref says
      // `""`. Normalising here rather than at either source keeps the two
      // conventions from silently filtering every move out.
      const sameRoot = (a: string, b: string) => (a || ".") === (b || ".");
      for (const { root, theirs } of results) {
        const mine = blockLevel(ours.filter((m) => sameRoot(m.root ?? "", root)));
        const missed = theirs.filter((t) => !mine.includes(t));
        const extra = mine.filter((m) => !theirs.includes(m));

        expect(
          missed,
          `${root}: tfautomv found relocation(s) we did not derive. Each is a resource nobody ` +
            `would write a \`moved {}\` block for, and the apply would DESTROY and recreate it.`,
        ).toEqual([]);
        expect(
          extra,
          `${root}: we derived relocation(s) tfautomv could not confirm from the plan.`,
        ).toEqual([]);
      }
    });
  });
});

describe.skipIf(READY)("I2 — tfautomv cross-check", () => {
  it("is off — set INFRAWEAVER_PLAN_ORACLE=1 with terraform and tfautomv on PATH", () => {
    expect(ENABLED).toBe(false);
  });
});
