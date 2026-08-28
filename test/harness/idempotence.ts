/**
 * O5 — idempotency. Does the engine propose anything about its OWN output?
 *
 * The failure this exists to catch is a loop, not a wrong answer. If `ma-01`'s
 * `after/` still looks like an extraction candidate, the engine opens a refactor
 * PR against the tree it just refactored, and then against that one. Nothing in
 * the equivalence proof can see it: every individual step is behaviour-preserving
 * and provably so. It is only visible by running the DETECTORS a second time.
 *
 * `conforming-01` is the same assertion approached from the other side — a repo
 * nobody refactored, that the engine must still leave alone. Its contract calls
 * itself "the idempotency oracle's reference point", and the two are the same
 * check because they are the same property: proposals come from what the code
 * IS, never from what was done to it.
 *
 * WHAT MAKES THIS MORE THAN A TAUTOLOGY. A detector that never fires satisfies
 * every assertion here. So the suite also pins that these detectors DO fire on
 * the corpus — `ma-01/before` yields a matched extraction candidate and
 * `md-01/before` yields normalization sites — which is what stops a silently
 * broken detector from reading as a clean bill of health.
 *
 * Read-only: both detectors walk a directory and parse. No subprocess, no
 * network, no writes, so this runs in the cheap per-commit suite rather than
 * with the plan oracles.
 */

import { findExtractionCandidates } from "#app/mcp/moduleExtraction";
import { findConsolidationGroups } from "#app/mcp/terraform/consolidation";
import { findNormalizationCandidates } from "#app/mcp/terraform/normalization";
import { readTree } from "./contract.ts";

export interface Proposals {
  /** resource clusters that matched at least one module — the ones that would
   *  become a refactor PR. A cluster with no candidate is a shape observation,
   *  not a proposal, and proposing nothing is the property under test. */
  extraction: string[];
  /** `file:line` of every normalization site the scanner would offer to rewrite. */
  normalization: string[];
  /** duplicate-shape groups the engine would offer to collapse onto one shared
   *  module. `near_groups` and `declined_groups` are deliberately absent: those
   *  are REPORTS about duplication the engine will not touch, and a report is
   *  not a proposal. Only a group would become a PR. */
  consolidation: string[];
}

/** Everything the engine would PROPOSE about a tree, as flat labels that read
 *  well in an assertion message. */
export function proposalsFor(dir: string): Proposals {
  const extraction = findExtractionCandidates(dir, undefined)
    .filter((c) => c.candidates.length > 0)
    .map((c) => `${c.cluster.file}${c.cluster.name_prefix ? ` (${c.cluster.name_prefix}*)` : ""}`)
    .sort();
  const normalization = findNormalizationCandidates(dir)
    .flatMap((f) => f.sites.map((s) => `${f.file}:${s.line} ${s.kind}`))
    .sort();
  const consolidation = findConsolidationGroups(readTree(dir))
    .groups.map((g) => `${g.members.map((m) => m.dir).join(" + ")} -> ${g.proposed_module.path}`)
    .sort();
  return { extraction, normalization, consolidation };
}

/** true when the engine would open no refactor PR against this tree. */
export function isQuiescent(p: Proposals): boolean {
  return p.extraction.length === 0 && p.normalization.length === 0 && p.consolidation.length === 0;
}

/** every proposal as one message — what an O5 failure should print. */
export function describeProposals(p: Proposals): string {
  return [
    ...p.extraction.map((e) => `extraction: ${e}`),
    ...p.normalization.map((n) => `normalization: ${n}`),
    ...p.consolidation.map((c) => `consolidation: ${c}`),
  ].join("\n");
}
