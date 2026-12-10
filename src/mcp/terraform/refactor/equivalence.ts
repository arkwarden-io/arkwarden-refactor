/**
 * The refactor equivalence proof (Phase A — the "safe floor").
 *
 * The `refactor` verb relocates resources behind a module boundary and asserts
 * behaviour is unchanged. The PROOF that backs that assertion has two layers:
 *
 *   - the keys-free STATIC proof in this file (no cloud creds): same managed
 *     resource set, identical per-resource argument names, and — the highest-risk
 *     invariant — EVERY relocated address covered by a `moved {}` block, plus
 *     `terraform validate` and `terraform fmt -check` clean. `computeEquivalence`
 *     hard-fails on a single uncovered move: a missed `moved {}` is a silent
 *     destroy/create on live infrastructure (a sin of commission), so the gate
 *     must refuse rather than warn.
 *   - the OPTIONAL stronger proof (a plan bundle supplied): a real `terraform plan`
 *     that is a pure-move plan (`isPureMovePlan` in plan.ts). That is corroboration
 *     layered on top of this floor, never a substitute for it.
 *
 * Everything here is pure set arithmetic over already-parsed trees — reading them
 * off disk is [[workspace]]'s job, turning them into resources is [[resources]]'s,
 * and working out where each resource lives is [[attribution]]'s. This file
 * compares the results, which is the only part that gets to say `equivalent`.
 *
 * AND WHAT TO SAY WHEN IT CANNOT. `PROPOSED_UNPROVEN_*` lives here too, because
 * the label and the banner are what a change carries when this proof declines to
 * make a claim about it — they belong beside the thing that failed to prove it,
 * not in a strings file where they could drift out of step with the verdict.
 */

import { PRODUCT_NAME } from "#app/brand";
import { describeMissingMoves, type PairAnalysis } from "#app/mcp/terraform/planPairs";
import {
  instanceKeysOf,
  isModuleAddress,
  moduleHops,
  normaliseAddress,
  qualify,
  stripIndices,
  stripModuleHops,
} from "#app/mcp/terraform/refactor/addresses";
import { type MovedBlock, moveId } from "#app/mcp/terraform/refactor/movedBlocks";
import {
  describeMultiplicity,
  enumerateInstanceKeys,
  type Multiplicity,
  type ResourceRef,
  sameMultiplicity,
  sameMultiplicityLevels,
} from "#app/mcp/terraform/refactor/resources";
import type { EquivalenceVerdict } from "#app/mcp/terraform/types";
import { pushInto } from "#app/utils/collect";

