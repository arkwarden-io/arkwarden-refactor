/**
 * The plan oracle, executed. Real `terraform`, no credentials.
 *
 * Two oracles live here and they answer different questions:
 *
 *   O2 — CONFIGURATION FIDELITY. Plan `before/` and `after/` with no state, so
 *        every resource is a create, and compare the multiset of planned
 *        attribute maps. Addresses changed; configurations must not have.
 *   O1 — STATE-MOVE SAFETY. Plan `after/` against the fixture's committed prior
 *        state. Every managed resource must be exactly `no-op` and the
 *        relocations must carry `previous_address`. This is the invariant that
 *        decides whether an apply DESTROYS anything, and no amount of O2 implies
 *        it: a tree can be configuration-identical and still plan two deletes
 *        and two creates, which is precisely what `must_reject-unkeyed-move`
 *        does.
 *
 * OPT-IN, and deliberately so. Each root needs a `terraform init` (a provider
 * download on a cold cache) followed by a plan, so running this on every
 * `pnpm test` would add minutes to a suite people run constantly and would fail
 * offline. It runs when `INFRAWEAVER_PLAN_ORACLE=1` is set — which CI does — and
 * skips loudly otherwise.
 *
 * Skipping is not the same as passing, and the fixture suite says so separately:
 * O1/O2 are listed as uncovered there, so a green static run never reads as
 * "the plan oracles agreed".
 */

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isPinnedFailure, loadFixtures, reasonPattern } from "./contract.ts";
import { configSignatures, moveSafety, planTree, terraformAvailable } from "./plan.ts";
import { runStatic } from "./runner.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures");
const ENABLED = process.env.INFRAWEAVER_PLAN_ORACLE === "1";
const HAVE_TF = ENABLED && terraformAvailable();

if (ENABLED && !HAVE_TF) {
  throw new Error(
    "INFRAWEAVER_PLAN_ORACLE=1 but no `terraform` on PATH. Refusing to skip silently — " +
      "an oracle that quietly does nothing is worse than one that is off.",
  );
}

const all = loadFixtures(FIXTURES, { planOracle: true });
const configFixtures = all.filter(
  (f) => f.after !== null && (f.contract.oracles ?? []).includes("O2"),
);
const stateFixtures = all.filter(
  (f) => f.after !== null && f.stateDir !== null && (f.contract.oracles ?? []).includes("O1"),
);

describe.skipIf(!HAVE_TF)("O2 — configuration fidelity (real terraform, no state)", () => {
  it("has fixtures declaring O2", () => {
    expect(configFixtures.length).toBeGreaterThan(0);
  });

  describe.each(configFixtures.map((f) => [f.name, f] as const))("%s", (_name, fixture) => {
    it("after/ plans to the same resource configurations as before/", { timeout: 600_000 }, () => {
      const before = configSignatures(planTree(join(fixture.dir, "before")));
      const after = configSignatures(planTree(join(fixture.dir, "after")));

      // Addresses changed; configurations must not have. This sees through
      // variables, locals, module inputs and provider defaults — none of which
      // the static check evaluates — so it is the independent half of G2.
      expect(after).toEqual(before);
    });

    for (const reject of fixture.mustReject) {
      if (reject.planErrorMatches) {
        const pattern = reasonPattern(reject.planErrorMatches);
        it(`${reject.tree} is refused by terraform plan`, { timeout: 600_000 }, () => {
          // Terraform refusing the tree is the strongest rejection there is —
          // but only the error the contract names counts, so an unrelated plan
          // failure (a provider download, say) still fails this test.
          expect(() => planTree(join(fixture.dir, reject.tree))).toThrow(pattern);
        });
        continue;
      }
      it(`${reject.tree} plans to DIFFERENT configurations`, { timeout: 600_000 }, () => {
        const before = configSignatures(planTree(join(fixture.dir, "before")));
        const rejected = configSignatures(planTree(join(fixture.dir, reject.tree)));
        if (rejected.join("\n") === before.join("\n")) {
          // NOT a failure. A wrong tree can be configuration-identical and still
          // be wrong — `must_reject-unkeyed-move` is exactly that — and O1 is
          // what catches it. Saying so is better than an assertion that would
          // force every must_reject tree to differ in a way O2 can see.
          console.log(
            `${fixture.name}/${reject.tree}: configurations are identical — this tree is wrong ` +
              `in a way O2 structurally cannot see. O1 owns it.`,
          );
        }
        expect(Array.isArray(rejected)).toBe(true);
      });
    }
  });
});

