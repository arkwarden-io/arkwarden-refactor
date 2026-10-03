/**
 * The fixture contract — `assert.yaml` — loaded and validated.
 *
 * A fixture is the only artefact that can falsify the engine's headline claim,
 * and `assert.yaml` is where each one states what it proves. This module turns
 * that file into something a runner can execute, and it is deliberately strict
 * about one thing above all:
 *
 *   **A declared assertion that the harness cannot execute is REPORTED, never
 *   silently skipped.**
 *
 * The contracts are richer than the harness — several `detect` blocks name
 * detectors that do not exist yet, and O1 needs state fixtures that do not exist
 * yet. That is fine and expected. What is not fine is a fixture appearing to
 * pass because nobody noticed its assertions were never run: an unrun assertion
 * that reads as coverage is worse than a missing one, because it stops anyone
 * looking. So every contract yields both a set of CHECKS and a set of
 * UNCOVERED declarations, and the suite prints the second.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type } from "arktype";
import { parse as parseYaml } from "yaml";
import type { SourceFile } from "#app/mcp/terraform/tree";

/** Where a fixture's declared outcome can land. Four come from the engine's own
 *  taxonomy; `not-applicable` is the fifth and belongs only to a fixture — it
 *  says "there is nothing here to refactor", which is a statement about the
 *  INPUT, not a verdict the engine reaches about a change it made. */
export const FixtureVerdict = type(
  "'proven' | 'declined' | 'unverifiable' | 'proposed-unproven' | 'not-applicable'",
);
export type FixtureVerdict = typeof FixtureVerdict.infer;

/**
 * Which of a fixture's assertions are pinned as CURRENTLY FAILING.
 *
 * `status: EXPECTED-FAIL` marks the whole fixture and predates this; it means
 * `["static"]`. The list exists because a fixture is not one assertion: `ma-04`
 * spent an afternoon where the static verdict was right and O1 was not, and a
 * single flag would have had to either hide the working half or fail the broken
 * one silently. Whatever is listed here is checked LOUDLY — if a pinned
 * assertion starts passing, the suite fails and tells you to delete the line.
 */
export const PinnedFailure = type("'static' | 'O1' | 'O2' | 'detect.module_extraction_candidates'");
export type PinnedFailure = typeof PinnedFailure.infer;

/**
 * The contract shape. `detect` is typed loosely on purpose: it names detectors
 * at varying stages of existence, and pinning its shape here would force every
 * fixture to be rewritten each time a detector's output changes. `expect`,
 * `oracles` and `must_reject` — the parts the harness actually enforces — are
 * strict.
 */
export const Contract = type({
  suite: "string",
  intent: "string",
  "status?": "'EXPECTED-FAIL'",
  "expected_fail?": PinnedFailure.array(),
  /**
   * The operator's `module_catalogue` input, as the raw string the Action would
   * receive. A fixture tree cannot express this — the catalogue is CONFIGURATION,
   * not code in the repo — so without it no fixture could exercise sources B, C
   * or D at all, and every extraction assertion in this corpus was implicitly
   * about in-repo modules only.
   */
  "catalogue?": "string",
  "detect?": "object",
  expect: {
    refactor: FixtureVerdict,
    "reason_matches?": "string | null",
  },
  "oracles?": "string[]",
  "must_reject?": type({
    tree: "string",
    "because?": "string",
    // WHY it must be refused. Without this a must_reject tree passes as long as
    // the gate refuses it for ANY reason — including one that has nothing to do
    // with the defect the tree was authored to demonstrate.
    "reason_matches?": "string",
    // The tree is wrong in a way Terraform itself refuses to plan (a dangling
    // reference, say): the plan oracles then require that refusal, with an error
    // matching this. Explicit rather than "any plan failure counts", because a
    // provider download or a registry outage also fails a plan, and an oracle
    // that read those as a rejection would pass for no reason at all.
    "plan_error_matches?": "string",
  }).array(),
  "notes?": "string",
});
export type Contract = typeof Contract.infer;

