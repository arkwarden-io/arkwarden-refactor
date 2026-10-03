/**
 * Run a fixture's contract against the engine — the keys-free half.
 *
 * This executes the static proof: attribute the before/after trees to real
 * Terraform addresses, derive the expected relocations, and ask
 * `computeEquivalence` for a verdict. No subprocess, no state, no credentials —
 * exactly the floor the product rests on, which is also what makes it cheap
 * enough to run on every commit.
 *
 * What it deliberately does NOT do is diff `after/` byte-for-byte. The editor is
 * an LLM and its output is not byte-stable, nor does it need to be: `after/` is
 * a hand-authored REFERENCE outcome, and the assertion is that the oracles are
 * satisfiable by it — that a correct tree passes and a wrong one cannot.
 */

import { posix } from "node:path";
import { parseModuleBlocks } from "#app/mcp/modules";
import {
  describePartialInterface,
  findPartialInterfaces,
} from "#app/mcp/terraform/partialInterface";
import { attributeAddresses, attributePair } from "#app/mcp/terraform/refactor/attribution";
import type { EquivalenceResult } from "#app/mcp/terraform/refactor/equivalence";
import { computeEquivalence } from "#app/mcp/terraform/refactor/equivalence";
import type { MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import { staleReferenceReason, staleReferences } from "#app/mcp/terraform/refactor/references";
import type { SubstitutionResult } from "#app/mcp/terraform/refactor/substitution";
import { verifyParameterSubstitution } from "#app/mcp/terraform/refactor/substitution";
import type { SourceFile } from "#app/mcp/terraform/tree";
import type { FixtureVerdict } from "./contract.ts";

export interface StaticResult {
  verdict: FixtureVerdict;
  /** the gate's answer — the keys-free proof AND the value check. Distinct from
   *  `equivalence.equivalent`, which is the structural half alone: a fixture that
   *  swaps two environments' inputs is structurally flawless and must still be
   *  refused. */
  equivalent: boolean;
  equivalence: EquivalenceResult;
  /** did every relocated argument's VALUE survive being parameterised. */
  substitution: SubstitutionResult;
  /** the `moved {}` blocks declared across the after tree. */
  movedBlocks: MovedBlock[];
  reasons: string[];
}

/**
 * Compare a before tree against a candidate after tree.
 *
 * The verdict mapping has one wrinkle worth stating. `computeEquivalence`
 * answers "is this change behaviour-preserving"; a fixture may instead be
 * asserting "there was nothing to do here" (`not-applicable`). Those are
 * different questions, and the harness must not let one answer the other: a
 * conforming repo and a flawless refactor both produce a clean equivalence
 * result, so `not-applicable` is decided by the INPUT — no relocations detected
 * and the trees identical — before the verdict is consulted.
 */
export function runStatic(before: SourceFile[], after: SourceFile[]): StaticResult {
  // attributed as a PAIR — whether a directory is a module or a root is a
  // property of the change, not of one snapshot. `ma-04` is the case: its
  // `modules/bucket` sits in the repo uncalled BEFORE the refactor and is
  // instantiated after it.
  const { before: b, after: a } = attributePair(before, after);
  const movedBlocks = a.moved;
  const ambiguous = [...new Set([...b.ambiguous, ...a.ambiguous])].sort();

  // A THIRD-PARTY adoption: `moved` into a module call whose source is a
  // registry or git package. Its resources are not in this tree, so the
  // relocated resource would read as LOST and the block as spurious — a verdict
  // about the harness's eyesight, not the change. The product never runs the
  // equivalence check on that path (equivalence is false by construction; the PR
  // carries the `proposed — unproven` banner), so the harness must not either:
  // the adopted resources and their blocks are set aside, the REMAINDER of the
  // change is judged as usual, and a clean remainder reads `proposed-unproven`.
  const adoptions = thirdPartyAdoptions(after, movedBlocks);
  const adopted = new Set(adoptions.map((x) => `${x.block.root ?? "."}|${x.block.from}`));
  const equivalence = computeEquivalence(
    adoptions.length === 0
      ? b.resources
      : b.resources.filter((r) => !adopted.has(`${r.root}|${r.address}`)),
    a.resources,
    movedBlocks.filter((m) => !adoptions.some((x) => x.block === m)),
    ambiguous,
    undefined,
    {
      priorMoved: b.moved,
    },
  );

  // The VALUE half, which `computeEquivalence` structurally cannot reach: it
  // compares argument NAMES, so a consolidation that hands prod's inputs to dev
  // is equivalent by every check above. Driven by `expected_moves` so both halves
  // speak about exactly the same relocations. See [[verifyParameterSubstitution]].
  const substitution = verifyParameterSubstitution(before, after, equivalence.expected_moves);
  const valuesPreserved = substitution.value_mismatches.length === 0;
  // references still naming a relocated address — the product's tool refuses
  // these too, so a fixture's after/ must have rewired them
  const stale = staleReferences(after, equivalence.expected_moves);
  const staleReason = staleReferenceReason(stale);
  const reasons = [
    ...equivalence.reasons,
    ...substitution.reasons,
    ...(staleReason ? [staleReason] : []),
    ...adoptions.map(
      (x) =>
        `adopted third-party module ${x.source}${x.version ? ` ${x.version}` : ""}: ` +
        `${x.block.from} => ${x.block.to}. Its resources are not in this tree, so equivalence ` +
        `is NOT claimed — proposed, unproven.`,
    ),
  ];

  const unchanged =
    before.length === after.length &&
    before.every((f, i) => f.path === after[i]?.path && f.hcl === after[i]?.hcl);
  const verdict: FixtureVerdict =
    unchanged && equivalence.moves_detected === 0
      ? "not-applicable"
      : // a mismatch is `declined`, never `unverifiable`: both values were read
        // as text and they differ.
        !valuesPreserved || stale.length > 0
        ? "declined"
        : // an adoption caps a clean remainder at `proposed-unproven`; a remainder
          // that is itself declined or unverifiable keeps that stronger verdict.
          adoptions.length > 0 && equivalence.verdict === "proven"
          ? "proposed-unproven"
          : // a module whose code is outside the tree changed: what it now
            // creates is unknown here, as the product's tool says
            substitution.opaque_module_changes.length > 0 && equivalence.verdict === "proven"
            ? "unverifiable"
            : equivalence.verdict;

  return {
    verdict,
    equivalent:
      equivalence.equivalent &&
      valuesPreserved &&
      stale.length === 0 &&
      adoptions.length === 0 &&
      substitution.opaque_module_changes.length === 0,
    equivalence,
    substitution,
    movedBlocks,
    reasons,
  };
}

/**
 * The `moved {}` blocks of `after` whose destination is a call of a module
 * that lives OUTSIDE the tree — a registry or git source — with what was
 * adopted. Matched by root and call name, since a call name is only unique
 * within the root that declares it.
 */
function thirdPartyAdoptions(
  after: SourceFile[],
  moved: MovedBlock[],
): { block: MovedBlock; source: string; version: string | null }[] {
  const external = new Map<string, { source: string; version: string | null }>();
  for (const f of after) {
    const root = posix.dirname(f.path);
    for (const call of parseModuleBlocks(f.hcl)) {
      if (call.kind === "local") continue;
      external.set(`${root}|${call.name}`, { source: call.source, version: call.version });
    }
  }
  return moved.flatMap((block) => {
    const call = /^module\.([^.[]+)/.exec(block.to)?.[1];
    const found = call ? external.get(`${block.root ?? "."}|${call}`) : undefined;
    return found ? [{ block, ...found }] : [];
  });
}

/**
 * O3 — the pre-edit partial-interface check, run against a tree on disk.
 *
 * The only oracle here that reaches a verdict from ONE tree. Every other check
 * compares a before against an after, which is the wrong shape for a refactor
 * that should not be attempted: there is no correct `after/` to author, so the
 * assertion has to be that the engine refuses, and says something a reviewer
 * can act on. That is why `ma-03` carries `reason_matches` — "declined" on its
 * own would also be satisfied by the engine crashing.
 */
export function runPartialInterface(dir: string): {
  verdict: FixtureVerdict;
  reasons: string[];
} {
  const findings = findPartialInterfaces(dir);
  return {
    verdict: findings.length > 0 ? "declined" : "not-applicable",
    reasons: findings.map(describePartialInterface),
  };
}

/** A fixture with no `after/` asserts the engine DECLINES. There is no tree to
 *  compare, so the verdict comes from the input alone — which is why these cases
 *  carry `reason_matches`: "declined" on its own would also be satisfied by the
 *  engine crashing. */
export function describeDecline(before: SourceFile[]): {
  addresses: string[];
  ambiguous: string[];
} {
  const { resources, ambiguous } = attributeAddresses(before);
  return { addresses: resources.map((r) => r.address).sort(), ambiguous };
}
