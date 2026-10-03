/**
 * Duplication consolidation: the same resource shape declared in several
 * root modules, collapsed to ONE parameterised module those roots all call.
 *
 * THE READING THAT SHIPS. "Consolidate to a single parameterised module with
 * per-environment inputs" is one module DEFINITION and N call sites — one per
 * root, each passing its own values. It is emphatically NOT merging N roots
 * into one root with `for_each` over environments: two roots are two state
 * files, relocating between them is a destroy and a create, and
 * [[computeEquivalence]]'s `correspond` refuses to pair across roots for
 * exactly that reason. Under the reading here, each root's change is
 * `aws_s3_bucket.logs` → `module.logging.aws_s3_bucket.logs` — an ordinary
 * `moved {}` block, and the existing per-root proof covers all N in one pass.
 *
 * WHY THIS IS A SIBLING OF [[moduleExtraction]] RATHER THAN PART OF IT. That
 * module's unit is a cluster in ONE FILE matched against a module that already
 * exists, ranked by overlap with a stated `selection_reason`. Here there is no
 * candidate to rank and the unit spans directories, so its vocabulary would
 * have to be bent to fit. [[repeatedLiteral]] made the same call in the
 * opposite direction — it refuses to hoist a literal across roots and says why:
 * "hoisting across roots needs a shared module or a variable, which is a
 * different and much larger suggestion than this rule is entitled to make."
 * This module is that larger suggestion, standing beside it.
 *
 * WHAT IT REFUSES, AND WHY REFUSING IS THE FEATURE. The engine proposes a
 * consolidation only when the shapes are EXACTLY the same; anything less is
 * reported as a near-group and never proposed. That is not timidity, it is the
 * only safe reading of what the proof can see:
 *
 *   - `provider`, `depends_on`, `lifecycle`, `provisioner` and `connection` are
 *     META_ARGUMENTS — excluded from `argNames`, absent from `ResourceRef`, and
 *     therefore invisible to `computeEquivalence`. A `prevent_destroy` that
 *     exists only in prod would be dropped by a "common subset" consolidation
 *     with `equivalent: true`, a clean `validate` AND a clean plan. Nothing
 *     downstream could catch it, so the shape key carries them and v1 declines
 *     any resource that has one.
 *   - `count`/`for_each` never reach `argNames` either, so differing
 *     multiplicity would pass a name-only comparison — and the correct fix
 *     (`count = var.n`) is declined anyway, because `sameMultiplicity` compares
 *     the expression as text. Multiplicity is part of the key, so those dirs
 *     simply never group.
 *
 * MODULE CALLS IN THE SHAPE. A root's call of a LOCAL module that the
 * cluster's resources read is part of the stack as much as they are, so it can
 * join the cluster: the proposed module then wraps the call (`module.data` → `module.<new>.module.data`, one
 * `moved {}` block) and a reference into it stays inside the module instead of
 * crossing the boundary as an input. Only calls the proof can follow make it
 * in — a local source, no `count`/`for_each`/`providers`/`depends_on` — and a
 * cluster that wraps calls is only the WIDER offer: when it cannot be
 * proposed, the same roots are still considered without their calls.
 *
 * Pure: an already-read tree in, structure out. No filesystem, no subprocess.
 */