/**
 * A `detect.module_provenance` expectation — one external module call, and what
 * the engine must record about it.
 *
 * This is the first `detect` key the harness executes rather than reports as
 * uncovered, and it earns that because its subject is the SIGNED bundle: a
 * `?ref=main` recorded as `pinned: true` is evidence asserting something untrue,
 * which is worse than evidence asserting less. Every field is optional except
 * `source`, so a fixture states only what it means to pin down.
 */
export const ProvenanceExpectation = type({
  source: "string",
  "kind?": "string",
  "pinned?": "boolean",
  "ref_kind?": "string",
});
export type ProvenanceExpectation = typeof ProvenanceExpectation.infer;

/**
 * The `module_provenance` expectations of a contract, or null when it declares
 * none. A declared block that does NOT match the schema throws rather than
 * degrading to null — silently ignoring a malformed expectation is how a
 * fixture goes on looking like coverage while asserting nothing.
 */
export function provenanceExpectations(
  name: string,
  contract: Contract,
): ProvenanceExpectation[] | null {
  const raw = (contract.detect as Record<string, unknown> | undefined)?.module_provenance;
  if (raw === undefined) return null;
  const parsed = ProvenanceExpectation.array()(raw);
  if (parsed instanceof type.errors) {
    throw new Error(
      `${name}: detect.module_provenance is not a valid expectation: ${parsed.summary}`,
    );
  }
  return parsed;
}

/**
 * A `detect.native_rules` expectation — which native rule fires, and exactly
 * where.
 *
 * `matches` is checked as an EXACT SET, not a subset, and that is the point.
 * `md-01` declared three sites for `legacy-interpolation` and the shipped rule
 * reported a different one; a subset check would have passed on any single
 * overlap, and a "fires at least once" check would have passed on the wrong
 * line entirely. Over-reporting is as much a defect as under-reporting when the
 * output is a violation COUNT that a standards report renders.
 *
 * `must_not_match` carries a `reason` so the fixture says WHY a position is
 * excluded, and an optional `line` so the exclusion is checked directly rather
 * than only implied by the exact-set equality above. A row with no `line` is
 * documentation resting on that equality; a row with one is its own assertion.
 */
export const NativeRuleSite = type({ file: "string", line: "number" });

export const NativeRuleExclusion = type({
  file: "string",
  reason: "string",
  "line?": "number",
});

export const NativeRuleExpectation = type({
  rule: "string",
  "matches?": NativeRuleSite.array(),
  "must_not_match?": NativeRuleExclusion.array(),
});
export type NativeRuleExpectation = typeof NativeRuleExpectation.infer;

/**
 * The `native_rules` expectations of a contract, or null when it declares none.
 * An empty array is NOT null: `conforming-01` declares `native_rules: []` and
 * means "this tree must produce no native finding at all", which is a real
 * assertion and the only one that can catch a rule that fires on clean code.
 */
export function nativeRuleExpectations(
  name: string,
  contract: Contract,
): NativeRuleExpectation[] | null {
  const raw = (contract.detect as Record<string, unknown> | undefined)?.native_rules;
  if (raw === undefined) return null;
  const parsed = NativeRuleExpectation.array()(raw);
  if (parsed instanceof type.errors) {
    throw new Error(`${name}: detect.native_rules is not a valid expectation: ${parsed.summary}`);
  }
  return parsed;
}

/**
 * A `detect.module_extraction_candidates` expectation — which house module a
 * root's raw resources should be offered, and what must travel with the offer.
 *
 * `expected_moves` is the part worth being strict about. It is what the agent
 * copies into `moved {}` blocks, so an entry naming an address the module never
 * declares sends the refactor at something that does not exist. `ma-01` has
 * always declared the right answer — `module.data.aws_s3_bucket.this`, the
 * MODULE's name for the resource — and the engine produced
 * `module.s3.aws_s3_bucket.data` for as long as nothing executed this block.
 */
export const MovedExpectation = type({ from: "string", to: "string" });

