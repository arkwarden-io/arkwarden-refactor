/**
 * Plan-pair analysis — the attribute-level half of the equivalence proof.
 *
 * A PORT, not a dependency. The algorithm is `busser/tfautomv`'s (Apache-2.0):
 * take a plan's create/delete pairs, compare their attributes, and where exactly
 * one create matches exactly one delete, that pair is the same resource under a
 * new address. tfautomv uses that to WRITE `moved {}` blocks. We do not — the
 * keys-free static derivation in [[refactor]] already authors them, without a
 * plan and without credentials, and that is the property the whole product rests
 * on. What we take the matcher for is the three things static analysis cannot do:
 *
 *   1. **Diagnosis.** When the after-tree's plan is NOT empty, we have a set of
 *      creates and deletes and no explanation. The matcher turns "plan not
 *      empty" into "you are missing `moved { from = X to = Y }`".
 *   2. **Attribute fidelity (G2).** `computeEquivalence` compares argument
 *      NAMES. This compares VALUES, which is what catches silent config loss —
 *      the failure mode that makes an inherited-estate refactor dangerous.
 *   3. **`Unverifiable` (G3).** Attributes not known until apply cannot be
 *      compared at all. tfautomv treats an unknown as a mismatch and moves on;
 *      for us that would be a false claim in a signed artefact, so unknowns are
 *      tracked and surfaced as doubt.
 *
 * WHERE WE DELIBERATELY DIVERGE FROM tfautomv. Its ambiguity behaviour is
 * "if tfautomv finds multiple matches for the same resource, it doesn't take any
 * risks and does nothing" — it declines and hands the problem back to a human
 * who is watching. Nothing is watching us, so declining silently is not
 * available: an ambiguous pair is recorded as ambiguous and must reach the
 * verdict. Guessing is the one thing we cannot do — moving the wrong resource
 * produces a plan that still looks clean, which is precisely the positional
 * subnet-index failure the module research flagged.
 *
 * Pure: JSON structures in, structures out. No subprocess, no filesystem, no
 * network. The plan file is supplied by the caller.
 */

import type { PlanResourceChange } from "#app/mcp/terraform/plan";

// --- ignore rules ------------------------------------------------------------

/**
 * Providers legitimately transform values between what you write and what they
 * store, so two records of the same resource can differ in an attribute without
 * being different resources. tfautomv exposes this as a CLI flag; we take it as
 * config, so a rule is reviewable in the repo and suppressible like everything
 * else rather than living in someone's shell history.
 *
 * Syntax is tfautomv's, unchanged, so its documentation applies verbatim:
 *   `<KIND>:<RESOURCE TYPE>:<ATTRIBUTE PATH>[:<KIND ARGUMENT>]`
 * Nested attributes join with dots (`parent_obj.child_field`, `parent_list.0`).
 */
export type IgnoreKind = "everything" | "whitespace" | "prefix";

export interface IgnoreRule {
  kind: IgnoreKind;
  /** resource type the rule applies to, or `*` for every type. */
  resourceType: string;
  /** dotted attribute path. */
  attribute: string;
  /** the prefix to strip, for `kind: "prefix"`. */
  argument?: string;
}

const IGNORE_KINDS: ReadonlySet<string> = new Set(["everything", "whitespace", "prefix"]);

/** Parse one rule. Returns null for anything malformed — an unparseable rule is
 * dropped rather than guessed at, because a rule that silently means something
 * other than what was written would suppress a real difference. */
export function parseIgnoreRule(raw: string): IgnoreRule | null {
  const parts = raw.split(":");
  if (parts.length < 3) return null;
  const [kind, resourceType, attribute, ...rest] = parts;
  if (kind === undefined || !IGNORE_KINDS.has(kind)) return null;
  if (!resourceType || !attribute) return null;
  const argument = rest.length > 0 ? rest.join(":") : undefined;
  if (kind === "prefix" && argument === undefined) return null;
  const rule: IgnoreRule = { kind: kind as IgnoreKind, resourceType, attribute };
  // assigned rather than spread: `exactOptionalPropertyTypes` treats an explicit
  // `undefined` as different from an absent key.
  if (argument !== undefined) rule.argument = argument;
  return rule;
}

/** true when `rule` covers this resource type + attribute path. */
function ruleApplies(rule: IgnoreRule, type: string, path: string): boolean {
  if (rule.resourceType !== "*" && rule.resourceType !== type) return false;
  return rule.attribute === path;
}

/** Apply the matching ignore rules to a pair of values. Returns true when the
 * difference should be treated as no difference. */
function ignored(rules: IgnoreRule[], type: string, path: string, a: unknown, b: unknown): boolean {
  for (const rule of rules) {
    if (!ruleApplies(rule, type, path)) continue;
    if (rule.kind === "everything") return true;
    if (typeof a !== "string" || typeof b !== "string") continue;
    if (rule.kind === "whitespace" && a.replace(/\s+/g, "") === b.replace(/\s+/g, "")) return true;
    if (rule.kind === "prefix" && rule.argument !== undefined) {
      const strip = (s: string) =>
        s.startsWith(rule.argument!) ? s.slice(rule.argument!.length) : s;
      if (strip(a) === strip(b)) return true;
    }
  }
  return false;
}