export interface EquivalenceResult {
  /** the overall keys-free verdict: all sub-checks below passed. The push
   * guardrail hard-blocks when this is false. Exactly `verdict === "proven"` —
   * both `declined` and `unverifiable` fail the gate. */
  equivalent: boolean;
  /** WHY the gate says what it says. `declined` means a violation was
   * established; `unverifiable` means the evidence does not settle it. The
   * boolean cannot tell those apart, and the evidence bundle must. */
  verdict: EquivalenceVerdict;
  /** true when a real `terraform plan` was compared alongside the static
   * checks. False means this is the keys-free floor alone — a complete verdict,
   * not a partial one, but a narrower body of evidence. */
  plan_corroborated: boolean;
  /** actionable sentences derived from the plan's create/delete pairs — the
   * missing `moved {}` blocks, ambiguous pairings, genuine additions and
   * deletions. Empty when no plan was supplied or the plan was clean. */
  plan_diagnosis: string[];
  /** same multiset of `<type>.<name>` across the whole tree before and after. */
  resource_set_equivalent: boolean;
  /** identical top-level argument names for every resource present in both. */
  arg_names_equivalent: boolean;
  /** every relocated address is covered by a `moved {}` block (zero uncovered).
   * THE highest-risk invariant — a false here means a silent destroy/create. */
  moves_exhaustive: boolean;
  /** count of address relocations detected between before and after. */
  moves_detected: number;
  /** the relocations we detected (the authoritative move set). */
  expected_moves: MovedBlock[];
  /** relocations with NO matching `moved {}` block — the hard-fail set. */
  uncovered_moves: MovedBlock[];
  /** `moved {}` blocks that match no detected relocation (likely a typo'd
   * `to`/`from` — surfaced, but not on its own a hard-fail). Blocks already
   * present in the BEFORE tree are excluded: they did their work in an earlier
   * commit and relocate nothing now. */
  spurious_moved_blocks: MovedBlock[];
  /** `moved {}` blocks that would change a resource's TYPE. Terraform rejects
   * these, and a tool that honoured one would be laundering a replacement into
   * a relocation — so this IS a hard-fail. */
  illegal_moves: MovedBlock[];
  /** logical keys added / removed between before and after (must be empty for
   * an equivalence-preserving refactor; a non-empty `added` is the b.4 "adopting
   * a module adds a KMS key" signal — that's an ALTERING change, not equivalence). */
  resource_set_diff: { added: string[]; removed: string[] };
  /** per-resource argument-name drift. */
  arg_diffs: { resource: string; added: string[]; removed: string[] }[];
  /** every resource's instance multiplicity survived the refactor (G4). A false
   * here means instances were added or destroyed — the failure `arg_names_equivalent`
   * structurally cannot see. */
  multiplicity_preserved: boolean;
  /** per-resource multiplicity drift, human-readable on both sides. */
  multiplicity_diffs: { resource: string; before: string; after: string }[];
  /** relocations that changed the provider configuration managing the resource
   *  (G16) — another region or account, with every argument unchanged. */
  provider_diffs: { resource: string; before: string; after: string }[];
  /** relocations where the repetition changed LEVEL — it sat on the resource and
   * now sits on a module call, or the reverse (G15). The instance key moves to a
   * different position in the address, so the same instances live at entirely
   * different addresses while `multiplicity_preserved` stays true throughout.
   * `keyed: false` is an established destroy; `keyed: true` is the right shape,
   * settled by `keys_verified` when the collection could be read statically. */
  relevelled_repetitions: {
    resource: string;
    from: string;
    to: string;
    keyed: boolean;
    /** whether the per-key blocks were proven to cover the WHOLE collection.
     * `true` settles the relocation; `false` is an established destroy (a key
     * with no block); absent means the expression is not a literal, so the key
     * set could not be read without evaluating it. */
    keys_verified?: boolean;
  }[];
  /** a keyed re-levelling with an unreadable key set is the SOLE thing keeping
   * this verdict off `proven` — nothing else is unsettled, and nothing at all is
   * established against the change. The one doubt a real plan of this same tree
   * can discharge, which is why the push gate is allowed to ask that question and
   * no other. False whenever anything else is wrong. */
  unsettled_only_keyed_relevel: boolean;
  /** addresses that couldn't be attributed deterministically — a module call
   * cycle, or a call graph past the expansion limits. Equivalence is reported
   * but flagged incomplete (`unverifiable`), never guessed. */
  ambiguous: string[];
  /** human-readable reasons the verdict is what it is. */
  reasons: string[];
}

// --- correspondence: which before-resource became which after-resource -------

/** a chain longer than this is not a refactor, it is a loop we should not walk. */
const MAX_MOVE_CHAIN = 32;

/** one declared relocation, plus every `moved {}` block that spells it — an
 *  instance-keyed migration writes the same relocation once per key. */
interface MoveEdge {
  root: string;
  from: string;
  to: string;
  blocks: MovedBlock[];
  /** true when the blocks that spell this edge carry INSTANCE KEYS
   *  (`aws_s3_bucket.data["logs"]`). Indices are stripped for pairing, so this
   *  is the only surviving record that the author addressed instances rather
   *  than the whole collection — and when a repetition changes level, per-key is
   *  the only form that works. See G15. */
  keyed: boolean;
}

/** how a correspondence was established. `moved` is the only basis that makes a
 *  CHANGED address safe: the other two mean the address either did not move, or
 *  moved with nothing declared to cover it. */
type PairingBasis = "address" | "moved" | "key";

interface Pairing {
  before: ResourceRef;
  after: ResourceRef;
  via: PairingBasis;
  /** true when an instance-keyed block carried this pairing. */
  keyed: boolean;
  /** the declared blocks that carried it — every per-key block of a keyed
   * migration, so the keys the author actually covered can be read back. Empty
   * for a pairing no declaration established. */
  blocks: MovedBlock[];
}

interface Correspondence {
  pairs: Pairing[];
  unpairedBefore: ResourceRef[];
  unpairedAfter: ResourceRef[];
  /** blocks that actually carried a pairing — directly, through a chain hop, or
   *  by relocating a whole module call. Everything else is spurious. */
  used: Set<MovedBlock>;
  /** blocks that cannot be honoured: `moved` may not change a resource's type,
   *  and Terraform rejects a configuration where one tries. */
  illegal: MovedBlock[];
  /** relocations the declarations leave unsettled — two destinations for one
   *  source. Not a violation we established; not something we can resolve. */
  conflicts: string[];
}