import { posix } from "node:path";
import { classifyRootDirs, detectEnvironmentTwins, groupFilesByDir } from "#app/mcp/roots";
import { parseBlocks, topLevelEntries } from "#app/mcp/terraform/hcl";
import { localSourceFrom } from "#app/mcp/terraform/localModules";
import { generateMovedBlocks, type MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import { type Multiplicity, parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";
import type { SourceFile } from "#app/mcp/terraform/tree";

// --- reading a member's resources -------------------------------------------

/**
 * The five meta-arguments the equivalence proof cannot see.
 *
 * `count`/`for_each` are meta-arguments too but ARE modelled (as
 * `Multiplicity`), so they belong in the shape key rather than here. These five
 * are modelled nowhere: a resource carrying one is declined outright.
 */
const INVISIBLE_META: ReadonlySet<string> = new Set([
  "provider",
  "depends_on",
  "lifecycle",
  "provisioner",
  "connection",
]);

/** the two meta-arguments that ARE modelled, as `Multiplicity`. They are part of
 *  the shape key, so members only ever reach the delta step already agreeing on
 *  them; letting them through as ordinary arguments as well would propose
 *  `s3_bucket_count` as a module variable, or copy a literal `count` into the
 *  module body, for a repetition the key already settled. */
const MODELLED_META: ReadonlySet<string> = new Set(["count", "for_each"]);

/** expressions whose meaning is scoped to the ROOT that writes them. Identical
 *  text in two roots does NOT mean an identical value — `var.bucket_name`
 *  resolves per root — so these become module variables even when they match.
 *  The lookbehind keeps `aws_s3_bucket.data.id` and `module.data.x` from reading
 *  as a data source. `module.` is judged per cluster — see [[isRootScoped]]. */
const ROOT_SCOPED = /(?<![\w.-])(?:var|local|data|terraform)\./;
const MODULE_REF = /(?<![\w.-])module\.([A-Za-z_][\w-]*)/g;

/** a module call that cannot join a cluster: the proof does not follow a
 *  relocated call's repetition or provider mapping, and `depends_on` is as
 *  invisible on a call as on a resource. */
const CALL_META: ReadonlySet<string> = new Set(["count", "for_each", "providers", "depends_on"]);

/** expressions that cannot survive relocation into a module at all. `path.module`
 *  resolves to the directory the code LIVES in, so moving the code changes its
 *  value; `each`/`count` belong to a repetition that would now sit at a
 *  different level. */
const UNMOVABLE_EXPR = /\b(?:path\.module|each\.|count\.index)/;

/** whitespace-normalised comparison text. Two spellings of one value read as
 *  equal; two different values never do. Never evaluated — the house rule. */
function normaliseValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * Codepoint order, for the addresses and paths this module sorts.
 *
 * Deliberately NOT `localeCompare` — not even the "en"-pinned form the ranking
 * comparators use. Locale collation demotes punctuation, so
 * `aws_s3_bucket.logs` sorts AFTER `aws_s3_bucket_versioning.logs`, which reads
 * as a bug in the output. Codepoint order is just as stable across hosts (no
 * ICU involved) and is the order a reader expects of `type.name` addresses.
 */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface MemberResource {
  type: string;
  name: string;
  /** equivalence-aligned: taken from `parseResourcesWithArgs`, the same reading
   *  `computeEquivalence` compares, so detection and proof cannot disagree. */
  argNames: string[];
  multiplicity: Multiplicity | null;
  /** argument name → its raw text, whitespace-normalised. NESTED BLOCKS are in
   *  here too, as their body text: a `versioning_configuration { … }` that
   *  differs between members is exactly as much of a difference as an attribute
   *  that does, and reading only attributes would have made it invisible. What
   *  the two cannot share is the REMEDY — see [[classifyEntry]]. */
  values: Map<string, { kind: "attribute" | "block"; text: string }>;
  /** the invisible meta-arguments this resource carries, if any. */
  invisibleMeta: string[];
  /** attributes whose value did not parse to a close — a truncated file. */
  unreadable: string[];
  /** set on a module CALL (`type` is `module`): the repo-relative directory its
   *  local source resolves to. Part of the shape key — two calls of different
   *  modules are not the same shape, whatever their inputs. */
  call?: { dir: string };
}

/** Read one directory's resources, values included. */
function readResources(files: readonly SourceFile[]): MemberResource[] {
  const out: MemberResource[] = [];
  for (const file of files) {
    // argNames + multiplicity from the equivalence-aligned reader...
    const byKey = new Map(
      parseResourcesWithArgs(file.hcl).map((r) => [`${r.type}.${r.name}`, r] as const),
    );
    // ...values and meta presence from the entries walker, which reads a
    // multi-line value whole.
    for (const block of parseBlocks(file.hcl, ["resource"])) {
      const [type, name] = block.labels;
      if (!type || !name) continue;
      const canonical = byKey.get(`${type}.${name}`);
      if (!canonical) continue;
      const values = new Map<string, { kind: "attribute" | "block"; text: string }>();
      const invisibleMeta: string[] = [];
      const unreadable: string[] = [];
      for (const entry of topLevelEntries(block.body)) {
        if (INVISIBLE_META.has(entry.name)) {
          invisibleMeta.push(entry.name);
          continue;
        }
        if (MODELLED_META.has(entry.name)) continue;
        // a `dynamic` block generates nested blocks, so it is judged like one:
        // carried verbatim when every member writes it alike and it reads
        // nothing the root keeps, refused otherwise. Skipping it let two roots
        // whose blocks differed — tcp in one, udp in the other — share one body.
        if (entry.kind === "dynamic") {
          const bodies = parseBlocks(block.body, ["dynamic"])
            .filter((d) => d.labels[0] === entry.name)
            .map((d) => normaliseValue(d.body));
          values.set(`dynamic "${entry.name}"`, { kind: "block", text: bodies.join("\n") });
          continue;
        }
        if (entry.value === null) continue;
        if (!entry.complete) {
          unreadable.push(entry.name);
          continue;
        }
        values.set(entry.name, {
          kind: entry.kind === "block" ? "block" : "attribute",
          text: normaliseValue(entry.value),
        });
      }
      out.push({
        type,
        name,
        argNames: canonical.argNames,
        multiplicity: canonical.multiplicity,
        values,
        invisibleMeta: invisibleMeta.sort(),
        unreadable: unreadable.sort(),
      });
    }
  }
  return out.sort((a, b) => byText(`${a.type}.${a.name}`, `${b.type}.${b.name}`));
}

/**
 * Read one root directory's module calls that may join a cluster: a local
 * source inside the repository and none of [[CALL_META]]. Any other call stays
 * where it is, exactly as before calls could join — a reference into it crosses
 * the new module's boundary as an input.
 */
function readModuleCalls(dir: string, files: readonly SourceFile[]): MemberResource[] {
  const out: MemberResource[] = [];
  for (const file of files) {
    for (const block of parseBlocks(file.hcl, ["module"])) {
      const [name] = block.labels;
      if (!name) continue;
      const entries = topLevelEntries(block.body);
      if (entries.some((e) => CALL_META.has(e.name))) continue;
      const source = entries.find((e) => e.name === "source")?.value?.trim() ?? "";
      const local = /^"(\.\.?\/[^"$]*)"$/.exec(source)?.[1];
      if (!local) continue;
      const target = posix.normalize(posix.join(dir || ".", local)).replace(/\/$/, "");
      if (target === ".." || target.startsWith("../")) continue;
      const values = new Map<string, { kind: "attribute" | "block"; text: string }>();
      const unreadable: string[] = [];
      for (const entry of entries) {
        if (entry.name === "source" || entry.value === null) continue;
        if (!entry.complete) {
          unreadable.push(entry.name);
          continue;
        }
        values.set(entry.name, {
          kind: entry.kind === "block" ? "block" : "attribute",
          text: normaliseValue(entry.value),
        });
      }
      out.push({
        type: "module",
        name,
        argNames: [...values.keys()].sort(),
        multiplicity: null,
        values,
        invisibleMeta: [],
        unreadable: unreadable.sort(),
        call: { dir: target },
      });
    }
  }
  return out;
}