// --- attribute flattening and unknown tracking -------------------------------

/**
 * Flatten a plan's attribute map to `dotted.path -> leaf value`. Arrays descend
 * by index, objects by key, and an EMPTY array or object is itself a leaf — so
 * `[] ` against `["x"]` reads as a difference rather than as two absences.
 */
export function flattenAttributes(value: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      if (node.length === 0) {
        out.set(path, node);
        return;
      }
      for (const [i, v] of node.entries()) walk(v, path === "" ? String(i) : `${path}.${i}`);
      return;
    }
    if (typeof node === "object" && node !== null) {
      const entries = Object.entries(node);
      if (entries.length === 0) {
        out.set(path, node);
        return;
      }
      for (const [k, v] of entries) walk(v, path === "" ? k : `${path}.${k}`);
      return;
    }
    out.set(path, node);
  };
  walk(value, prefix);
  return out;
}

/**
 * Collect the paths Terraform marked as not-known-until-apply. `after_unknown`
 * mirrors `after` with `true` at each unknown node; a `true` on a CONTAINER
 * means everything beneath it is unknown, so callers must test prefixes too
 * (see `isUnknownPath`).
 */
export function unknownPaths(afterUnknown: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (node: unknown, path: string): void => {
    if (node === true) {
      out.add(path);
      return;
    }
    if (Array.isArray(node)) {
      for (const [i, v] of node.entries()) walk(v, path === "" ? String(i) : `${path}.${i}`);
      return;
    }
    if (typeof node === "object" && node !== null) {
      for (const [k, v] of Object.entries(node)) walk(v, path === "" ? k : `${path}.${k}`);
    }
  };
  walk(afterUnknown, "");
  return out;
}

/** true when `path`, or any ancestor of it, is unknown. */
export function isUnknownPath(unknown: Set<string>, path: string): boolean {
  if (unknown.has(path)) return true;
  let i = path.lastIndexOf(".");
  while (i > 0) {
    if (unknown.has(path.slice(0, i))) return true;
    i = path.lastIndexOf(".", i - 1);
  }
  return false;
}

/** structural equality over JSON values (the only shapes a plan contains). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

// --- pair comparison ---------------------------------------------------------

export type AttributeVerdict = "equal" | "differs" | "unknown";

export interface PairComparison {
  /** address of the resource the plan would delete. */
  deleted: string;
  /** address of the resource the plan would create. */
  created: string;
  type: string;
  /** attribute paths whose values are not the same. Non-empty ⇒ not a match. */
  differs: string[];
  /** attribute paths that could not be compared because the planned value is
   * not known until apply. These do not prevent a match — they qualify it. */
  unknown: string[];
  /** count of attributes compared and found equal. */
  equal: number;
  /** true when nothing differs. NOT the same as "certainly the same resource":
   * read `unknown` alongside it. */
  matches: boolean;
}

/**
 * Compare one delete against one create, attribute by attribute.
 *
 * The unknown handling is the part that matters. A resource being created has
 * no `id` or `arn` yet, so those are unknown in `after` while `before` (read
 * from state) has real values for them. Classify those as `differs` and every
 * pair fails; classify them as `equal` and you have asserted something you did
 * not check. They are `unknown`, and the caller decides what doubt means.
 */
export function comparePair(
  deleted: PlanResourceChange,
  created: PlanResourceChange,
  rules: IgnoreRule[] = [],
): PairComparison {
  const before = flattenAttributes(deleted.before ?? {});
  const after = flattenAttributes(created.after ?? {});
  const unknown = unknownPaths(created.afterUnknown);
  const differs: string[] = [];
  const unknownAttrs: string[] = [];
  let equal = 0;

  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (isUnknownPath(unknown, path)) {
      unknownAttrs.push(path);
      continue;
    }
    const a = before.get(path);
    const b = after.get(path);
    if (deepEqual(a, b)) {
      equal++;
      continue;
    }
    // null and absent mean the same thing in a plan's attribute map.
    if ((a === undefined || a === null) && (b === undefined || b === null)) {
      equal++;
      continue;
    }
    if (ignored(rules, created.type, path, a, b)) {
      equal++;
      continue;
    }
    differs.push(path);
  }

  differs.sort();
  unknownAttrs.sort();
  return {
    deleted: deleted.address,
    created: created.address,
    type: created.type,
    differs,
    unknown: unknownAttrs,
    equal,
    matches: differs.length === 0,
  };
}

// --- matching ----------------------------------------------------------------

export interface DerivedMove {
  from: string;
  to: string;
  /** attributes that could not be compared. Non-empty means the move is the
   * best available reading of the plan, not a proven fact. */
  unknownAttributes: string[];
}

export interface AmbiguousPair {
  address: string;
  candidates: string[];
  reason: string;
}

export interface PairAnalysis {
  /** unambiguous relocations the plan implies. */
  moves: DerivedMove[];
  /** relocations that could not be resolved to exactly one counterpart. */
  ambiguous: AmbiguousPair[];
  /** creates with no matching delete — genuinely new infrastructure. */
  unmatchedCreates: string[];
  /** deletes with no matching create — genuinely removed infrastructure. */
  unmatchedDeletes: string[];
}