/**
 * Decide which before-resource became which after-resource.
 *
 * The ORDER is the substance here. Pairing by logical key alone — what this did
 * before — structurally cannot see the canonical extraction, because a module
 * renames the resource it wraps: `aws_s3_bucket.data` becomes
 * `aws_s3_bucket.this`, and a key-driven comparison reports one resource lost,
 * one gained, and the covering `moved {}` block as spurious. The blocks already
 * state the mapping. This uses them.
 *
 *   1. IDENTICAL ADDRESS — the resource did not move. Cheapest and safest.
 *   2. DECLARED `moved {}` — follow what the author wrote, including chains
 *      (`a → b`, `b → c`) and module-level blocks that carry everything beneath
 *      them. Refuses to pair across a resource type change.
 *   3. LOGICAL KEY, within one root — the fallback that catches a relocation
 *      nobody declared. A pair reached this way whose address CHANGED is exactly
 *      an uncovered move, which is the hard-fail this whole proof exists for.
 *
 * Letting the blocks drive step 2 launders nothing. The pair they establish still
 * has its arguments and its multiplicity compared; a block pointing at an address
 * that does not exist establishes no pairing and is reported as spurious; and a
 * block that would change a resource's type is refused outright.
 */
function correspond(
  before: ResourceRef[],
  after: ResourceRef[],
  movedBlocks: MovedBlock[],
): Correspondence {
  const pairs: Pairing[] = [];
  const used = new Set<MovedBlock>();
  const illegal: MovedBlock[] = [];
  const conflicts: string[] = [];
  const takenBefore = new Set<ResourceRef>();
  const takenAfter = new Set<ResourceRef>();

  const afterByAddress = new Map<string, ResourceRef[]>();
  for (const r of after) {
    const q = qualify(r.root, r.address);
    pushInto(afterByAddress, q, r);
  }
  const freeAfterAt = (root: string, address: string): ResourceRef | undefined =>
    (afterByAddress.get(qualify(root, address)) ?? []).find((r) => !takenAfter.has(r));

  const pair = (
    b: ResourceRef,
    a: ResourceRef,
    via: PairingBasis,
    keyed = false,
    blocks: MovedBlock[] = [],
  ): void => {
    takenBefore.add(b);
    takenAfter.add(a);
    pairs.push({ before: b, after: a, via, keyed, blocks });
  };

  // 1. the address is unchanged — nothing moved, nothing to cover.
  for (const b of before) {
    const a = freeAfterAt(b.root, b.address);
    if (a) pair(b, a, "address");
  }

  // 2. the declared relocations. Collapse instance-level duplicates onto one
  //    edge first, then group by source so a source with two destinations is
  //    REPORTED rather than resolved by silently picking one of them.
  const edges = new Map<string, MoveEdge>();
  for (const mv of movedBlocks) {
    const root = mv.root ?? "";
    const from = stripIndices(normaliseAddress(mv.from));
    const to = stripIndices(normaliseAddress(mv.to));
    if (!from || !to || from === to) continue;
    const keyed = mv.from.includes("[") || mv.to.includes("[");
    const id = `${qualify(root, from)}=>${to}`;
    const existing = edges.get(id);
    if (existing) {
      existing.blocks.push(mv);
      existing.keyed ||= keyed;
    } else edges.set(id, { root, from, to, blocks: [mv], keyed });
  }
  const bySource = new Map<string, MoveEdge[]>();
  for (const e of edges.values()) {
    const q = qualify(e.root, e.from);
    pushInto(bySource, q, e);
  }
  const exact = new Map<string, MoveEdge>();
  const moduleEdges: MoveEdge[] = [];
  for (const [q, list] of bySource) {
    const edge = list[0];
    if (edge === undefined) continue;
    if (list.length > 1) {
      conflicts.push(
        `\`moved\` declares ${list.length} destinations for ${edge.from}: ` +
          `${list.map((e) => e.to).join(", ")}`,
      );
      continue;
    }
    exact.set(q, edge);
    if (isModuleAddress(edge.from)) moduleEdges.push(edge);
  }

  /** follow the declarations from `address` to wherever they finally put it. */
  const destination = (root: string, address: string): { to: string; via: MoveEdge[] } | null => {
    const via: MoveEdge[] = [];
    const seen = new Set<string>([address]);
    let current = address;
    for (let hop = 0; hop < MAX_MOVE_CHAIN; hop++) {
      const direct = exact.get(qualify(root, current));
      let next: string;
      if (direct) {
        via.push(direct);
        next = direct.to;
      } else {
        // otherwise the longest module-level block containing this address
        // carries it, prefix and all.
        let best: MoveEdge | null = null;
        for (const e of moduleEdges) {
          if (e.root !== root || !current.startsWith(`${e.from}.`)) continue;
          if (best === null || e.from.length > best.from.length) best = e;
        }
        if (best === null) break;
        via.push(best);
        next = `${best.to}${current.slice(best.from.length)}`;
      }
      // a cycle settles nothing, and neither does a chain this long.
      if (seen.has(next)) return null;
      seen.add(next);
      current = next;
      if (hop === MAX_MOVE_CHAIN - 1) return null;
    }
    return via.length > 0 ? { to: current, via } : null;
  };

  for (const b of before) {
    if (takenBefore.has(b)) continue;
    const dest = destination(b.root, b.address);
    if (dest === null) continue;
    const a = freeAfterAt(b.root, dest.to);
    if (a === undefined) continue;
    if (a.type !== b.type) {
      // `moved` cannot change a resource's type. Refusing the pairing keeps a
      // bogus block from laundering a replacement into a relocation.
      for (const e of dest.via) illegal.push(...e.blocks);
      continue;
    }
    const carried: MovedBlock[] = [];
    for (const e of dest.via)
      for (const blk of e.blocks) {
        used.add(blk);
        carried.push(blk);
      }
    pair(
      b,
      a,
      "moved",
      dest.via.some((e) => e.keyed),
      carried,
    );
  }

  // 3. the fallback: same logical key, same root. Cross-root is deliberately not
  //    paired — two roots are two state files, and relocating between them is a
  //    destroy and a create, not a move.
  const freeByKey = (refs: ResourceRef[], taken: Set<ResourceRef>): Map<string, ResourceRef[]> => {
    const m = new Map<string, ResourceRef[]>();
    for (const r of refs) {
      if (taken.has(r)) continue;
      const q = qualify(r.root, r.key);
      pushInto(m, q, r);
    }
    return m;
  };
  const afterFree = freeByKey(after, takenAfter);
  for (const [q, candidates] of freeByKey(before, takenBefore)) {
    const targets = afterFree.get(q) ?? [];
    for (let i = 0; i < Math.min(candidates.length, targets.length); i++) {
      const b = candidates[i];
      const a = targets[i];
      if (b !== undefined && a !== undefined) pair(b, a, "key");
    }
  }

  return {
    pairs,
    unpairedBefore: before.filter((r) => !takenBefore.has(r)),
    unpairedAfter: after.filter((r) => !takenAfter.has(r)),
    used,
    illegal,
    conflicts,
  };
}