export const ExtractionExpectation = type({
  /** the ROOT directory whose resources are the cluster, e.g. `env/dev`. */
  root: "string",
  /** the candidate's `source`, e.g. `./modules/s3`. */
  module: "string",
  "expected_moves?": MovedExpectation.array(),
  "unmapped_attributes?": "string[]",
  /**
   * Where this candidate must appear in the ranking, 0-based.
   *
   * Only worth declaring when a cluster has MORE THAN ONE candidate — which is
   * the only situation in which the engine makes a choice at all. Without it a
   * fixture asserting two candidates passes whichever order they come back in,
   * so the thing it was authored to pin is the one thing it does not check.
   */
  "rank?": "number",
  /**
   * A regex the candidate's generated `selection_reason` must match.
   *
   * The reason is what the agent copies into the refactor PR body, so it is
   * product surface, not a debug string: a reviewer's first question when two
   * modules could have been adopted is why this one. Pinning it here is what
   * stops the answer drifting into something composed rather than derived.
   */
  "selection_reason_matches?": "string",
});
export type ExtractionExpectation = typeof ExtractionExpectation.infer;

/**
 * The `module_extraction_candidates` expectations of a contract, or null when it
 * declares none. An empty array means "this tree must offer no extraction at
 * all" — `conforming-01`'s assertion, and the only one that can catch the
 * detector inventing work on a clean repo.
 */
export function extractionExpectations(
  name: string,
  contract: Contract,
): ExtractionExpectation[] | null {
  const raw = (contract.detect as Record<string, unknown> | undefined)
    ?.module_extraction_candidates;
  if (raw === undefined) return null;
  const parsed = ExtractionExpectation.array()(raw);
  if (parsed instanceof type.errors) {
    throw new Error(
      `${name}: detect.module_extraction_candidates is not a valid expectation: ${parsed.summary}`,
    );
  }
  return parsed;
}

/**
 * A `detect.consolidation_candidates` expectation — one set of root directories
 * declaring the same shape, and what the engine must derive from them.
 *
 * `variables` and `module_body_values` are the fields worth being strict about,
 * and they are strict as EXACT SETS. The split between them is the whole
 * proposal: an attribute the engine calls identical goes into the shared module
 * body once, so mistaking a per-environment value for an identical one silently
 * gives every environment ONE of the N values it used to have. `dup-04` is the
 * case that is easy to get wrong — three roots writing the same `var.bucket_name`
 * text is three DIFFERENT values, because a root variable resolves per root.
 */
export const ConsolidationExpectation = type({
  /** the member root directories, exact set. */
  members: "string[]",
  /** the environment-twin pattern, or null when the dirs are not path twins.
   *  A LABEL on a group established from content — declaring it null (as
   *  `dup-05` does) is what proves the grouping is not path-driven. */
  "pattern?": "string | null",
  /** `<type>.<name>` of every resource in the shared shape, exact set. */
  "resources?": "string[]",
  /** the `variable` names the proposed module must take, exact set. */
  "variables?": "string[]",
  /** `<type>.<name>.<argument>` for every attribute that must stay in the
   *  MODULE BODY rather than becoming a variable. */
  "module_body_values?": "string[]",
  /** the `moved {}` blocks one named member root needs. */
  "expected_moves?": type({ dir: "string", moves: MovedExpectation.array() }).array(),
});
export type ConsolidationExpectation = typeof ConsolidationExpectation.infer;

/** A `detect.consolidation_near_groups` / `consolidation_declined` expectation:
 *  duplication the engine SEES and refuses to act on, plus why. The `reason`
 *  regex is what makes such a fixture worth keeping — "proposed nothing" alone
 *  is also satisfied by a detector that sees nothing at all. */
export const ConsolidationRefusal = type({
  dirs: "string[]",
  "reason_matches?": "string",
});
export type ConsolidationRefusal = typeof ConsolidationRefusal.infer;

/** parse one `detect.<key>` block against its schema, or null when the contract
 *  declares none. A declared block that does NOT match throws rather than
 *  degrading to null — silently ignoring a malformed expectation is how a
 *  fixture goes on looking like coverage while asserting nothing. */
function parseDetect<T>(
  name: string,
  contract: Contract,
  key: string,
  schema: (raw: unknown) => T | type.errors,
): T | null {
  const raw = (contract.detect as Record<string, unknown> | undefined)?.[key];
  if (raw === undefined) return null;
  const parsed = schema(raw);
  if (parsed instanceof type.errors) {
    throw new Error(`${name}: detect.${key} is not a valid expectation: ${parsed.summary}`);
  }
  return parsed;
}