/** whether a value reaches something that stays in the ROOT when `cluster`
 *  moves into a module: a variable, local, data source or terraform setting; a
 *  module call the cluster does not wrap; or a resource the cluster leaves
 *  behind. Its text may match in every member while its value differs. */
function isRootScoped(
  text: string,
  cluster: readonly MemberResource[],
  rootAddresses: readonly string[],
): boolean {
  if (ROOT_SCOPED.test(text)) return true;
  const inside = new Set(cluster.map((r) => `${r.type}.${r.name}`));
  for (const m of text.matchAll(MODULE_REF)) if (!inside.has(`module.${m[1]}`)) return true;
  return rootAddresses.some(
    (address) =>
      !inside.has(address) &&
      new RegExp(`(?<![\\w.-])${address.replace(/[.]/g, "\\.")}(?![\\w-])`).test(text),
  );
}

// --- the shape key ------------------------------------------------------------

/** the multiplicity half of the key — `count`/`for_each` with the expression as
 *  written, since that is exactly what `sameMultiplicity` compares. */
function multiplicitySignature(m: Multiplicity | null): string {
  return m ? `${m.kind}=${m.expression}` : "";
}

/**
 * The canonical shape of a set of resources: types, names, argument names and
 * multiplicity. VALUES ARE DELIBERATELY ABSENT — differing values are the
 * point of the feature, and a key that included them would only ever group
 * byte-identical directories.
 */
export function shapeKey(resources: readonly MemberResource[]): string {
  return resources
    .map(
      (r) =>
        `${r.type}.${r.name}|${[...r.argNames].sort().join(",")}|${multiplicitySignature(r.multiplicity)}` +
        (r.call ? `|source=${r.call.dir}` : ""),
    )
    .join("\n");
}

// --- clustering within a directory -------------------------------------------

/** the leading token of a resource name (`logs_bucket` → `logs`), the same
 *  cohesion notion [[moduleExtraction]] clusters by. */
function namePrefix(name: string): string {
  return (name.split(/[_-]/, 1)[0] ?? name).toLowerCase();
}

interface Cluster {
  dir: string;
  /** the shared name prefix, or null for the whole directory. */
  prefix: string | null;
  resources: MemberResource[];
}

/**
 * The candidate clusters of one directory: the whole directory, plus each
 * name-prefix group.
 *
 * Both, rather than one or the other: a root carries provider blocks and
 * unrelated resources, so requiring whole-directory equality would fire on
 * almost no real repository — while prefix cohesion alone would miss a root
 * whose every resource belongs to the one stack.
 *
 * Each comes twice when one of the cluster's resources READS a wrappable module
 * call: with that call, and without it. Only a call the resources read is
 * worth wrapping — leaving it behind is what would force the reference across
 * the new module's boundary. A call that merely takes a cluster resource as an
 * input (a resource group's name, say) stays in the root: wrapping it with
 * that resource adds a layer and consolidates nothing.
 */