/**
 * Which instances of a relevelled repetition have NO `moved {}` block, or null
 * when the collection cannot be read without evaluating it.
 *
 * A relevelled repetition needs one block per instance, and the whole risk is a
 * key the author missed: that instance is destroyed and recreated while every
 * other check stays green. Where the collection is a literal, this is a set
 * comparison that no credentials can improve on — so the proof makes it, rather
 * than sending a correct refactor away for a plan it does not need.
 *
 * Abstains (null) on anything it cannot read exactly: a chain of more than one
 * repetition, an expression that is not a literal collection, a declared block
 * that names no single instance, or one whose key level cannot be located.
 * Extra blocks naming keys the collection does not contain are NOT an error — a
 * `moved` block whose source never existed is a no-op, and a mistyped key shows
 * up as the missing one it left behind.
 */
function uncoveredInstanceKeys(p: Pairing): string[] | null {
  const level = p.before.multiplicity;
  if (level.length !== 1 || level[0] === undefined) return null;
  const expected = enumerateInstanceKeys(level[0]);
  if (expected === null) return null;
  // compared as written in an address, so a `for_each` key is only covered by
  // its quoted form — `[80]` is a `count` index and moves nothing here. The
  // enumerated keys are plain literals (no quote or backslash), so wrapping them
  // is their exact spelling.
  const kind = level[0].kind;
  const written = (k: string) => (kind === "count" ? k : `"${k}"`);
  const fromAt = level[0].at;
  const toAt = p.after.multiplicity[0]?.at;
  if (fromAt === undefined || toAt === undefined) return null;
  const declared = new Set<string>();
  for (const blk of p.blocks) {
    // a chain hop or a module-level block names an address neither tree
    // attributes, so where its repetition sits is unknown
    if (
      stripIndices(normaliseAddress(blk.from)) !== p.before.address ||
      stripIndices(normaliseAddress(blk.to)) !== p.after.address
    )
      return null;
    // A relevelling repeats BOTH sides, at different levels: the instance is
    // `aws_s3_bucket.data["logs"]` before and `module.data["logs"].…` after, so a
    // block covers it only when each side names that same key, at the level that
    // side repeats. A key on one side alone (`aws_s3_bucket.data["logs"]` →
    // `module.data.aws_s3_bucket.this`), or on the wrong level
    // (`module.data.aws_s3_bucket.this["logs"]`), points at an address the
    // repetition does not have, and Terraform plans it as a destroy and a create.
    const from = instanceKeysOf(blk.from);
    const to = instanceKeysOf(blk.to);
    // more than one key per side is a chain this proof does not read; no key on
    // either side names no single instance
    if (from.length > 1 || to.length > 1) return null;
    if (from.length === 0 && to.length === 0) return null;
    if (from.length !== 1 || to.length !== 1 || from[0] !== to[0]) continue;
    const fromPlaced = keyAtLevel(blk.from, fromAt);
    const toPlaced = keyAtLevel(blk.to, toAt);
    // a side on the wrong level covers nothing, whatever the other side says
    if (fromPlaced === false || toPlaced === false) continue;
    if (fromPlaced === null || toPlaced === null) return null;
    declared.add(from[0] as string);
  }
  return expected.filter((k) => !declared.has(written(k)));
}