/** The `consolidation_candidates` expectations, or null when none are declared.
 *  `[]` is NOT null — it is the assertion that the engine must offer no
 *  consolidation at all, which is the only form that can catch the detector
 *  grouping directories that merely resemble each other. */
export function consolidationExpectations(
  name: string,
  contract: Contract,
): ConsolidationExpectation[] | null {
  return parseDetect(name, contract, "consolidation_candidates", ConsolidationExpectation.array());
}

/** The `consolidation_near_groups` expectations, or null. */
export function nearGroupExpectations(
  name: string,
  contract: Contract,
): ConsolidationRefusal[] | null {
  return parseDetect(name, contract, "consolidation_near_groups", ConsolidationRefusal.array());
}

/** The `consolidation_declined` expectations, or null. */
export function declinedGroupExpectations(
  name: string,
  contract: Contract,
): ConsolidationRefusal[] | null {
  return parseDetect(name, contract, "consolidation_declined", ConsolidationRefusal.array());
}

/**
 * Whether a contract declares `normalization_candidates`, and what it declares.
 *
 * Only the EMPTY form is meaningful today and it is the only form any fixture
 * uses: `conforming-01` says a clean tree must yield no normalisation proposal.
 * A non-empty declaration is reported as uncovered rather than half-checked —
 * `md-01` pins the same detector far more precisely through `native_rules`.
 */
export function expectsNoNormalization(contract: Contract): boolean {
  const raw = (contract.detect as Record<string, unknown> | undefined)?.normalization_candidates;
  return Array.isArray(raw) && raw.length === 0;
}

export interface Fixture {
  /** directory name, e.g. `ma-01-inline-to-local-module`. */
  name: string;
  dir: string;
  contract: Contract;
  /** the input tree — always present. */
  before: SourceFile[];
  /** a hand-authored correct outcome, absent for decline cases. */
  after: SourceFile[] | null;
  /** wrong outcomes the gate is required to refuse. */
  mustReject: {
    tree: string;
    because: string;
    reasonMatches: string | null;
    /** the error `terraform plan` must refuse this tree with, when it cannot plan at all. */
    planErrorMatches: string | null;
    files: SourceFile[];
  }[];
  /** declared assertions this harness does not execute. Reported, not hidden. */
  uncovered: string[];
  /** prior state to plan against, when the fixture has any — the O1 input. */
  stateDir: string | null;
  /** assertions pinned as currently failing. See [[PinnedFailure]]. */
  pinnedFailures: PinnedFailure[];
}

/**
 * Compile a contract's `reason_matches` into a JavaScript RegExp.
 *
 * The corpus was authored with Go/PCRE inline flags — `(?i)…` — which JS does
 * not support and throws on. Translating rather than rewriting the contracts
 * keeps them readable by anyone who knows the more common syntax, and a thrown
 * `Invalid group` in the harness is a far worse outcome than a one-line
 * translation here.
 */
export function reasonPattern(source: string): RegExp {
  const inline = /^\(\?([ims]+)\)/.exec(source);
  return inline ? new RegExp(source.slice(inline[0].length), inline[1]) : new RegExp(source);
}

/** true when `assertion` is pinned as a known failure on this fixture. */
export function isPinnedFailure(fixture: Fixture, assertion: PinnedFailure): boolean {
  return fixture.pinnedFailures.includes(assertion);
}

/** read every `.tf` under `dir` as a repo-relative SourceFile list. */
export function readTree(dir: string): SourceFile[] {
  const out: SourceFile[] = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory() || !entry.name.endsWith(".tf")) continue;
    const full = join(entry.parentPath, entry.name);
    out.push({
      path: relative(dir, full).replace(/\\/g, "/"),
      hcl: readFileSync(full, "utf8"),
    });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Which of a contract's declarations this harness does not execute.
 *
 * Kept as an explicit allow-list of what IS covered rather than a list of what
 * is not: a new detector key added to a fixture then shows up as uncovered by
 * default, which is the safe direction. The opposite — assuming anything
 * unrecognised is handled — is how a corpus quietly stops meaning anything.
 */