function clustersOf(
  dir: string,
  resources: MemberResource[],
  calls: MemberResource[] = [],
): Cluster[] {
  if (resources.length === 0) return [];
  const out: Cluster[] = [];
  const seen = new Set<string>();
  const add = (prefix: string | null, members: MemberResource[]) => {
    // a prefix group equal to the whole directory is the same cluster twice.
    const key = members.map((m) => `${m.type}.${m.name}`).join("\n");
    if (seen.has(key)) return;
    seen.add(key);
    if (readByLeftBehind(members, [...resources, ...calls])) return;
    out.push({ dir, prefix, resources: members });
  };
  const withReadCalls = (members: MemberResource[]) =>
    [...members, ...calls.filter((c) => readsCall(members, c.name))].sort((a, b) =>
      byText(`${a.type}.${a.name}`, `${b.type}.${b.name}`),
    );
  add(null, withReadCalls(resources));
  add(null, resources);
  const byPrefix = new Map<string, MemberResource[]>();
  for (const r of resources) {
    const p = namePrefix(r.name);
    byPrefix.set(p, [...(byPrefix.get(p) ?? []), r]);
  }
  for (const [prefix, members] of [...byPrefix].sort(([a], [b]) => byText(a, b))) {
    add(prefix, withReadCalls(members));
    add(prefix, members);
  }
  return out;
}

/** a reference to `address` (`type.name` or `module.name`) in HCL text. Only
 *  the `${…}` interpolations of a string literal count: a description that
 *  mentions an address reads nothing. Hyphens bound a name, as they do in HCL
 *  identifiers. */
function readsAddress(text: string, address: string): boolean {
  const ref = new RegExp(`(?<![\\w.-])${address.replace(/[.-]/g, "\\$&")}\\.`);
  const code = text.replace(
    /"((?:[^"\\]|\\.)*)"/g,
    (_, inner: string) => ` ${[...inner.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(" ")} `,
  );
  return ref.test(code);
}

/** whether any of `resources` reads an output of module call `name`. */
function readsCall(resources: readonly MemberResource[], name: string): boolean {
  return resources.some((r) =>
    [...r.values.values()].some((v) => readsAddress(v.text, `module.${name}`)),
  );
}

/** whether something the cluster leaves in the root reads one of its members.
 *  Moved into a module, that member is reachable only through an output, and
 *  the proposal carries none — so the reference would go stale. */
function readByLeftBehind(
  members: readonly MemberResource[],
  all: readonly MemberResource[],
): boolean {
  const addressOf = (m: MemberResource) =>
    m.type === "module" ? `module.${m.name}` : `${m.type}.${m.name}`;
  const inside = new Set(members.map(addressOf));
  return all.some(
    (other) =>
      !inside.has(addressOf(other)) &&
      [...other.values.values()].some((v) =>
        [...inside].some((address) => readsAddress(v.text, address)),
      ),
  );
}

// --- the group ----------------------------------------------------------------

type VariableClass = "differing" | "reference";

interface ConsolidationVariable {
  /** the suggested `variable` name in the new module. */
  name: string;
  resource: string;
  argument: string;
  classification: VariableClass;
  /** `"string"` only when EVERY member's value is a bare quoted literal;
   *  `null` means NOT CHECKED — never a guess. */
  type: "string" | null;
  /** each member's value, verbatim. This is what the agent copies to that
   *  member's call site, and copying it wrong is the one failure the static
   *  proof cannot see — see `verifyParameterSubstitution`. */
  per_member: { dir: string; value: string }[];
}

interface ConsolidationGroup {
  /** the twin pattern when the member dirs also look like environment twins by
   *  path, else null. A LABEL on a group established from content — never the
   *  thing that formed it. */
  pattern: string | null;
  members: {
    dir: string;
    environment: string | null;
    name_prefix: string | null;
    /** the `source` this member's call writes: `proposed_module.path` is
     *  repo-relative, and a local source is relative to the caller. */
    call_source: string;
  }[];
  /** a module CALL the shape includes is here too, as type `module`. */
  resources: { type: string; name: string; arg_names: string[]; multiplicity: string | null }[];
  /** the module calls the new module wraps: each moves into it keeping its
   *  name, and `source` is what it writes THERE — relative to the new module's
   *  directory, not to the roots it came from. */
  wrapped_calls: { name: string; source: string }[];
  proposed_module: { name: string; path: string; call_name: string };
  /** arguments identical across every member: these go in the module body
   *  verbatim, and are NOT variables. `kind` says whether the text is an
   *  attribute's right-hand side or a nested block's BODY — copying the second
   *  as if it were the first produces `versioning_configuration = { … }`, which
   *  is not the same thing as the block it came from. */
  module_body_values: {
    resource: string;
    argument: string;
    kind: "attribute" | "block";
    value: string;
  }[];
  variables: ConsolidationVariable[];
  /** the `moved {}` blocks each member root needs, generated by the same
   *  function `terraform_generate_moved` uses. */
  expected_moves_by_member: { dir: string; moves: MovedBlock[] }[];
}

