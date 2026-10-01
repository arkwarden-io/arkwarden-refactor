/**
 * The fixture corpus, executed.
 *
 * Until this file existed, `test/fixtures/` was six carefully-authored contracts
 * that nothing read. The trees looked like coverage and asserted nothing — the
 * exact failure mode the corpus was built to prevent, one level up.
 *
 * Two things are proved here, and the second is the one that matters:
 *   1. a correct `after/` tree satisfies the fixture's declared verdict;
 *   2. every `must_reject-*` tree is REFUSED.
 *
 * A gate is only demonstrated by something it refuses. Without (2), an
 * equivalence check that returned `proven` unconditionally would pass every
 * other assertion in this corpus.
 */

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findExtractionCandidates } from "#app/mcp/moduleExtraction";
import { findConsolidationGroups } from "#app/mcp/terraform/consolidation";
import { NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import { findNormalizationCandidates } from "#app/mcp/terraform/normalization";
import { collectModuleProvenance } from "#app/mcp/terraform/refactor/provenance";
import {
  consolidationExpectations,
  declinedGroupExpectations,
  expectsNoNormalization,
  extractionExpectations,
  isPinnedFailure,
  loadFixtures,
  nativeRuleExpectations,
  nearGroupExpectations,
  provenanceExpectations,
  reasonPattern,
} from "./contract.ts";
import { describeProposals, isQuiescent, proposalsFor } from "./idempotence.ts";
import { describeDecline, runPartialInterface, runStatic } from "./runner.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures");
// the plan oracles (O1/O2) live in `plan.test.ts` and need a real terraform;
// from here they are always uncovered, and say so.
const fixtures = loadFixtures(FIXTURES, { planOracle: false });