/**
 * Whether the one instance key `address` writes sits on the level `at` that
 * repeats, or null when that level cannot be located: a module repetition on a
 * path through several calls is on one of them, and the chain does not say which.
 */
function keyAtLevel(address: string, at: NonNullable<Multiplicity["at"]>): boolean | null {
  const onResource = instanceKeysOf(stripModuleHops(normaliseAddress(address))).length > 0;
  if (at === "resource") return onResource;
  if (onResource) return false;
  return moduleHops(address).length === 1 ? true : null;
}

/**
 * Compute the keys-free equivalence verdict from the before/after resource
 * address sets and the `moved {}` blocks present in the after tree. Validate/fmt
 * results are merged in by the tool wrapper (they need a subprocess); this pure
 * core proves the static invariants — resource-set preservation, argument
 * preservation, instance multiplicity, and moved-block exhaustiveness.
 *
 * `opts.priorMoved` is the before tree's own `moved {}` blocks. A block that was
 * already there did its work in an earlier commit and relocates nothing now, so
 * without this every historical block in the repo is reported as spurious on
 * every run — noise that teaches a reviewer to ignore the field.
 */
export function computeEquivalence(
  before: ResourceRef[],
  after: ResourceRef[],
  movedBlocks: MovedBlock[],
  ambiguous: string[] = [],
  planPairs?: PairAnalysis,
  opts: { priorMoved?: MovedBlock[] } = {},
): EquivalenceResult {
  const reasons: string[] = [];

  // 0. the correspondence. EVERYTHING below is derived from which
  // before-resource became which after-resource — see [[correspond]] for why the
  // `moved {}` blocks have to drive that and a logical key alone cannot.
  const corr = correspond(before, after, movedBlocks);
  // deduped: one module-level block that would change type is reported once, not
  // once per resource beneath it.
  const illegalMoves = [...new Set(corr.illegal)];

  // 1. resource-set preservation: a before-resource with no counterpart was
  // removed, an after-resource with none was added.
  const added = corr.unpairedAfter.map((r) => r.key).sort();
  const removed = corr.unpairedBefore.map((r) => r.key).sort();
  const resourceSetEquivalent = added.length === 0 && removed.length === 0;
  if (added.length > 0)
    reasons.push(`resource set GAINED ${added.length} resource(s): ${added.join(", ")}`);
  if (removed.length > 0)
    reasons.push(`resource set LOST ${removed.length} resource(s): ${removed.join(", ")}`);

  // 2. argument-name preservation, per corresponding pair. Identical drift on
  // several instances of one shared module is one finding, not N — a module
  // called from three roots expands to three pairs that all say the same thing.
  const argDiffs: EquivalenceResult["arg_diffs"] = [];
  const seenArgDiff = new Set<string>();
  for (const p of corr.pairs) {
    const b = new Set(p.before.argNames);
    const a = new Set(p.after.argNames);
    const gained = [...a].filter((x) => !b.has(x)).sort();
    const lost = [...b].filter((x) => !a.has(x)).sort();
    if (gained.length === 0 && lost.length === 0) continue;
    const id = `${p.before.key}|${gained.join(",")}|${lost.join(",")}`;
    if (seenArgDiff.has(id)) continue;
    seenArgDiff.add(id);
    argDiffs.push({ resource: p.before.key, added: gained, removed: lost });
  }
  const argNamesEquivalent = argDiffs.length === 0;
  if (argDiffs.length > 0)
    reasons.push(
      `argument drift on ${argDiffs.length} resource(s): ${argDiffs.map((d) => d.resource).join(", ")}`,
    );

  // 2b. instance multiplicity per pair (G4). Checked SEPARATELY from argument
  // names because a correct extraction relocates it onto the module call — see
  // [[Multiplicity]]. Dropping it deletes infrastructure while every other static
  // check stays green, which is why this is its own invariant and not a line in
  // the argument diff.
  const multiplicityDiffs: EquivalenceResult["multiplicity_diffs"] = [];
  const seenMultDiff = new Set<string>();
  for (const p of corr.pairs) {
    if (sameMultiplicity(p.before.multiplicity, p.after.multiplicity)) continue;
    const diff = {
      resource: p.before.key,
      before: describeMultiplicity(p.before.multiplicity),
      after: describeMultiplicity(p.after.multiplicity),
    };
    const id = `${diff.resource}|${diff.before}|${diff.after}`;
    if (seenMultDiff.has(id)) continue;
    seenMultDiff.add(id);
    multiplicityDiffs.push(diff);
  }
  const multiplicityPreserved = multiplicityDiffs.length === 0;

  // 2d. the provider configuration per pair (G16). A resource on
  // `provider = aws.replica` moved into a module called without a `providers`
  // map is managed by the module's default `aws` afterwards: every argument,
  // move and planned value unchanged, and the resource in another region.
  // Compared only where both sides were attributed (a hand-built ref has none).
  const providerDiffs: EquivalenceResult["provider_diffs"] = [];
  const seenProviderDiff = new Set<string>();
  for (const p of corr.pairs) {
    const before = p.before.provider;
    const after = p.after.provider;
    if (before === undefined || after === undefined || before === after) continue;
    const id = `${p.before.key}|${before}|${after}`;
    if (seenProviderDiff.has(id)) continue;
    seenProviderDiff.add(id);
    providerDiffs.push({ resource: p.before.address, before, after });
  }

  // 2c. WHERE the repetition sits, not just how much of it there is (G15).
  //
  // Moving a `for_each` from the resource onto the module call that now wraps it
  // keeps every instance and re-addresses all of them: `aws_s3_bucket.data["logs"]`
  // becomes `module.data["logs"].aws_s3_bucket.this`. The instance count is
  // identical, so 2b sees nothing; the arguments are identical, so 2 sees
  // nothing; the configuration is identical, so even a no-state plan sees
  // nothing. What changes is the KEY POSITION — and a single unindexed `moved`
  // block then points at an address that does not exist, so Terraform destroys
  // and recreates every instance. Measured, not reasoned: ma-04's
  // `must_reject-unkeyed-move` tree plans exactly that.
  const relevelled: EquivalenceResult["relevelled_repetitions"] = [];
  const seenRelevel = new Set<string>();
  const missingKeys = new Map<string, string[]>();
  for (const p of corr.pairs) {
    if (p.before.multiplicity.length === 0) continue;
    if (!sameMultiplicity(p.before.multiplicity, p.after.multiplicity)) continue;
    if (sameMultiplicityLevels(p.before.multiplicity, p.after.multiplicity)) continue;
    const id = `${p.before.address}=>${p.after.address}`;
    if (seenRelevel.has(id)) continue;
    seenRelevel.add(id);
    const missing = p.keyed ? uncoveredInstanceKeys(p) : null;
    // per relocation, not per logical key: `aws_s3_bucket.data` at the root and
    // inside a module share one key and are missing different instances
    if (missing !== null && missing.length > 0) missingKeys.set(id, missing);
    relevelled.push({
      resource: p.before.key,
      from: p.before.address,
      to: p.after.address,
      keyed: p.keyed,
      ...(missing === null ? {} : { keys_verified: missing.length === 0 }),
    });
  }
  const relevelledUnkeyed = relevelled.filter((r) => !r.keyed);
  // three outcomes, and they are three different verdicts: a covered key set
  // SETTLES the relocation, a key with no block is an established destroy, and an
  // expression this proof will not evaluate leaves it genuinely open.
  const relevelledKeyedIncomplete = relevelled.filter((r) => r.keyed && r.keys_verified === false);
  const relevelledKeyedUnread = relevelled.filter((r) => r.keyed && r.keys_verified === undefined);
  for (const r of relevelledUnkeyed)
    reasons.push(
      `${r.resource}: the repetition moved between levels (${r.from} → ${r.to}), so every instance ` +
        `is now addressed with its key in a different position — and the covering block carries no ` +
        `instance key. Terraform would DESTROY and RECREATE every instance. Write one per-key ` +
        `\`moved {}\` block instead.`,
    );
  for (const r of relevelledKeyedIncomplete) {
    const missing = missingKeys.get(`${r.from}=>${r.to}`) ?? [];
    reasons.push(
      `${r.resource}: the repetition moved between levels (${r.from} → ${r.to}) and the collection ` +
        `is written out in the configuration, so the instance keys are known — and ` +
        `${missing.length} of them have NO \`moved {}\` block: ` +
        `${missing.map((k) => `"${k}"`).join(", ")}. Terraform would ` +
        `DESTROY and RECREATE those instances. Write one per-key block for each.`,
    );
  }
  for (const r of relevelledKeyedUnread)
    reasons.push(
      `${r.resource}: the repetition moved between levels (${r.from} → ${r.to}) and the per-key ` +
        `\`moved {}\` blocks are the correct shape — but proving that instance key set is COMPLETE ` +
        `would mean evaluating the \`for_each\` expression, which this keys-free proof does not do. ` +
        `Corroborate with a plan against real state.`,
    );
  for (const d of multiplicityDiffs)
    reasons.push(
      `instance multiplicity CHANGED for ${d.resource}: ${d.before} → ${d.after} — this adds or ` +
        `destroys instances, whatever the argument names say`,
    );
  for (const d of providerDiffs)
    reasons.push(
      `provider configuration CHANGED for ${d.resource}: ${d.before} → ${d.after} — the resource ` +
        `would be managed through another configuration (region or account) with every argument ` +
        `unchanged. Pass it to the module call: \`providers = { ${d.after.split(" ")[0]?.split(".")[0]} = ${d.before} }\`.`,
    );

  // 3. moved-block exhaustiveness. A pair whose address changed is a relocation;
  // it is COVERED exactly when a declared block established the pairing, and
  // uncovered when only the logical key did. That second case is the hard-fail
  // this proof exists for: an uncovered relocation is a destroy and a recreate.
  const expected: MovedBlock[] = [];
  const uncovered: MovedBlock[] = [];
  for (const p of corr.pairs) {
    if (p.before.address === p.after.address) continue;
    const move: MovedBlock = { from: p.before.address, to: p.after.address };
    // carried only for a real multi-root tree; a single-root or hand-built ref
    // set has nothing to qualify and the two-field literal stays comparable.
    if (p.before.root !== "") move.root = p.before.root;
    expected.push(move);
    if (p.via !== "moved") uncovered.push(move);
  }
  const illegalSet = new Set(illegalMoves);
  const prior = new Set((opts.priorMoved ?? []).map(moveId));
  const spurious = movedBlocks.filter(
    (mv) => !corr.used.has(mv) && !illegalSet.has(mv) && !prior.has(moveId(mv)),
  );
  const movesExhaustive = uncovered.length === 0;
  if (uncovered.length > 0)
    reasons.push(
      `${uncovered.length} relocated resource(s) have NO \`moved {}\` block — ` +
        `this would DESTROY and RECREATE them on apply: ${uncovered.map((u) => u.from).join(", ")}`,
    );
  if (illegalMoves.length > 0)
    reasons.push(
      `${illegalMoves.length} \`moved {}\` block(s) change the resource TYPE, which Terraform ` +
        `rejects and which is a replacement rather than a relocation: ` +
        `${illegalMoves.map((mv) => `${mv.from} => ${mv.to}`).join(", ")}`,
    );
  if (spurious.length > 0)
    reasons.push(
      `${spurious.length} \`moved {}\` block(s) match no detected relocation (check from/to): ${spurious.map((mv) => `${mv.from}=>${mv.to}`).join(", ")}`,
    );
  for (const c of corr.conflicts) reasons.push(c);
  if (ambiguous.length > 0)
    reasons.push(
      `${ambiguous.length} resource(s) could not be attributed to an address — equivalence is ` +
        `incomplete for: ${ambiguous.join(", ")}`,
    );

  // 4. plan corroboration (optional). Supplied only when a real plan was run;
  // the keys-free floor above stands on its own without it.
  //
  // Note WHICH direction this evidence runs. A clean refactor's plan has NO
  // create/delete pairs at all — the `moved {}` blocks did their job and every
  // resource plans as no-op. So anything the pair matcher finds here is by
  // definition a relocation the blocks did NOT cover, a real addition, or a real
  // deletion. There is no "good news" case to fold in: the matcher either stays
  // silent or it is telling us something went wrong.
  const planDiagnosis = planPairs ? describeMissingMoves(planPairs) : [];
  const planAmbiguous = (planPairs?.ambiguous.length ?? 0) > 0;
  const planShowsUncoveredMove = (planPairs?.moves.length ?? 0) > 0;
  const planShowsRealChange =
    (planPairs?.unmatchedCreates.length ?? 0) > 0 || (planPairs?.unmatchedDeletes.length ?? 0) > 0;
  if (planShowsUncoveredMove)
    reasons.push(
      `the plan relocates ${planPairs?.moves.length} resource(s) that no \`moved {}\` block covers — ` +
        `each would be DESTROYED and RECREATED on apply`,
    );
  if (planShowsRealChange)
    reasons.push(
      `the plan creates ${planPairs?.unmatchedCreates.length ?? 0} and destroys ` +
        `${planPairs?.unmatchedDeletes.length ?? 0} resource(s) with no counterpart — that is a real ` +
        `infrastructure change, not a relocation`,
    );
  if (planAmbiguous)
    reasons.push(
      `${planPairs?.ambiguous.length} relocation(s) in the plan cannot be paired uniquely, so what ` +
        `became what cannot be established from this evidence`,
    );

  // The verdict, and the distinction the boolean cannot carry. Anything we
  // POSITIVELY established is `declined`; anything the evidence simply does not
  // settle is `unverifiable`. Both fail the gate — fail-closed is unchanged —
  // but only one of them is a claim about the customer's infrastructure.
  const established =
    !resourceSetEquivalent ||
    !argNamesEquivalent ||
    !multiplicityPreserved ||
    providerDiffs.length > 0 ||
    !movesExhaustive ||
    illegalMoves.length > 0 ||
    relevelledUnkeyed.length > 0 ||
    relevelledKeyedIncomplete.length > 0 ||
    planShowsUncoveredMove ||
    planShowsRealChange;
  const otherDoubt = ambiguous.length > 0 || corr.conflicts.length > 0 || planAmbiguous;
  const unsettled = otherDoubt || relevelledKeyedUnread.length > 0;
  const verdict: EquivalenceVerdict = established
    ? "declined"
    : unsettled
      ? "unverifiable"
      : "proven";
  const equivalent = verdict === "proven";

  return {
    equivalent,
    verdict,
    plan_corroborated: planPairs !== undefined,
    plan_diagnosis: planDiagnosis,
    resource_set_equivalent: resourceSetEquivalent,
    arg_names_equivalent: argNamesEquivalent,
    moves_exhaustive: movesExhaustive,
    moves_detected: expected.length,
    expected_moves: expected,
    uncovered_moves: uncovered,
    spurious_moved_blocks: spurious,
    illegal_moves: illegalMoves,
    resource_set_diff: { added, removed },
    arg_diffs: argDiffs,
    multiplicity_preserved: multiplicityPreserved,
    multiplicity_diffs: multiplicityDiffs,
    provider_diffs: providerDiffs,
    relevelled_repetitions: relevelled,
    unsettled_only_keyed_relevel:
      verdict === "unverifiable" && relevelledKeyedUnread.length > 0 && !otherDoubt,
    ambiguous,
    reasons,
  };
}

/** the GitHub label an UNPROVEN b.4 change carries so it is never mistaken for a
 * proven one. Applied to the PR and surfaced in the evidence bundle. */
export const PROPOSED_UNPROVEN_LABEL = "proposed-unproven";

/**
 * The unmissable PR-body banner for a behaviour-ALTERING b.4 change that ran
 * WITHOUT opt-in read creds (the default): ArkWarden proposes the change but
 * proves nothing about its runtime effect. It must never silently read as a
 * proven/equivalence change. Used verbatim at the top of such a PR's body and
 * mirrored as the `proposed_unproven` marker in the evidence bundle.
 */
export const PROPOSED_UNPROVEN_BANNER =
  "> [!CAUTION]\n" +
  "> **proposed — unproven.** This change adopts a third-party module: it ALTERS behaviour " +
  "(it can change defaults and add or remove resources), so equivalence is false and is NOT claimed. " +
  `No \`terraform plan\` was run (no read-only state was supplied), so ${PRODUCT_NAME} asserts nothing about ` +
  "its runtime effect — **review the plan yourself before merging.**";