interface NearGroup {
  dirs: string[];
  /** why these are NOT the same shape, in the terms a reviewer can act on. */
  differences: string[];
}

interface DeclinedGroup {
  dirs: string[];
  reason: string;
}

export interface ConsolidationResult {
  groups: ConsolidationGroup[];
  /** recognisably the same stack, but not the same shape. REPORTED, NEVER
   *  PROPOSED — consolidating them would mean the engine choosing which
   *  difference to drop or parameterise, which is a design decision it has no
   *  basis for. */
  near_groups: NearGroup[];
  declined_groups: DeclinedGroup[];
  /** set when the scan stopped at its bound — never a silent truncation. */
  truncated: { limit: number } | null;
}

/** A group larger than this is a repository-shaped problem, not a refactor. */
const MAX_GROUPS = 20;

/**
 * The smallest group worth proposing.
 *
 * Two directories sharing a ONE-resource shape is plausibly coincidence — two
 * roots each with an `aws_s3_bucket` carrying `bucket` and `tags` prove
 * nothing about each other. Two directories sharing a MULTI-resource shape, or
 * three sharing anything, is not coincidence: the same three resource types
 * with the same argument names in the same cohesion group is a copied stack.
 * So the bar is two axes, either of which clears it.
 */
const MIN_MEMBERS = 2;
const MIN_MEMBERS_FOR_SINGLE_RESOURCE = 3;

/** how much of two directories' resource TYPES must coincide before they are
 *  worth reporting as near-misses. Half is enough to say "these are the same
 *  stack, drifted"; below it they are simply different stacks. */
const NEAR_OVERLAP = 0.5;

function suggestModuleName(
  members: readonly MemberResource[],
  prefix: string | null,
  taken: ReadonlySet<string>,
): string {
  const resources = members.filter((r) => !r.call);
  const names = new Set(resources.map((r) => r.name));
  // the commonest type's service words, e.g. `aws_s3_bucket` → `s3_bucket`.
  const base =
    prefix ??
    (names.size === 1
      ? ([...names][0] as string)
      : (resources[0]?.type ?? "shared").replace(/^[a-z]+_/, ""));
  // never a directory the tree already has: the proposal would author into an
  // existing module — the very one it wraps, when the names coincide.
  let name = base;
  for (let i = 2; taken.has(`modules/${name}`); i++) name = `${base}_${i}`;
  return name;
}

/**
 * Classify one attribute across a group's members.
 *
 * Four outcomes, and the third is the subtle one: a value whose TEXT is
 * identical in every member can still be a different value in each, because
 * `var.x` / `local.y` / `data.z` resolve per root. Treating those as identical
 * would move one root's resolution into a module shared by all of them and
 * silently collapse N values into one.
 */
function classifyEntry(
  kind: "attribute" | "block",
  values: ({ kind: "attribute" | "block"; text: string } | undefined)[],
  rootScopedIn: (text: string, member: number) => boolean,
): { kind: "identical" | "differing" | "reference" } | { kind: "refused"; reason: string } {
  if (values.some((v) => v === undefined)) {
    return { kind: "refused", reason: "not declared by every member" };
  }
  const entries = values as { kind: "attribute" | "block"; text: string }[];
  const texts = entries.map((e) => e.text);
  if (entries.some((e) => e.kind !== kind)) {
    return {
      kind: "refused",
      reason: "one member writes it as a nested block and another as an attribute",
    };
  }
  if (texts.some((t) => UNMOVABLE_EXPR.test(t))) {
    return {
      kind: "refused",
      reason:
        "the value uses `path.module`, `each.*` or `count.index`, whose meaning changes when the code moves into a module",
    };
  }
  const identical = new Set(texts).size === 1;
  const rootScoped = texts.some((t, i) => rootScopedIn(t, i));
  // A NESTED BLOCK can only be carried into the module body VERBATIM. There is
  // no variable that stands in for a block: `versioning_configuration = var.x`
  // is not the block, and parameterising the one attribute inside it that
  // actually differs means rewriting the block's interior — a judgement about
  // which part of it is per-environment, which the engine has no basis for. So
  // an identical block moves and anything else refuses.
  if (kind === "block" && (!identical || rootScoped)) {
    return {
      kind: "refused",
      reason: !identical
        ? "it is a nested block whose contents differ between members, and a block cannot be replaced by a variable — parameterise the attribute inside it by hand"
        : "it is a nested block containing a root-scoped reference (`var.`/`local.`/`data.`/`module.`, or a resource the module would leave behind), which resolves per root and so cannot move into a shared module verbatim",
    };
  }
  if (rootScoped) return { kind: "reference" };
  return identical ? { kind: "identical" } : { kind: "differing" };
}