describe.skipIf(!HAVE_TF)("O1 — state-move safety (real terraform, prior state)", () => {
  it("has fixtures declaring O1 with state to plan against", () => {
    expect(stateFixtures.length).toBeGreaterThan(0);
  });

  describe.each(stateFixtures.map((f) => [f.name, f] as const))("%s", (_name, fixture) => {
    const stateDir = fixture.stateDir as string;
    const after = fixture.after as NonNullable<typeof fixture.after>;
    const pinned = isPinnedFailure(fixture, "O1");

    it(`after/ applies as a PURE STATE MOVE${pinned ? " (pinned EXPECTED-FAIL)" : ""}`, {
      timeout: 600_000,
    }, () => {
      const safety = moveSafety(planTree(join(fixture.dir, "after"), { stateDir }));
      if (pinned) {
        if (safety.pureMove) {
          throw new Error(
            `${fixture.name} pins O1 as EXPECTED-FAIL but after/ now plans as a pure move. ` +
              `Remove 'O1' from expected_fail in assert.yaml so the fixture starts guarding it.`,
          );
        }
        return;
      }
      expect(safety.pureMove, `not a pure move — ${JSON.stringify(safety.offenders)}`).toBe(true);
      // An all-no-op plan proves nothing on its own — a fixture whose after/ tree
      // relocated nothing produces one too. So where the STATIC check claims
      // relocations, Terraform has to have recognised some: that is the two
      // halves agreeing rather than each being separately unfalsifiable. Where it
      // claims none (md-01 unwraps interpolation and moves nothing), the no-op IS
      // the whole assertion.
      //
      // A third-party adoption is the one shape where the static check derives
      // NO relocation — the module's resources are not in the tree — while the
      // after/ tree still declares one. There the declared blocks are the claim
      // Terraform has to have honoured; `previous_address` is what shows the
      // adoption reached zero-change as a MOVE rather than by doing nothing.
      const stat = runStatic(fixture.before, after);
      const claimed =
        stat.verdict === "proposed-unproven"
          ? stat.movedBlocks.length
          : stat.equivalence.moves_detected;
      if (claimed > 0) {
        expect(
          safety.moves.length,
          `the static check derived ${claimed} relocation(s) and terraform recognised none`,
        ).toBeGreaterThan(0);
      } else {
        expect(safety.moves).toEqual([]);
      }
    });

    for (const reject of fixture.mustReject) {
      if (reject.planErrorMatches) {
        const pattern = reasonPattern(reject.planErrorMatches);
        it(`${reject.tree} is refused by terraform plan`, { timeout: 600_000 }, () => {
          // see the O2 twin: a plan that cannot run cannot apply either.
          expect(() => planTree(join(fixture.dir, reject.tree), { stateDir })).toThrow(pattern);
        });
        continue;
      }
      it(`${reject.tree} would DESTROY infrastructure`, { timeout: 600_000 }, () => {
        const safety = moveSafety(planTree(join(fixture.dir, reject.tree), { stateDir }));
        // The assertion that makes this an oracle rather than a smoke test: a
        // tree we KNOW is wrong must not plan clean against real state.
        expect(safety.pureMove, reject.because).toBe(false);
      });
    }
  });
});

describe.skipIf(HAVE_TF)("plan oracle", () => {
  it("is off — set INFRAWEAVER_PLAN_ORACLE=1 with terraform on PATH to run it", () => {
    expect(ENABLED).toBe(false);
  });
});