/**
 * Derive the move set a plan implies.
 *
 * Only PURE creates (`["create"]`) and PURE deletes (`["delete"]`) participate.
 * A replace (`["delete","create"]` / `["create","delete"]`) is the same address
 * being rebuilt, which is a different event from a relocation and must not be
 * laundered into one. Data sources never participate: they are reads.
 *
 * Types are never crossed. Terraform cannot `moved {}` across a resource type
 * change — the AVM `azapi_resource` case and the security-group v6 rewrite both
 * hit this — so a cross-type pair is not a move no matter how alike it looks.
 *
 * A pair is accepted only on MUTUAL uniqueness: this delete matches exactly one
 * create AND that create matches exactly one delete. One-directional uniqueness
 * is not enough — two identical resources collapsing onto one candidate is the
 * ambiguous case, and it is reported, never resolved by picking.
 */
export function analysePlanPairs(
  changes: PlanResourceChange[],
  rules: IgnoreRule[] = [],
): PairAnalysis {
  const isPure = (rc: PlanResourceChange, action: string) =>
    rc.mode === "managed" && rc.actions.length === 1 && rc.actions[0] === action;
  const creates = changes.filter((rc) => isPure(rc, "create"));
  const deletes = changes.filter((rc) => isPure(rc, "delete"));

  // candidate creates per delete, restricted to the same resource type.
  const matchesFor = new Map<string, PairComparison[]>();
  for (const d of deletes) {
    const hits: PairComparison[] = [];
    for (const c of creates) {
      if (c.type !== d.type) continue;
      const cmp = comparePair(d, c, rules);
      if (cmp.matches) hits.push(cmp);
    }
    matchesFor.set(d.address, hits);
  }

  // how many deletes claim each create — the second half of mutual uniqueness.
  const claimsPerCreate = new Map<string, string[]>();
  for (const [deleteAddr, hits] of matchesFor) {
    for (const h of hits) {
      const list = claimsPerCreate.get(h.created) ?? [];
      list.push(deleteAddr);
      claimsPerCreate.set(h.created, list);
    }
  }

  const moves: DerivedMove[] = [];
  const ambiguous: AmbiguousPair[] = [];
  const consumedCreates = new Set<string>();

  for (const d of deletes) {
    const hits = matchesFor.get(d.address) ?? [];
    if (hits.length === 0) continue;
    if (hits.length > 1) {
      ambiguous.push({
        address: d.address,
        candidates: hits.map((h) => h.created).sort(),
        reason:
          `${hits.length} planned resources of type ${d.type} are attribute-identical to it, so which ` +
          `one it became cannot be determined from the plan. Moving the wrong one would still produce a ` +
          `clean plan, so this is reported rather than guessed.`,
      });
      continue;
    }
    const only = hits[0];
    if (only === undefined) continue;
    const claimants = claimsPerCreate.get(only.created) ?? [];
    if (claimants.length > 1) {
      ambiguous.push({
        address: d.address,
        candidates: [only.created],
        reason:
          `${claimants.length} resources being destroyed (${claimants.sort().join(", ")}) are all ` +
          `attribute-identical to ${only.created}, so the pairing is not unique.`,
      });
      continue;
    }
    moves.push({ from: d.address, to: only.created, unknownAttributes: only.unknown });
    consumedCreates.add(only.created);
  }

  const ambiguousDeletes = new Set(ambiguous.map((a) => a.address));
  const unmatchedDeletes = deletes
    .map((d) => d.address)
    .filter((a) => !moves.some((m) => m.from === a) && !ambiguousDeletes.has(a))
    .sort();
  const unmatchedCreates = creates
    .map((c) => c.address)
    .filter((a) => !consumedCreates.has(a))
    .sort();

  moves.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  ambiguous.sort((a, b) => a.address.localeCompare(b.address));
  return { moves, ambiguous, unmatchedCreates, unmatchedDeletes };
}

/**
 * Turn the analysis into the sentence a reviewer needs when a refactor's plan
 * came back non-empty. This is the whole point of the port: without it the
 * failure is "the plan was not empty" and someone has to work out why.
 */
export function describeMissingMoves(analysis: PairAnalysis): string[] {
  const out: string[] = [];
  for (const m of analysis.moves) {
    const caveat =
      m.unknownAttributes.length > 0
        ? ` (${m.unknownAttributes.length} attribute(s) not known until apply, so this reading is not proven)`
        : "";
    out.push(`missing \`moved { from = ${m.from}  to = ${m.to} }\`${caveat}`);
  }
  for (const a of analysis.ambiguous) {
    out.push(`ambiguous relocation for ${a.address}: ${a.reason}`);
  }
  for (const a of analysis.unmatchedDeletes) {
    out.push(
      `${a} is destroyed with no matching replacement — this is a real deletion, not a move`,
    );
  }
  for (const a of analysis.unmatchedCreates) {
    out.push(
      `${a} is created with no matching predecessor — this is new infrastructure, not a move`,
    );
  }
  return out;
}