/**
 * Find every set of root directories declaring the same resource shape.
 *
 * Pure over an already-read tree. `rootDirs` overrides the root classification
 * (the tool passes the one it already computed); `minMembers` lowers the bar
 * for tests only.
 */
export function findConsolidationGroups(
  files: readonly SourceFile[],
  opts: { rootDirs?: ReadonlySet<string>; minMembers?: number } = {},
): ConsolidationResult {
  const byDir = groupFilesByDir(files);
  const roots = opts.rootDirs ?? classifyRootDirs(byDir).roots;
  const minMembers = opts.minMembers ?? MIN_MEMBERS;

  // resources per ROOT directory. A non-root dir has no state of its own, so a
  // `moved {}` block there would name an address in nobody's state.
  const existingDirs = new Set(byDir.map(([dir]) => dir));
  const resourcesByDir = new Map<string, MemberResource[]>();
  const callsByDir = new Map<string, MemberResource[]>();
  for (const [dir, dirFiles] of byDir) {
    if (!roots.has(dir)) continue;
    const resources = readResources(dirFiles);
    if (resources.length > 0) resourcesByDir.set(dir, resources);
    callsByDir.set(dir, readModuleCalls(dir, dirFiles));
  }

  // every candidate cluster, keyed by exact shape.
  const byShape = new Map<string, Cluster[]>();
  for (const [dir, resources] of resourcesByDir) {
    for (const cluster of clustersOf(dir, resources, callsByDir.get(dir))) {
      const key = shapeKey(cluster.resources);
      byShape.set(key, [...(byShape.get(key) ?? []), cluster]);
    }
  }

  const twins = detectEnvironmentTwins([...resourcesByDir.keys()]);
  const groups: ConsolidationGroup[] = [];
  const declined: DeclinedGroup[] = [];
  const claimed = new Set<string>();
  let truncated: { limit: number } | null = null;

  // widest clusters first: a whole-directory match is a better proposal than a
  // prefix subset of the same directories, and claiming it first stops the
  // subset being offered as a second, overlapping group.
  const shapes = [...byShape.entries()]
    .filter(([, clusters]) => clusters.length >= minMembers)
    .sort(
      ([ka, a], [kb, b]) =>
        (b[0]?.resources.length ?? 0) - (a[0]?.resources.length ?? 0) || byText(ka, kb),
    );

  for (const [, clusters] of shapes) {
    const first = clusters[0];
    if (!first) continue;
    if (first.resources.length < 2 && clusters.length < MIN_MEMBERS_FOR_SINGLE_RESOURCE) continue;
    // one directory can only be consolidated once.
    if (clusters.some((c) => claimed.has(c.dir))) continue;
    if (groups.length >= MAX_GROUPS) {
      truncated = { limit: MAX_GROUPS };
      break;
    }
    const dirs = clusters.map((c) => c.dir).sort(byText);
    // a cluster wrapping module calls is the wider of two offers for the same
    // roots. When it cannot be proposed it neither declines nor claims them:
    // the cluster without the calls comes next and speaks for those roots.
    const wraps = first.resources.some((r) => r.call);

    const meta = [
      ...new Set(clusters.flatMap((c) => c.resources.flatMap((r) => r.invisibleMeta))),
    ].sort();
    if (meta.length > 0) {
      if (wraps) continue;
      declined.push({
        dirs,
        reason:
          `a resource carries \`${meta.join("`, `")}\` — the equivalence proof cannot see these, so ` +
          "consolidating could drop one silently (a `prevent_destroy` or a non-default `provider` " +
          "would vanish with a clean proof, a clean validate and a clean plan). Extract it by hand, " +
          "or leave these roots alone.",
      });
      for (const c of clusters) claimed.add(c.dir);
      continue;
    }
    const unreadable = [
      ...new Set(clusters.flatMap((c) => c.resources.flatMap((r) => r.unreadable))),
    ].sort();
    if (unreadable.length > 0) {
      if (wraps) continue;
      declined.push({
        dirs,
        reason: `the value of \`${unreadable.join("`, `")}\` could not be read to a close (a truncated or malformed file), and a value nobody read cannot be compared`,
      });
      for (const c of clusters) claimed.add(c.dir);
      continue;
    }

    // ordered members, so every output below is in one stable order.
    const ordered = [...clusters].sort((a, b) => byText(a.dir, b.dir));
    const twin = twins.find((t) => ordered.every((c) => t.members.some((m) => m.dir === c.dir)));

    // --- delta derivation
    const moduleBody: ConsolidationGroup["module_body_values"] = [];
    const variables: ConsolidationVariable[] = [];
    const refusals: string[] = [];

    for (const resource of first.resources) {
      const address = `${resource.type}.${resource.name}`;
      for (const [argument, entry] of [...resource.values].sort(([a], [b]) => byText(a, b))) {
        const perMember = ordered.map((c) => ({
          dir: c.dir,
          value: c.resources
            .find((r) => r.type === resource.type && r.name === resource.name)
            ?.values.get(argument),
        }));
        const verdict = classifyEntry(
          entry.kind,
          perMember.map((p) => p.value),
          (text, i) =>
            isRootScoped(
              text,
              ordered[i]?.resources ?? [],
              (resourcesByDir.get(ordered[i]?.dir ?? "") ?? []).map((r) => `${r.type}.${r.name}`),
            ),
        );
        if (verdict.kind === "refused") {
          refusals.push(`${address}.${argument}: ${verdict.reason}`);
          continue;
        }
        if (verdict.kind === "identical") {
          moduleBody.push({
            resource: address,
            argument,
            kind: entry.kind,
            value: entry.text,
          });
          continue;
        }
        variables.push({
          // named below, once the whole set is known.
          name: argument,
          resource: address,
          argument,
          classification: verdict.kind,
          type: perMember.every((p) => isBareLiteral(p.value?.text ?? "")) ? "string" : null,
          per_member: perMember.map((p) => ({ dir: p.dir, value: p.value?.text as string })),
        });
      }
    }

    if (refusals.length > 0) {
      if (wraps) continue;
      declined.push({ dirs, reason: refusals.join("; ") });
      for (const c of clusters) claimed.add(c.dir);
      continue;
    }
    // Qualify only a name two VARIABLES actually collide on. Qualifying on
    // "this argument name appears on several resources" instead would rename
    // the common case — three resources all setting `bucket`, only one of them
    // varying — into `logs_bucket`, which is noise for a variable that has no
    // rival. The qualifier is the resource's TYPE (minus its provider prefix)
    // because two resources of one type in a cluster share a name prefix far
    // more often than they share a type.
    // Two resources OF ONE TYPE varying on the same argument qualify to the same
    // name, so the type qualifier alone still collides and the agent would author
    // two `variable` blocks with one name — invalid HCL. Escalate those to the
    // resource's own name, which is unique within a directory by definition.
    // A module call has no type worth naming, so its own name stands in.
    const qualify = (v: ConsolidationVariable, by: "type" | "address") => {
      const [type = "", name = ""] = v.resource.split(".");
      if (type === "module") return `${name}_${v.argument}`;
      const short = type.replace(/^[a-z]+_/, "");
      const prefix = by === "type" ? short : `${short}_${name}`;
      return `${prefix}_${v.argument}`;
    };
    const collisions = (names: string[]) => {
      const counts = new Map<string, number>();
      for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
      return counts;
    };
    const plain = collisions(variables.map((v) => v.name));
    for (const v of variables) {
      if ((plain.get(v.name) ?? 0) < 2) continue;
      v.name = qualify(v, "type");
    }
    const qualified = collisions(variables.map((v) => v.name));
    for (const v of variables) {
      if ((qualified.get(v.name) ?? 0) < 2) continue;
      v.name = qualify(v, "address");
    }

    const moduleName = suggestModuleName(first.resources, first.prefix, existingDirs);
    const callName = moduleName;
    groups.push({
      pattern: twin?.pattern ?? null,
      members: ordered.map((c) => ({
        dir: c.dir,
        environment: twin?.members.find((m) => m.dir === c.dir)?.environment ?? null,
        name_prefix: c.prefix,
        call_source: localSourceFrom(c.dir, `modules/${moduleName}`),
      })),
      resources: first.resources.map((r) => ({
        type: r.type,
        name: r.name,
        arg_names: r.argNames,
        multiplicity: r.multiplicity ? multiplicitySignature(r.multiplicity) : null,
      })),
      wrapped_calls: first.resources.flatMap((r) =>
        r.call
          ? [{ name: r.name, source: localSourceFrom(`modules/${moduleName}`, r.call.dir) }]
          : [],
      ),
      proposed_module: {
        name: moduleName,
        path: `./modules/${moduleName}`,
        call_name: callName,
      },
      module_body_values: moduleBody,
      variables,
      // generated, never hand-derived, so it cannot drift from the tool the
      // agent is told to paste from.
      expected_moves_by_member: ordered.map((c) => ({
        dir: c.dir,
        moves: generateMovedBlocks(
          c.resources.map((r) => `${r.type}.${r.name}`),
          callName,
        ).expected_moves,
      })),
    });
    for (const c of clusters) claimed.add(c.dir);
  }

  return {
    groups,
    near_groups: findNearGroups(resourcesByDir, claimed),
    declined_groups: declined.sort((a, b) => byText(a.dirs[0]!, b.dirs[0]!)),
    truncated,
  };
}