// O4 is cross-cutting rather than per-fixture — it is a property of the whole
// harness, asserted once in `credentials.test.ts` — so it counts as covered for
// any fixture that names it.
const COVERED_ORACLES = new Set(["O3", "O4", "O5"]);

/** `detect` keys the harness executes. Everything else is reported uncovered —
 *  the allow-list direction, so a new key is honest by default. */
const COVERED_DETECTORS = new Set([
  "module_provenance",
  "native_rules",
  "module_extraction_candidates",
  "consolidation_candidates",
  "consolidation_near_groups",
  "consolidation_declined",
]);

function uncoveredOf(contract: Contract, hasPlanOracle: boolean, hasState: boolean): string[] {
  const out: string[] = [];
  for (const key of Object.keys(contract.detect ?? {})) {
    if (COVERED_DETECTORS.has(key)) continue;
    const declared = (contract.detect as Record<string, unknown>)[key];
    // An empty declaration is an "expect nothing" assertion, and those ARE
    // executed — for extraction and native rules by their own blocks below, and
    // for `normalization_candidates` by [[expectsNoNormalization]]. A non-empty
    // `normalization_candidates` has no executor and must still be reported.
    if (Array.isArray(declared) && declared.length === 0) continue;
    out.push(`detect.${key}`);
  }
  for (const o of contract.oracles ?? []) {
    if (COVERED_ORACLES.has(o)) continue;
    // O1 needs the plan oracle AND prior state to plan against. Without state it
    // would silently degrade into O2 and read as coverage it does not have.
    if (o === "O1" && hasPlanOracle && hasState) continue;
    if (o === "O2" && hasPlanOracle) continue;
    if (o === "O1" && hasPlanOracle) {
      out.push("oracle O1 (no state/ fixture — run `node scripts/synthesise-state.ts`)");
      continue;
    }
    out.push(`oracle ${o}`);
  }
  return out.sort();
}

/** Load every fixture. `vendor/` is upstream corpora, not contracts, so it is
 *  skipped — it has no `assert.yaml` and is verified by its own suite. */
export function loadFixtures(root: string, opts: { planOracle: boolean }): Fixture[] {
  const fixtures: Fixture[] = [];
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    if (!lstatSync(dir).isDirectory() || name === "vendor") continue;
    const contractPath = join(dir, "assert.yaml");
    if (!existsSync(contractPath)) continue;

    const parsed = Contract(parseYaml(readFileSync(contractPath, "utf8")));
    if (parsed instanceof type.errors) {
      throw new Error(`${name}/assert.yaml is not a valid contract: ${parsed.summary}`);
    }

    const afterDir = join(dir, "after");
    const mustReject = (parsed.must_reject ?? []).map((m) => {
      const treeDir = join(dir, m.tree);
      if (!existsSync(treeDir)) {
        throw new Error(`${name}: must_reject names '${m.tree}', which does not exist`);
      }
      return {
        tree: m.tree,
        because: m.because ?? "",
        reasonMatches: m.reason_matches ?? null,
        planErrorMatches: m.plan_error_matches ?? null,
        files: readTree(treeDir),
      };
    });
    // a `must_reject-*` directory that no contract names would never be run —
    // the tree would sit there looking like coverage and proving nothing.
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith("must_reject-")) continue;
      if (mustReject.some((m) => m.tree === entry)) continue;
      throw new Error(`${name}: '${entry}' exists but no must_reject entry names it`);
    }

    const stateDir = join(dir, "state");
    const hasState = existsSync(stateDir);
    // a contract that declares O1 but ships no state is a claim with nothing
    // behind it. Reported through `uncovered`, not thrown — the corpus is
    // deliberately allowed to run ahead of the harness, as long as it says so.
    fixtures.push({
      name,
      dir,
      contract: parsed,
      before: readTree(join(dir, "before")),
      after: existsSync(afterDir) ? readTree(afterDir) : null,
      mustReject,
      uncovered: uncoveredOf(parsed, opts.planOracle, hasState),
      stateDir: hasState ? stateDir : null,
      pinnedFailures: parsed.expected_fail ?? (parsed.status === "EXPECTED-FAIL" ? ["static"] : []),
    });
  }
  return fixtures;
}