describe("fixture corpus", () => {
  it("loads every contract", () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  it("reports which declared assertions this suite does not execute", () => {
    // NOT a failure — the contracts are deliberately ahead of the harness. It is
    // printed so "the fixtures pass" is never mistaken for "the fixtures are
    // fully checked". Delete a line from here only by implementing it.
    const gaps = fixtures
      .filter((f) => f.uncovered.length > 0)
      .map((f) => `  ${f.name}: ${f.uncovered.join(", ")}`);
    if (gaps.length > 0) {
      console.log(`fixture assertions not executed by the static suite:\n${gaps.join("\n")}`);
    }
    expect(Array.isArray(gaps)).toBe(true);
  });

  // O5 is only worth running if the detectors it runs FIRE. A detector that
  // returned nothing unconditionally would satisfy every "proposes nothing"
  // assertion in this file and prove the opposite of what they claim, so the
  // corpus pins one tree each detector is known to have something to say about.
  it("the detectors O5 runs are not inert", () => {
    const extraction = proposalsFor(join(FIXTURES, "ma-01-inline-to-local-module", "before"));
    expect(extraction.extraction.length).toBeGreaterThan(0);
    const normalization = proposalsFor(join(FIXTURES, "md-01-legacy-interpolation", "before"));
    expect(normalization.normalization.length).toBeGreaterThan(0);
    const consolidation = proposalsFor(join(FIXTURES, "dup-01-three-env-roots", "before"));
    expect(consolidation.consolidation.length).toBeGreaterThan(0);
  });
});

describe.each(fixtures.map((f) => [f.name, f] as const))("%s", (_name, fixture) => {
  const { contract } = fixture;
  const expected = contract.expect.refactor;

  it("has a before tree", () => {
    expect(fixture.before.length).toBeGreaterThan(0);
  });

  // `detect.module_provenance` — what the engine records about every external
  // module call, and the one detector whose output goes straight into the
  // SIGNED evidence bundle. mb-02 is the case: a `?ref=main` recorded as
  // `pinned: true` makes the bundle assert a supply-chain property that is
  // false, and a bundle that asserts something untrue is worse than one that
  // asserts less.
  const provenanceExpected = provenanceExpectations(fixture.name, contract);
  if (provenanceExpected) {
    it(`records provenance for ${provenanceExpected.length} external module call(s)`, () => {
      const actual = collectModuleProvenance(fixture.before);
      for (const want of provenanceExpected) {
        const got = actual.find((p) => p.source === want.source);
        expect(got, `no provenance recorded for ${want.source}`).toBeDefined();
        if (want.kind !== undefined) expect(got?.kind).toBe(want.kind);
        if (want.ref_kind !== undefined) expect(got?.ref_kind).toBe(want.ref_kind);
        if (want.pinned !== undefined) {
          expect(got?.pinned, `${want.source} — pin status`).toBe(want.pinned);
        }
      }
    });
  }

  // `detect.native_rules` — which M-D rule fires, and exactly where. This is
  // the assertion `md-01` carried for its whole life without ever running:
  // `legacy-interpolation` was written, shipped and documented against it, and
  // reported a different line from the one it declares (G17). A fixture whose
  // only live assertion is that its files parse is decoration.
  const nativeExpected = nativeRuleExpectations(fixture.name, contract);
  if (nativeExpected) {
    const label =
      nativeExpected.length === 0
        ? "produces no native finding at all"
        : `fires ${nativeExpected.length} native rule(s) exactly where declared`;
    it(label, () => {
      const concerns = scanNative(join(fixture.dir, "before")).concerns;

      if (nativeExpected.length === 0) {
        // The negative case, and the only one that can catch a rule firing on
        // clean code — which is how a whole pack stops being read.
        expect(concerns.map((c) => `${c.rule_id} @ ${c.location.file}:${c.location.line}`)).toEqual(
          [],
        );
        return;
      }

      for (const want of nativeExpected) {
        const got = concerns
          .filter((c) => c.rule_id === `${NATIVE_SOURCE}:${want.rule}`)
          .map((c) => ({ file: c.location.file, line: c.location.line ?? -1 }))
          .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

        if (want.matches) {
          const expected = [...want.matches].sort(
            (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
          );
          // EXACT set. An extra finding is a defect too: the output is a
          // violation count a standards report renders, so over-reporting
          // inflates it exactly as under-reporting hides it.
          expect(got, `${want.rule} fired in the wrong places`).toEqual(expected);
        }

        for (const not of want.must_not_match ?? []) {
          if (not.line === undefined) continue; // covered by the exact-set check
          expect(
            got.some((g) => g.file === not.file && g.line === not.line),
            `${want.rule} must not fire at ${not.file}:${not.line} — ${not.reason}`,
          ).toBe(false);
        }
      }
    });
  }

  // `detect.module_extraction_candidates` — which house module a root's raw
  // resources should be offered, and the `moved {}` mapping that comes with it.
  // The last `detect` key to start executing, and it found the same class of
  // thing the other three did: `expected_moves` named the ROOT's resource names
  // inside the module (`module.s3.aws_s3_bucket.data`) where the module declares
  // `aws_s3_bucket.this`, so the agent was being handed moves to addresses that
  // do not exist.
  const extractionExpected = extractionExpectations(fixture.name, contract);
  if (extractionExpected) {
    const pinned = isPinnedFailure(fixture, "detect.module_extraction_candidates");
    const label =
      extractionExpected.length === 0
        ? "offers no extraction candidate at all"
        : `offers ${extractionExpected.length} extraction candidate(s) as declared`;
    it(`${label}${pinned ? " (pinned EXPECTED-FAIL)" : ""}`, () => {
      // `catalogue` is the operator's `module_catalogue` input. Passing it is
      // what lets a fixture exercise a module the tree does not contain — every
      // extraction assertion before this one was implicitly about in-repo
      // modules, because `undefined` was hard-coded here.
      const found = findExtractionCandidates(join(fixture.dir, "before"), contract.catalogue);

      if (extractionExpected.length === 0) {
        // The negative case: a conforming repo must not be told to refactor. A
        // detector that invented work here would satisfy every positive
        // assertion in this corpus and still be useless.
        expect(found.flatMap((e) => e.candidates.map((c) => c.source))).toEqual([]);
        return;
      }

      const check = () => {
        for (const want of extractionExpected) {
          const inRoot = found.filter(
            (e) => e.cluster.file === want.root || e.cluster.file.startsWith(`${want.root}/`),
          );
          // The CLUSTER that offers this module, not a flatten across the root.
          // `matchCluster` ranks one cluster's candidates, so every per-candidate
          // assertion below has to be read out of the same list the engine
          // sorted — see the `rank` note.
          const offering = inRoot.filter((e) => e.candidates.some((c) => c.source === want.module));
          const got = offering[0]?.candidates.find((c) => c.source === want.module);
          expect(
            got,
            `no candidate offering ${want.module} for ${want.root} — ` +
              `found ${JSON.stringify(inRoot.flatMap((e) => e.candidates.map((c) => c.source)))}`,
          ).toBeDefined();

          if (want.expected_moves) {
            // Exact set. A move the module cannot receive is as much a defect as
            // a missing one: the agent writes exactly what it is given.
            const by = (m: { from: string; to: string }) => `${m.from}=>${m.to}`;
            expect([...(got?.expected_moves ?? [])].map(by).sort()).toEqual(
              [...want.expected_moves].map(by).sort(),
            );
          }
          if (want.unmapped_attributes) {
            expect([...(got?.unmapped_attributes ?? [])].sort()).toEqual(
              [...want.unmapped_attributes].sort(),
            );
          }
          // The RANKING, and the reason the engine gives for it. Only asserted
          // where a contract declares them, because only a cluster with two or
          // more candidates involves a choice — but where there is one, the
          // choice is the whole fixture, and a contract that pinned only the
          // candidate's presence would pass on either order.
          //
          // Rank is a WITHIN-CLUSTER ordinal. Resolving it against every
          // candidate under the root concatenated together happened to agree
          // while each fixture had one cluster, and fails in both directions the
          // moment one does not: `rank: 0` on the second cluster's winner
          // becomes unsatisfiable, and `rank: 1` starts passing for a candidate
          // that is its own cluster's top pick. That is the ranking bug this
          // field exists to catch, reintroduced in the thing doing the catching.
          if (want.rank !== undefined) {
            expect(
              offering.length,
              `${want.module} is offered by ${offering.length} clusters under ${want.root}, so ` +
                `\`rank\` is ambiguous — pin the cluster (a narrower \`root\`) or drop the rank`,
            ).toBe(1);
            const ranked = offering[0]?.candidates ?? [];
            expect(
              ranked.findIndex((c) => c.source === want.module),
              `${want.module} ranked in the wrong place among ` +
                `${JSON.stringify(ranked.map((c) => c.source))}`,
            ).toBe(want.rank);
          }
          if (want.selection_reason_matches) {
            expect(got?.selection_reason ?? "").toMatch(
              reasonPattern(want.selection_reason_matches),
            );
          }
        }
      };

      if (!pinned) {
        check();
        return;
      }
      // Honoured LOUDLY, like `status: EXPECTED-FAIL`: if the declaration starts
      // being met, the pin is stale and the suite says so rather than going
      // quietly green on a fixture nobody is watching any more.
      let met = true;
      try {
        check();
      } catch {
        met = false;
      }
      if (met) {
        throw new Error(
          `${fixture.name} pins detect.module_extraction_candidates as EXPECTED-FAIL but it now ` +
            `passes. Remove it from \`expected_fail\` in assert.yaml so the fixture starts guarding.`,
        );
      }
    });
  }

  // `detect.consolidation_candidates` — the same resource shape declared in
  // several ROOTS, collapsed onto one parameterised module those roots all call.
  //
  // The split between `variables` and `module_body_values` is the assertion that
  // matters. An attribute the engine reads as identical goes into the shared
  // module body ONCE, so mistaking a per-environment value for an identical one
  // gives every environment one of the N values it used to have — a data loss no
  // downstream gate can see, since the resulting tree is structurally flawless.
  const consolidationExpected = consolidationExpectations(fixture.name, contract);
  const nearExpected = nearGroupExpectations(fixture.name, contract);
  const declinedExpected = declinedGroupExpectations(fixture.name, contract);
  if (consolidationExpected || nearExpected || declinedExpected) {
    const label =
      consolidationExpected?.length === 0
        ? "offers no consolidation at all"
        : `groups ${consolidationExpected?.length ?? 0} duplicated shape(s) as declared`;
    it(label, () => {
      const result = findConsolidationGroups(fixture.before);

      if (consolidationExpected) {
        // The negative case first: directories that merely resemble each other
        // must not be grouped. A detector that grouped on path names would pass
        // every positive assertion below and fail exactly here.
        expect(
          result.groups.map((g) => g.members.map((m) => m.dir).join(" + ")).sort(),
          "grouped members",
        ).toEqual(consolidationExpected.map((w) => [...w.members].sort().join(" + ")).sort());

        for (const want of consolidationExpected) {
          const key = [...want.members].sort().join(" + ");
          const got = result.groups.find((g) => g.members.map((m) => m.dir).join(" + ") === key);
          expect(got, `no group for ${key}`).toBeDefined();
          if (want.pattern !== undefined) expect(got?.pattern ?? null).toBe(want.pattern);
          if (want.resources) {
            expect([...(got?.resources ?? [])].map((r) => `${r.type}.${r.name}`).sort()).toEqual(
              [...want.resources].sort(),
            );
          }
          // EXACT sets, both of them — see the note above.
          if (want.variables) {
            expect([...(got?.variables ?? [])].map((v) => v.name).sort()).toEqual(
              [...want.variables].sort(),
            );
          }
          if (want.module_body_values) {
            expect(
              [...(got?.module_body_values ?? [])].map((v) => `${v.resource}.${v.argument}`).sort(),
            ).toEqual([...want.module_body_values].sort());
          }
          for (const wantMoves of want.expected_moves ?? []) {
            const by = (m: { from: string; to: string }) => `${m.from}=>${m.to}`;
            const gotMoves = got?.expected_moves_by_member.find((m) => m.dir === wantMoves.dir);
            expect(gotMoves, `no moves generated for ${wantMoves.dir}`).toBeDefined();
            expect([...(gotMoves?.moves ?? [])].map(by).sort()).toEqual(
              [...wantMoves.moves].map(by).sort(),
            );
          }
        }
      }

      // Duplication the engine SEES and refuses to act on. Asserting only
      // "proposed nothing" would also be satisfied by a detector that sees
      // nothing at all, which is why the reason is pinned too.
      const checkRefusals = (
        want: ReturnType<typeof nearGroupExpectations>,
        actual: { dirs: string[]; reason: string }[],
        kind: string,
      ): void => {
        if (!want) return;
        expect(actual.map((g) => [...g.dirs].sort().join(" + ")).sort(), kind).toEqual(
          want.map((w) => [...w.dirs].sort().join(" + ")).sort(),
        );
        for (const w of want) {
          if (!w.reason_matches) continue;
          const key = [...w.dirs].sort().join(" + ");
          const got = actual.find((g) => [...g.dirs].sort().join(" + ") === key);
          expect(got?.reason ?? "", `${kind} ${key}`).toMatch(reasonPattern(w.reason_matches));
        }
      };
      checkRefusals(
        nearExpected,
        result.near_groups.map((g) => ({ dirs: g.dirs, reason: g.differences.join(" | ") })),
        "near groups",
      );
      checkRefusals(declinedExpected, result.declined_groups, "declined groups");
    });
  }

  // `detect.normalization_candidates: []` — a clean tree must yield no
  // idiomatic-normalisation proposal either. Only the empty form is executed;
  // `md-01` pins the non-empty case far more precisely through `native_rules`.
  if (expectsNoNormalization(contract)) {
    it("proposes no idiomatic normalisation", () => {
      expect(findNormalizationCandidates(join(fixture.dir, "before"))).toEqual([]);
    });
  }

  if (fixture.after) {
    const after = fixture.after;
    // `EXPECTED-FAIL` marks a fixture pinning a known defect. It is honoured
    // rather than deleted so the corpus records what is broken — but it is
    // honoured LOUDLY: if the fixture starts passing, the marker is stale and
    // the test says so instead of quietly going green.
    const expectedFail = isPinnedFailure(fixture, "static");

    it(`after/ reaches the declared verdict: ${expected}${expectedFail ? " (pinned EXPECTED-FAIL)" : ""}`, () => {
      const result = runStatic(fixture.before, after);
      if (expectedFail) {
        if (result.verdict === expected) {
          throw new Error(
            `${fixture.name} is marked EXPECTED-FAIL but now reaches '${expected}'. ` +
              `The defect it pinned appears to be fixed — remove \`status: EXPECTED-FAIL\` ` +
              `from assert.yaml so the fixture starts guarding the fix.`,
          );
        }
        return;
      }
      expect(result.verdict, result.reasons.join(" | ")).toBe(expected);
    });

    // A verdict on its own is a weak assertion: `unverifiable` would also be
    // satisfied by the engine failing for an entirely unrelated reason. Where a
    // contract states WHY, hold the engine to it.
    const pattern = contract.expect.reason_matches;
    if (pattern) {
      it(`states why: /${pattern}/`, () => {
        const result = runStatic(fixture.before, after);
        if (expectedFail) return;
        expect(result.reasons.join(" | ")).toMatch(reasonPattern(pattern));
      });
    }
  } else if (!(contract.oracles ?? []).includes("O3")) {
    it(`declares ${expected} with no after/ tree, so the input alone must justify it`, () => {
      // What this suite can check is that the tree is real and attributes without
      // throwing. Note it does NOT require resources: mb-02 is a module-source
      // fixture with no `resource` blocks at all, and demanding one would make
      // the harness reject a legitimate fixture shape.
      expect(fixture.before.length).toBeGreaterThan(0);
      const { addresses, ambiguous } = describeDecline(fixture.before);
      expect(Array.isArray(addresses)).toBe(true);
      expect(Array.isArray(ambiguous)).toBe(true);
      expect(["declined", "not-applicable", "unverifiable"]).toContain(expected);
    });
  }

  // O3 — the pre-edit partial-interface check, on before/: the module AS IT
  // STANDS cannot carry the resource. Independent of the outcome — ma-03's
  // after/ closes the gap by extending the module, which is only correct
  // because this check flagged it first.
  if ((contract.oracles ?? []).includes("O3")) {
    it(`O3: flags before/, because the module as it stands cannot carry it`, () => {
      const result = runPartialInterface(join(fixture.dir, "before"));
      expect(result.verdict, result.reasons.join(" | ")).toBe("declined");
      // "declined" alone would also be satisfied by the engine crashing, so
      // the reason has to name every argument the contract says is unmapped.
      const unmapped = (extractionExpected ?? []).flatMap((e) => e.unmapped_attributes ?? []);
      expect(unmapped.length).toBeGreaterThan(0);
      for (const argument of unmapped) expect(result.reasons.join(" | ")).toContain(argument);
    });
  }

  // O5 — the engine must propose NOTHING about its own output. Run against
  // `after/` where there is one, and against `before/` for the conforming
  // fixture, which is the same property seen from the other side: a repo
  // nobody refactored that must still be left alone. See [[idempotence]].
  if ((contract.oracles ?? []).includes("O5")) {
    const tree = fixture.after ? "after" : "before";
    it(`O5: proposes nothing about ${tree}/`, () => {
      const proposals = proposalsFor(join(fixture.dir, tree));
      expect(isQuiescent(proposals), describeProposals(proposals)).toBe(true);
    });
  }

  for (const reject of fixture.mustReject) {
    it(`REFUSES ${reject.tree}`, () => {
      const result = runStatic(fixture.before, reject.files);
      // the whole point: a wrong outcome must not be provable. Anything other
      // than `proven` is an acceptable refusal — declined and unverifiable both
      // block the gate — but `proven` on a tree we know is wrong is the failure
      // that would make every other assertion here meaningless.
      expect(result.verdict, `${reject.because}\n${result.reasons.join(" | ")}`).not.toBe("proven");
      expect(result.equivalent).toBe(false);
      // Refused is necessary; refused FOR THE STATED REASON is what makes the
      // tree worth keeping. A gate that rejected everything would satisfy the
      // assertion above and nothing else in this corpus.
      if (reject.reasonMatches) {
        expect(result.reasons.join(" | ")).toMatch(reasonPattern(reject.reasonMatches));
      }
    });
  }
});