/** true when a value is a bare quoted literal — no interpolation, no reference. */
function isBareLiteral(value: string): boolean {
  return /^"[^"]*"$/.test(value) && !value.includes("${");
}

/**
 * Directories that look like the same stack but are not the same shape.
 *
 * Reported so a human can see the duplication the engine will not touch, and
 * WHY — which is the honest half of consolidation. Consolidating a near-group means
 * choosing whether prod's extra resource is dropped or made conditional, and
 * that is a design decision, not a derivation.
 */
function findNearGroups(
  resourcesByDir: ReadonlyMap<string, MemberResource[]>,
  claimed: ReadonlySet<string>,
): NearGroup[] {
  const candidates = [...resourcesByDir.keys()].filter((d) => !claimed.has(d)).sort(byText);
  const typesOf = new Map(
    candidates.map((d) => [d, new Set((resourcesByDir.get(d) ?? []).map((r) => r.type))] as const),
  );
  // OVERLAPPING type sets, not identical ones. An exact match would miss the
  // very case this exists for: one root carrying an extra resource is what
  // makes a group NEAR rather than whole.
  const related = (a: string, b: string): boolean => {
    const ta = typesOf.get(a) ?? new Set<string>();
    const tb = typesOf.get(b) ?? new Set<string>();
    const shared = [...ta].filter((t) => tb.has(t)).length;
    return shared > 0 && shared / Math.max(ta.size, tb.size) >= NEAR_OVERLAP;
  };
  // connected components over that relation, walked in sorted order so the
  // grouping is deterministic whatever order the tree arrived in.
  const seen = new Set<string>();
  const components: string[][] = [];
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    const component = [dir];
    seen.add(dir);
    for (let i = 0; i < component.length; i++) {
      for (const other of candidates) {
        if (seen.has(other) || !related(component[i] as string, other)) continue;
        seen.add(other);
        component.push(other);
      }
    }
    components.push(component.sort(byText));
  }

  const out: NearGroup[] = [];
  for (const sorted of components) {
    if (sorted.length < 2) continue;
    const differences: string[] = [];
    const [baseDir, ...rest] = sorted;
    const base = resourcesByDir.get(baseDir as string) ?? [];
    const addressesOf = (rs: readonly MemberResource[]) =>
      new Set(rs.map((r) => `${r.type}.${r.name}`));
    for (const other of rest) {
      const otherResources = resourcesByDir.get(other) ?? [];
      const a = addressesOf(base);
      const b = addressesOf(otherResources);
      const onlyThere = [...b].filter((x) => !a.has(x)).sort();
      const onlyHere = [...a].filter((x) => !b.has(x)).sort();
      for (const address of onlyThere)
        differences.push(`${other} declares ${address}, ${baseDir} does not`);
      for (const address of onlyHere)
        differences.push(`${baseDir} declares ${address}, ${other} does not`);
      // same addresses, different arguments or multiplicity
      for (const r of base) {
        const match = otherResources.find((x) => x.type === r.type && x.name === r.name);
        if (!match) continue;
        const argsA = new Set(r.argNames);
        const argsB = new Set(match.argNames);
        const gained = [...argsB].filter((x) => !argsA.has(x)).sort();
        const lost = [...argsA].filter((x) => !argsB.has(x)).sort();
        if (gained.length)
          differences.push(
            `${other}'s ${r.type}.${r.name} sets ${gained.join(", ")}; ${baseDir} does not`,
          );
        if (lost.length)
          differences.push(
            `${baseDir}'s ${r.type}.${r.name} sets ${lost.join(", ")}; ${other} does not`,
          );
        if (multiplicitySignature(r.multiplicity) !== multiplicitySignature(match.multiplicity)) {
          differences.push(
            `${r.type}.${r.name} repeats differently: ${baseDir} has ${multiplicitySignature(r.multiplicity) || "a single instance"}, ${other} has ${multiplicitySignature(match.multiplicity) || "a single instance"}`,
          );
        }
      }
      for (const r of base) {
        const match = otherResources.find((x) => x.type === r.type && x.name === r.name);
        if (!match) continue;
        const meta = [...new Set([...r.invisibleMeta, ...match.invisibleMeta])].sort();
        const onlyOne = meta.filter(
          (m) => r.invisibleMeta.includes(m) !== match.invisibleMeta.includes(m),
        );
        for (const m of onlyOne)
          differences.push(
            `${r.type}.${r.name} carries \`${m}\` in only one of ${baseDir}, ${other}`,
          );
      }
    }
    if (differences.length === 0) continue;
    out.push({ dirs: sorted, differences: [...new Set(differences)].sort() });
  }
  return out.sort((a, b) => byText(a.dirs[0]!, b.dirs[0]!));
}
