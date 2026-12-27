/**
 * Modularization-as-remediation (M2) — DETECTION.
 *
 * Finds clusters of raw resources that look like they should be a module call,
 * and matches each cluster against the modules the repo already trusts: the
 * operator's `module_catalogue` and the repo's own local ("house") modules.
 * The agent turns a candidate into a refactor PR; `terraform_plan`'s
 * `refactor_safe` gate (pure `moved {}` plan) is what makes that PR provably a
 * no-op on live infrastructure.
 *
 * Everything here is pure parsing + set arithmetic over files already on disk —
 * no subprocess, no network — mirroring the modules.ts design.
 */

import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import {
  findPartialInterfaces,
  MAX_PARTIAL_INTERFACE_FINDINGS,
  readDirHcl,
  unmappedArguments,
} from "#app/mcp/terraform/partialInterface";
import { generateMovedBlocks, type MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import { type Multiplicity, parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";
import {
  readFetchedGitModules,
  readFetchedRegistryModuleDirs,
} from "#app/mcp/terraform/refactor/workspace";
import { isExamplePath, libraryScope, reportOnly } from "#app/mcp/terraform/refactorScope";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  collectModuleGraph,
  collectModuleInterface,
  isInHouseModule,
  localSourceFrom,
  type ModuleCatalogueEntry,
  type ModuleSourceKind,
  maskNonCode,
  PUBLIC_REGISTRY_HOST,
  parseModuleBlocks,
  parseModuleCatalogue,
  parseModuleInterface,
  RESOURCE_HEADER,
  splitModuleAddress,
  unquoteLabel,
  walkTfFiles,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { pushInto } from "#app/utils/collect";

// --- resource parsing (pure) -------------------------------------------------

export interface ParsedResource {
  type: string;
  name: string;
}

/** parse every `resource "<type>" "<name>" {` header in some HCL. Headers are
 * enough here — clustering and signature matching only need type + name. */
export function parseResourceBlocks(hcl: string): ParsedResource[] {
  const out: ParsedResource[] = [];
  const re = new RegExp(RESOURCE_HEADER, "g");
  // a commented-out or heredoc'd block is not a declaration
  const code = maskNonCode(hcl);
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(code)) !== null) {
    const resourceType = m[1];
    const name = m[2];
    if (resourceType !== undefined && name !== undefined) {
      out.push({ type: unquoteLabel(resourceType), name: unquoteLabel(name) });
    }
  }
  return out;
}

// --- clustering (pure) ---------------------------------------------------------

/** a cluster below this size isn't worth a module refactor PR. */
const MIN_CLUSTER_SIZE = 3;

export interface ExtractionCluster {
  /** the file the resources live in (clusters never span files — one file is
   * the unit a reviewer can hold in their head, and the unit `moved {}` blocks
   * keep reviewable). */
  file: string;
  /** the shared resource-NAME prefix that bound the cluster, or null for a
   * whole-file cluster. */
  name_prefix: string | null;
  resources: ParsedResource[];
  /** distinct resource types, sorted — the cluster's signature. */
  resource_types: string[];
  /**
   * The `count` / `for_each` the cluster's resources carry, if any.
   *
   * Reported because it decides the SHAPE of the `moved {}` blocks, and getting
   * that wrong destroys infrastructure. Adopting a module can either keep the
   * repetition on the resource — where one unindexed block covers the whole
   * collection — or move it onto the module call, where the instance key changes
   * position in the address and one block per key is the only form that works.
   * The detector cannot know which the conversion will choose, so it states that
   * a repetition is in play and leaves the choice where it is made.
   *
   * Absent when no resource in the cluster repeats.
   */
  repetitions?: { resource: string; kind: "count" | "for_each"; expression: string }[];
}

function distinctTypes(resources: ParsedResource[]): string[] {
  return [...new Set(resources.map((r) => r.type))].sort();
}

/** attach the cluster's repetitions, read from the file's own parse. Clustering
 *  itself works off headers alone, so this is added where the bodies were read
 *  rather than threaded through it. */
function withRepetitions(
  cluster: ExtractionCluster,
  multiplicity: Map<string, Multiplicity | null>,
): ExtractionCluster {
  const repetitions = cluster.resources
    .map((r) => {
      const m = multiplicity.get(`${r.type}.${r.name}`);
      return m ? { resource: `${r.type}.${r.name}`, kind: m.kind, expression: m.expression } : null;
    })
    .filter((r) => r !== null);
  return repetitions.length > 0 ? { ...cluster, repetitions } : cluster;
}

/** the leading token of a resource name (`web_server` → `web`, `db-main` → `db`). */
function namePrefix(name: string): string {
  const token = name.split(/[_-]/, 1)[0] ?? name;
  return token.toLowerCase();
}

/**
 * Cluster one file's resources into extraction candidates:
 *   - groups sharing a name prefix with ≥ MIN_CLUSTER_SIZE members, else
 *   - the whole file when it holds ≥ MIN_CLUSTER_SIZE+1 resources of ≥2 types
 *     (a single-type pile is usually `count`/`for_each` material, not a module).
 * Prefix clusters that would equal the whole-file cluster collapse into one.
 */
export function clusterResources(file: string, resources: ParsedResource[]): ExtractionCluster[] {
  if (resources.length < MIN_CLUSTER_SIZE) return [];

  const byPrefix = new Map<string, ParsedResource[]>();
  for (const r of resources) {
    const prefix = namePrefix(r.name);
    const list = byPrefix.get(prefix) ?? [];
    list.push(r);
    byPrefix.set(prefix, list);
  }
  const clusters: ExtractionCluster[] = [];
  for (const [prefix, members] of [...byPrefix.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (members.length < MIN_CLUSTER_SIZE) continue;
    clusters.push({
      file,
      name_prefix: members.length === resources.length ? null : prefix,
      resources: members,
      resource_types: distinctTypes(members),
    });
  }
  // whole-file fallback: cohesive multi-type file none of whose prefixes qualified.
  if (clusters.length === 0) {
    const types = distinctTypes(resources);
    if (resources.length > MIN_CLUSTER_SIZE && types.length >= 2) {
      clusters.push({
        file,
        name_prefix: null,
        resources,
        resource_types: types,
      });
    }
  }
  return clusters;
}

// --- candidate matching (pure) ------------------------------------------------

export interface CandidateModule {
  name: string;
  /** the module's identity: repo-relative (`./modules/s3`) for a house module. */
  source: string;
  /** a house module only: the `source` the cluster's root writes to call it —
   *  relative to that root, so `../../modules/s3` from `env/dev`. `source` is
   *  not a valid module source anywhere but the repo root. */
  call_source?: string;
  version: string | null;
  kind: ModuleSourceKind;
  /** how the match was made: a house module's actual resource types, or a
   * catalogue module's name matching the cluster's service keywords. */
  match: "resource_signature" | "name_keyword";
  /** fraction of the cluster's resource types the candidate covers (signature
   * matches) or whose service keyword hits the candidate's name (keyword). */
  overlap: number;
  /**
   * Why this candidate ranks where it does — GENERATED from the comparison, not
   * written as prose anywhere.
   *
   * The agent puts this in the refactor PR body. That is the whole reason it is
   * a field rather than a paragraph in the tool description: when a cluster has
   * two plausible modules, a reviewer's first question is "why that one?", and
   * an answer composed by the agent is an answer nobody can check. Composed
   * here, it names the comparison the ranking actually made, so a reviewer can
   * disagree with the RANKING rather than with a sentence about it.
   *
   * The top candidate's reason carries the comparative clause against the
   * runner-up; the rest state only their own basis, because they were not
   * chosen and "why not" is answered by the winner's clause.
   *
   * The clause a reader should treat as a prompt to look harder is the
   * source-order one: it means the two candidates are indistinguishable on
   * every signal the detector has, and the pick is stable rather than
   * meaningful. Stable still matters — an arbitrary-but-varying pick would
   * produce a different PR on every run of an unchanged repo.
   */
  selection_reason: string;
  /** house modules only — what the call site must wire up. */
  required_variables?: string[];
  /**
   * Arguments the cluster SETS that this module cannot carry — the G5
   * partial-interface check. A non-empty list means adopting the candidate
   * silently drops configuration, so the refactor must be declined or the
   * module extended first; it is never something to fix by deleting the
   * argument.
   *
   * `null` means NOT CHECKED, and the distinction is the point. A module whose
   * resource bodies were never read — one `terraform init` has not fetched into
   * `.terraform/modules/` and that is not an `org:` module read at its pinned
   * tag — reports null, because `[]` would claim a clean
   * interface on the strength of never having looked. A module WITH fetched
   * content is checked, whether it came from git or a registry; the registry one
   * keeps its keyword match and templated moves regardless, because reading what
   * a module declares says nothing about whether its addresses line up.
   */
  unmapped_attributes: string[] | null;
  /**
   * The `moved {}` mapping for adopting THIS candidate. The agent writes these
   * blocks, so a wrong entry here sends it to an address that does not exist.
   *
   * The `to` leaf is the name the MODULE gives that resource, not the name the
   * root gave it: `./modules/s3` declaring `aws_s3_bucket.this` receives
   * `aws_s3_bucket.data` as `module.data.aws_s3_bucket.this`. Deriving the leaf
   * from the root's name instead — which this did until 2026-08-21 — produces a
   * move to an address the configuration never declares.
   *
   * Exhaustive ONLY when `unmovable_addresses` is empty. See it.
   */
  expected_moves: MovedBlock[];
  /**
   * Cluster addresses this candidate cannot receive, because the module declares
   * no resource of that type — or declares several, so which one is meant is a
   * guess.
   *
   * Same discipline as `unmapped_attributes`: a candidate that covers most of a
   * cluster is still worth surfacing, but the part it cannot take must travel
   * with it. A non-empty list means `expected_moves` is NOT the exhaustive
   * denominator the equivalence proof needs, and adopting the candidate as-is
   * would leave those resources behind.
   *
   * `null` means NOT CHECKED — the module's resource bodies were never read
   * (a registry module, or a git module neither init nor the `org:` expansion
   * fetched).
   */
  unmovable_addresses: string[] | null;
}

/** minimum signature/keyword overlap for a candidate to be worth reporting. */
const MIN_OVERLAP = 0.5;

/** provider prefixes carry no service meaning for keyword matching. */
const PROVIDER_PREFIXES = new Set(["aws", "azurerm", "google", "azuread", "kubernetes", "helm"]);

/** service keywords of a resource type: `aws_s3_bucket` → ["s3", "bucket"]. */
export function serviceKeywords(resourceType: string): string[] {
  return resourceType
    .split("_")
    .filter((tok) => tok.length > 1 && !PROVIDER_PREFIXES.has(tok))
    .map((tok) => tok.toLowerCase());
}

export interface HouseModuleSignature {
  dir: string;
  resourceTypes: string[];
  requiredVariables: string[];
  /** the module's own resources with the arguments each SETS — what the
   *  partial-interface check compares a cluster against. */
  resources: { type: string; name: string; argNames: string[] }[];
  /** it calls other modules, so `resources` is not all it creates */
  callsModules?: boolean;
}

/**
 * How much of a cluster a candidate accounts for: the COUNT and the fraction.
 *
 * The count travels with the fraction because `selection_reason` states it
 * ("declares 3 of the cluster's 3 resource types"), and re-deriving it from the
 * fraction would mean multiplying a value already rounded to two decimals — a
 * number that reads exact and is not.
 */
interface Overlap {
  hits: number;
  fraction: number;
}

const NO_OVERLAP: Overlap = { hits: 0, fraction: 0 };

/** cluster types present in the module's own resource-type set. */
function signatureOverlap(clusterTypes: string[], moduleTypes: string[]): Overlap {
  if (clusterTypes.length === 0) return NO_OVERLAP;
  const moduleSet = new Set(moduleTypes);
  const hits = clusterTypes.filter((t) => moduleSet.has(t)).length;
  return { hits, fraction: hits / clusterTypes.length };
}

/** cluster types with ≥1 service keyword in the candidate's name/source. */
function keywordOverlap(clusterTypes: string[], haystack: string): Overlap {
  if (clusterTypes.length === 0) return NO_OVERLAP;
  const target = haystack.toLowerCase();
  const hits = clusterTypes.filter((t) =>
    serviceKeywords(t).some((kw) => target.includes(kw)),
  ).length;
  return { hits, fraction: hits / clusterTypes.length };
}

/**
 * Match a cluster against the modules the repo already trusts.
 *
 * `clusterArgs` maps `<type>.<name>` → the arguments that resource SETS, and is
 * what the G5 partial-interface check compares against a house module's own
 * resources. It is optional because a caller that has not read the argument
 * bodies must get `unmapped_attributes: null` — "not checked" — rather than an
 * empty list, which would report a clean interface on the strength of never
 * having looked.
 */
/**
 * What to call the `module` block for a cluster.
 *
 * The cluster's shared resource name when it has one (three resources all named
 * `data` → `module "data"`), else its name prefix, else `this`.
 */
function suggestedCallName(cluster: ExtractionCluster): string {
  const names = new Set(cluster.resources.map((r) => r.name));
  if (names.size === 1) return [...names][0]!;
  return cluster.name_prefix ?? "this";
}

/**
 * Map a cluster onto a house module's OWN resource addresses.
 *
 * Matching is by TYPE, which is the only thing the two sides share — the root
 * calls a bucket `data` and the module calls it `this`, and that difference is
 * the entire point. A type the module declares once maps cleanly; a type it
 * declares zero or several times cannot be resolved from configuration alone
 * and is reported as unmovable rather than guessed, because the guess becomes a
 * `moved {}` block pointing at an address that does not exist.
 */
function movesIntoHouse(
  cluster: ExtractionCluster,
  callName: string,
  house: HouseModuleSignature,
): { moves: MovedBlock[]; unmovable: string[] } {
  const byType = new Map<string, string[]>();
  for (const r of house.resources) {
    pushInto(byType, r.type, r.name);
  }
  const moves: MovedBlock[] = [];
  const unmovable: string[] = [];
  for (const r of cluster.resources) {
    const from = `${r.type}.${r.name}`;
    const names = byType.get(r.type) ?? [];
    if (names.length !== 1) {
      unmovable.push(from);
      continue;
    }
    moves.push({ from, to: `module.${callName}.${r.type}.${names[0]}` });
  }
  return { moves, unmovable };
}

/**
 * A candidate mid-ranking: everything a `CandidateModule` has except its reason,
 * plus the overlap NUMERATOR that reason needs.
 *
 * `covered` never leaves this module — it is dropped as the reason is attached.
 * It exists because the reason states "3 of the cluster's 3 resource types", and
 * by then `overlap` has been rounded to two decimals; multiplying a rounded
 * fraction back out gives a count that reads exact and is not.
 */
interface RankedCandidate extends Omit<CandidateModule, "selection_reason"> {
  covered: number;
  /** true for a PUBLIC registry module — see {@link isPublicRegistry}. Internal
   *  like `covered`: dropped as the reason is attached. */
  publicRegistry: boolean;
}

/**
 * Is this candidate a module from the PUBLIC Terraform Registry?
 *
 * The distinction the scope document draws for source D: a host-prefixed
 * registry address (`app.terraform.io/acme/s3/aws`, `acme.jfrog.io/…`) targets
 * the organisation's OWN registry, while a bare `namespace/name/provider`
 * resolves to `registry.terraform.io` — a stranger's module. Everything that is
 * not a public registry address counts as internal here: an in-repo module, an
 * `org:`-discovered or `git::` module from the org's repos, and a private
 * registry.
 *
 * Deliberately derived from the SOURCE rather than recorded per entry. The
 * catalogue is a list of strings, so an entry cannot carry a flag saying which
 * side it is on; asking the address is the only reading that cannot drift from
 * what Terraform will actually resolve.
 */
function isPublicRegistry(kind: ModuleSourceKind, source: string): boolean {
  if (kind !== "registry") return false;
  const { host } = splitModuleAddress(source);
  return host === null || host === PUBLIC_REGISTRY_HOST;
}

/**
 * The ranking, as ONE comparator, so the order and the stated reason cannot
 * drift apart — `selectionReason` walks the same three tests in the same order.
 *
 * The third test is PROVENANCE: where an internal module and a public-registry
 * one fit equally well, the internal one wins. That is the entire reason an
 * organisation maintains a module catalogue — it has already decided which
 * modules it trusts, and a tool that offered a stranger's module ahead of the
 * org's own would be arguing with a decision it was never asked about.
 *
 * It sits BELOW overlap and match kind on purpose. A public module that covers
 * more of the cluster still wins, and a signature match still beats a keyword
 * one, so this test only ever separates candidates the two above it tied — which
 * before it meant separating them ALPHABETICALLY. `app.terraform.io/...` beat
 * `terraform-aws-modules/...` by the letter "a", and an org whose registry is
 * `zcorp.jfrog.io` lost to the public module for the same reason. The rule was
 * right by accident half the time, which is the hardest kind of wrong to notice.
 *
 * The final tiebreak is `source`, and ONLY `source`. It is not cosmetic:
 * `name` is the module's last path segment, so `modules/network/vpc` and
 * `modules/legacy/vpc` are both `vpc`, and a tie there used to fall through to
 * whatever order the filesystem walk happened to produce. That is not stable
 * across platforms, and it means a repo holding two same-named modules could get
 * a different refactor PR depending on which host ran the job — with nothing in
 * the output admitting a coin had been tossed. `source` is unique by
 * construction, so the order is total and the pick is reproducible.
 *
 * Sorting on `name` FIRST was worse than redundant. It decided real ties — two
 * differently-named modules, equal on every signal — while `selectionReason`
 * told the reviewer the pick was source order, and the tool description has the
 * agent copy that sentence into the PR body verbatim. The one field whose whole
 * value is that it is derived rather than composed was stating a rule that had
 * not applied, and sometimes one that would have chosen the other module.
 *
 * `localeCompare` is pinned to "en": its collation otherwise follows the host's
 * ICU locale, and "the same pick on every host" is exactly the guarantee here.
 */
function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (b.overlap !== a.overlap) return b.overlap - a.overlap;
  if (a.match !== b.match) return a.match === "resource_signature" ? -1 : 1;
  if (a.publicRegistry !== b.publicRegistry) return a.publicRegistry ? 1 : -1;
  return a.source.localeCompare(b.source, "en");
}

/**
 * A candidate's own match basis, in the terms the ranking used.
 *
 * The keyword branch says "by NAME only" deliberately: a registry or git
 * module's resources are not in this repo, so a keyword match is a guess from a
 * string, and a PR body that presents it in the same voice as a signature match
 * would be overstating what was checked.
 */
function ownBasis(candidate: RankedCandidate, typeCount: number): string {
  const share = `${candidate.covered} of the cluster's ${typeCount} resource type(s)`;
  return candidate.match === "resource_signature"
    ? `${candidate.source} declares ${share} itself (signature overlap ${candidate.overlap.toFixed(2)})`
    : `${candidate.source} matches a service keyword for ${share} by NAME only — its resources were never read (keyword overlap ${candidate.overlap.toFixed(2)})`;
}

/**
 * Why the top candidate won, naming the runner-up and the test that separated
 * them.
 *
 * The third branch is the one worth reading. When two candidates are equal on
 * every signal the detector has, there is no reason — only a stable order — and
 * saying so is the point of generating this from code. A sentence the agent
 * composed would reach for a justification, because that is what prose does.
 */
function selectionReason(
  top: RankedCandidate,
  runnerUp: RankedCandidate | undefined,
  typeCount: number,
): string {
  const basis = ownBasis(top, typeCount);
  if (!runnerUp) return `${basis}. Only candidate.`;
  if (top.overlap !== runnerUp.overlap) {
    return (
      `${basis}. Ranked above ${runnerUp.source}, which covers ${runnerUp.overlap.toFixed(2)} ` +
      `of the cluster against this candidate's ${top.overlap.toFixed(2)}.`
    );
  }
  if (top.match !== runnerUp.match) {
    return (
      `${basis}. Tied on overlap with ${runnerUp.source}; ranked above it because a ` +
      `resource-signature match reads the module's real resources while a name-keyword ` +
      `match reads only its name.`
    );
  }
  if (top.publicRegistry !== runnerUp.publicRegistry) {
    return (
      `${basis}. Tied with ${runnerUp.source} on overlap and on kind of match; ranked above ` +
      `it because this module is the organisation's own and ${runnerUp.source} is a public ` +
      `registry module. Fit was equal — this is a provenance rule, not an assessment that ` +
      `the internal module is better.`
    );
  }
  return (
    `${basis}. INDISTINGUISHABLE from ${runnerUp.source} on every signal available — same ` +
    `overlap, same kind of match — so the pick is source order, which is stable but not ` +
    `meaningful: which of the two to adopt is the reviewer's call.`
  );
}

/** the identity half of a signature-checked candidate — where it resolves from. */
interface CandidateIdentity {
  name: string;
  source: string;
  version: string | null;
  kind: ModuleSourceKind;
  publicRegistry: boolean;
}

/** sorted-array equality — both sides come pre-sorted from [[distinctTypes]]. */
function sameTypeSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

/** The G5 check for one cluster against one module's READ resources: the
 *  arguments the cluster sets that the module cannot carry. One reading, shared
 *  by every provenance whose code is on disk, so a house module and a fetched
 *  one cannot answer the same question differently. */
function unmappedForCluster(
  cluster: ExtractionCluster,
  moduleResources: { type: string; argNames: string[] }[],
  clusterArgs?: Map<string, string[]>,
): string[] | null {
  if (!clusterArgs) return null;
  return [
    ...new Set(
      cluster.resources.flatMap((r) =>
        unmappedArguments(
          { type: r.type, name: r.name, argNames: clusterArgs.get(`${r.type}.${r.name}`) ?? [] },
          moduleResources,
        ).map((u) => u.name),
      ),
    ),
  ].sort();
}

/**
 * Build a candidate whose signature was actually READ — a house module, or a
 * git module whose content `terraform init` already fetched. One builder for
 * both so the G5 check, the real-leaf `moved {}` mapping and the overlap maths
 * cannot drift between the two provenances.
 */
function signatureCandidate(
  cluster: ExtractionCluster,
  callName: string,
  sig: HouseModuleSignature,
  identity: CandidateIdentity,
  clusterArgs?: Map<string, string[]>,
): RankedCandidate | null {
  const overlap = signatureOverlap(cluster.resource_types, sig.resourceTypes);
  if (overlap.fraction < MIN_OVERLAP) return null;
  const mapped = movesIntoHouse(cluster, callName, sig);
  return {
    ...identity,
    match: "resource_signature",
    overlap: Number(overlap.fraction.toFixed(2)),
    covered: overlap.hits,
    required_variables: sig.requiredVariables,
    // G5. Checked because the resource bodies were read — from the repo, or
    // from the fetched content. See [[CandidateModule.unmapped_attributes]]
    // for why unread modules report null rather than an empty list.
    unmapped_attributes: unmappedForCluster(cluster, sig.resources, clusterArgs),
    expected_moves: mapped.moves,
    unmovable_addresses: mapped.unmovable,
  };
}

export function matchCluster(
  cluster: ExtractionCluster,
  houseModules: HouseModuleSignature[],
  catalogue: ModuleCatalogueEntry[],
  clusterArgs?: Map<string, string[]>,
  /** verbatim git source → the signature of its `terraform init`-fetched
   *  content (see [[readFetchedGitModules]]), or of an `org:` module's files
   *  read at its pinned tag — lets a catalogue git module be matched by its
   *  REAL resources instead of its name. */
  fetchedSignatures?: Map<string, HouseModuleSignature>,
  /** verbatim registry source → the resources of its `terraform init`-fetched
   *  content. Feeds the G5 interface check ONLY: a registry module keeps its
   *  keyword match and its templated moves, because reading what it declares
   *  says nothing about whether its addresses line up — but it does say what
   *  adopting it would DROP, which is otherwise reported as `null` (not checked)
   *  for every registry candidate including an org's own. */
  registrySignatures?: Map<string, { type: string; argNames: string[] }[]>,
  opts: {
    /**
     * Exact-duplication mode, for groups below the cluster threshold: only a
     * module whose signature IS the group's — same type set, every address
     * mappable — is offered. At 1–2 resources any looser match is noise, but
     * an exact duplicate of a module the repo already trusts is precisely the
     * "inline resources duplicating an existing module" promise, and skipping
     * it because the group is small left those conversions undetectable.
     * Keyword candidates never appear here: a name is not a duplication.
     */
    exactDuplicate?: boolean;
  } = {},
): CandidateModule[] {
  // the cluster's resources as current root addresses — the exhaustive `from`
  // set every candidate's `moved {}` mapping must cover.
  const clusterAddresses = cluster.resources.map((r) => `${r.type}.${r.name}`);
  const movesInto = (callName: string) =>
    generateMovedBlocks(clusterAddresses, callName).expected_moves;

  // What to call the module block. Derived from the CLUSTER, not the module's
  // directory: a root that adopts `./modules/s3` twice would otherwise be told
  // to name both calls `s3`, which does not parse. Naming the call after what
  // it manages (`module "data"` for the `data` bucket) is also what a reader
  // wants — the source line already says which module it is.
  const callName = suggestedCallName(cluster);

  const exactEnough = (sig: HouseModuleSignature, candidate: RankedCandidate): boolean =>
    !opts.exactDuplicate ||
    (sameTypeSet(cluster.resource_types, sig.resourceTypes) &&
      candidate.unmovable_addresses?.length === 0);

  const out: RankedCandidate[] = [];
  for (const house of houseModules) {
    const name = house.dir.split("/").filter(Boolean).pop() ?? house.dir;
    const candidate = signatureCandidate(
      cluster,
      callName,
      house,
      // an in-repo module is the most internal thing there is.
      { name, source: `./${house.dir}`, version: null, kind: "local", publicRegistry: false },
      clusterArgs,
    );
    if (candidate && exactEnough(house, candidate)) {
      out.push({
        ...candidate,
        call_source: localSourceFrom(posix.dirname(cluster.file), house.dir),
      });
    }
  }
  for (const entry of catalogue) {
    // local catalogue entries are house modules — already covered by signature.
    if (entry.kind === "local") continue;
    // a git module whose content init already fetched is matched by its REAL
    // resource signature — same reading as a house module, same G5 check, same
    // real leaf names in `expected_moves`.
    const fetchedSig = entry.kind === "git" ? fetchedSignatures?.get(entry.source) : undefined;
    if (fetchedSig) {
      const candidate = signatureCandidate(
        cluster,
        callName,
        fetchedSig,
        {
          name: entry.name,
          source: entry.source,
          version: entry.version,
          kind: entry.kind,
          // an org's git module is internal — same side as the house modules.
          publicRegistry: false,
        },
        clusterArgs,
      );
      if (candidate && exactEnough(fetchedSig, candidate)) out.push(candidate);
      // what its child modules create is not in the signature, so no match there says nothing
      if (candidate || !fetchedSig.callsModules) continue;
    }
    if (opts.exactDuplicate) continue;
    const overlap = keywordOverlap(cluster.resource_types, `${entry.name} ${entry.source}`);
    if (overlap.fraction < MIN_OVERLAP) continue;
    out.push({
      name: entry.name,
      source: entry.source,
      version: entry.version,
      kind: entry.kind,
      match: "name_keyword",
      overlap: Number(overlap.fraction.toFixed(2)),
      covered: overlap.hits,
      publicRegistry: isPublicRegistry(entry.kind, entry.source),
      // An unread module's resource bodies are not available, so the interface
      // was never read and must not be reported as clean. A registry module
      // `terraform init` HAS fetched is a different case: its code is on disk,
      // so the G5 check runs and reports what adopting it would drop. The match
      // stays `name_keyword` and the moves stay a template — reading the
      // interface says nothing about whether the addresses line up, and a
      // registry adoption is behaviour-altering either way.
      unmapped_attributes: registrySignatures?.get(entry.source)
        ? unmappedForCluster(cluster, registrySignatures.get(entry.source) ?? [], clusterArgs)
        : null,
      // An unread module's leaf names cannot be known, so these moves keep the
      // root's own names — a template the agent must correct against the
      // module's real addresses, which is what `unmovable_addresses: null` says.
      expected_moves: movesInto(callName),
      unmovable_addresses: null,
    });
  }
  // strongest candidates first; signature beats keyword at equal overlap, and
  // the org's own module beats a public-registry one that ties both.
  out.sort(compareCandidates);
  const typeCount = cluster.resource_types.length;
  return out.map(({ covered, publicRegistry, ...candidate }, i) => ({
    ...candidate,
    selection_reason:
      i === 0
        ? selectionReason({ ...candidate, covered, publicRegistry }, out[1], typeCount)
        : `${ownBasis({ ...candidate, covered, publicRegistry }, typeCount)}.`,
  }));
}

// --- workspace scan (I/O composition) ------------------------------------------

export interface ExtractionCandidate {
  cluster: ExtractionCluster;
  candidates: CandidateModule[];
}

/** non-recursive resource-type signature of a local module dir. */
function houseModuleSignature(cwd: string, dir: string): HouseModuleSignature {
  return moduleSignature(dir, readDirHcl(cwd, dir), collectModuleInterface(cwd, dir));
}

/**
 * The signature of a module's concatenated root `.tf` text. One reading for
 * every provenance — a dir on disk, or an `org:` module's files read at their
 * pinned tag — so the two cannot answer the same question differently.
 */
function moduleSignature(
  dir: string,
  text: string,
  iface = parseModuleInterface(text),
): HouseModuleSignature {
  return {
    dir,
    resourceTypes: distinctTypes(parseResourceBlocks(text)),
    requiredVariables: iface.variables.filter((v) => v.required).map((v) => v.name),
    resources: parseResourcesWithArgs(text).map((r) => ({
      type: r.type,
      name: r.name,
      argNames: r.argNames,
    })),
    callsModules: parseModuleBlocks(text).length > 0,
  };
}

const MAX_CANDIDATES = 20;

export function findExtractionCandidates(
  cwd: string,
  rawCatalogue: string | undefined,
  /** catalogue source → root `.tf` text of an `org:`-discovered module, read at
   *  its pinned tag by the Action layer (see `ToolState.orgModuleHcl`). */
  orgModuleHcl?: ReadonlyMap<string, string>,
): ExtractionCandidate[] {
  const graph = collectModuleGraph(cwd);
  // A module with no resources has nothing for a cluster to move into, so it
  // cannot be a TARGET — but it stays a module dir for the exclusion below.
  const houseModules = graph.houseModuleDirs
    .map((dir) => houseModuleSignature(cwd, dir))
    .filter((sig) => sig.resourceTypes.length > 0);
  const catalogue = parseModuleCatalogue(rawCatalogue);
  // git catalogue modules whose content `terraform init` already fetched (the
  // repo calls them somewhere and a scan/validate has run) — matched by their
  // real signature below. Absent a fetch, the entry falls back to keyword.
  const fetchedSignatures = new Map<string, HouseModuleSignature>();
  for (const [source, dir] of readFetchedGitModules(cwd).bySource) {
    const sig = houseModuleSignature(cwd, dir);
    if (sig.resourceTypes.length > 0) fetchedSignatures.set(source, sig);
  }
  // `org:` modules, read at the tag their entry pins — the same content init
  // would fetch for that source, so the same signature match. What init DID
  // fetch wins: it is what this tree actually resolves. Never added to the
  // attribution walk, which reads only `.terraform/modules/`.
  for (const [source, text] of orgModuleHcl ?? []) {
    if (fetchedSignatures.has(source)) continue;
    const sig = moduleSignature(source, text);
    if (sig.resourceTypes.length > 0) fetchedSignatures.set(source, sig);
  }
  // registry modules the same fetch put on disk. Their resources feed the G5
  // interface check only — see the `registrySignatures` parameter of matchCluster.
  const registrySignatures = new Map<string, { type: string; argNames: string[] }[]>();
  for (const [source, dir] of readFetchedRegistryModuleDirs(cwd)) {
    const resources = parseResourcesWithArgs(readDirHcl(cwd, dir)).map((r) => ({
      type: r.type,
      argNames: r.argNames,
    }));
    if (resources.length > 0) registrySignatures.set(source, resources);
  }

  const out: ExtractionCandidate[] = [];
  for (const file of walkTfFiles(cwd)) {
    // resources already inside a module dir ARE the module — never re-extract.
    // Checked against every house dir, not just the called ones: a module that
    // has no caller yet is still a module, and offering to extract one out of it
    // is the engine refactoring its own supply.
    if (isInHouseModule(file, graph) !== null) continue;
    let text: string;
    try {
      text = readFileSync(join(cwd, file), "utf8");
    } catch {
      continue;
    }
    const resources = parseResourceBlocks(text);
    // the arguments each root resource SETS — the other half of the G5 check.
    // Read from the same text the clusters come from, so a candidate can never
    // be judged against a stale reading of the file.
    const parsed = parseResourcesWithArgs(text);
    const clusterArgs = new Map(parsed.map((r) => [`${r.type}.${r.name}`, r.argNames] as const));
    // read from the same parse as the arguments, for the same reason: a
    // repetition decides the shape of the `moved {}` blocks the conversion needs.
    const clusterMultiplicity = new Map(
      parsed.map((r) => [`${r.type}.${r.name}`, r.multiplicity] as const),
    );
    const clustered = new Set<string>();
    for (const cluster of clusterResources(file, resources)) {
      for (const r of cluster.resources) clustered.add(`${r.type}.${r.name}`);
      out.push({
        cluster: withRepetitions(cluster, clusterMultiplicity),
        candidates: matchCluster(
          cluster,
          houseModules,
          catalogue,
          clusterArgs,
          fetchedSignatures,
          registrySignatures,
        ),
      });
      if (out.length >= MAX_CANDIDATES) return out;
    }
    // Below-threshold groups: 1–2 resources are not worth AUTHORING a module
    // for, but an inline resource that exactly duplicates a module the repo
    // already trusts is the convergence case the scope promises to detect at
    // any size. Matched in exact-duplication mode (same type set, every address
    // mappable) so a lone bucket is only offered a module that IS a lone bucket.
    const leftovers = new Map<string, ParsedResource[]>();
    for (const r of resources) {
      if (clustered.has(`${r.type}.${r.name}`)) continue;
      pushInto(leftovers, namePrefix(r.name), r);
    }
    for (const [prefix, members] of [...leftovers.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (members.length >= MIN_CLUSTER_SIZE) continue; // would have clustered
      const cluster: ExtractionCluster = {
        file,
        name_prefix: prefix,
        resources: members,
        resource_types: distinctTypes(members),
      };
      const candidates = matchCluster(
        cluster,
        houseModules,
        catalogue,
        clusterArgs,
        fetchedSignatures,
        registrySignatures,
        { exactDuplicate: true },
      );
      if (candidates.length === 0) continue;
      out.push({ cluster: withRepetitions(cluster, clusterMultiplicity), candidates });
      if (out.length >= MAX_CANDIDATES) return out;
    }
  }
  return out;
}

// --- the tool -------------------------------------------------------------------

const ModuleExtractionCandidatesParams = type({});

export function ModuleExtractionCandidatesTool(ctx: LocalToolContext) {
  return tool({
    name: "module_extraction_candidates",
    description:
      "Find clusters of RAW resources that should likely be a module call (M2 modularization-as-" +
      "remediation). Deterministically clusters each root file's resources by shared name prefix " +
      "(falling back to a cohesive whole file), then matches every cluster against the repo's house " +
      "modules (by their REAL resource-type signature, with `required_variables` so you wire the actual " +
      "interface) and the operator's `module_catalogue` — a git catalogue module whose content terraform " +
      "init already fetched, or an `org:` module read at its pinned release tag, is matched by its real " +
      "signature too; otherwise by service keyword. Groups " +
      "BELOW the cluster threshold (1-2 resources) are also offered when they EXACTLY duplicate an " +
      "existing module (same type set, every address mappable) — the convergence case. Each candidate carries " +
      "`expected_moves` — the EXHAUSTIVE `moved {}` mapping for adopting it (every cluster resource → its " +
      "new module address). Files already inside a local module dir are never re-extracted. Refactor " +
      "contract: ONE PR per cluster on a `arkwarden/refactor-*` branch; replace the raw resources with the " +
      "candidate module call; emit every `moved {}` block (use `terraform_generate_moved`, or the " +
      "candidate's `expected_moves`) so state is preserved. A cluster carrying `repetitions` needs a " +
      "decision BEFORE the moves are written: if `count`/`for_each` moves onto the module call, the " +
      "instance key changes position in the address and `expected_moves` (one unindexed block) is WRONG — " +
      "call `terraform_generate_moved` with `instance_keys` and `repetition` (`count`/`for_each`) for " +
      "one block per instance, or keep the " +
      "repetition on the resource and the unindexed block stands. Candidates come back STRONGEST FIRST under a " +
      "total order, each carrying `selection_reason` — generated, naming the runner-up it beat and the test " +
      "that separated them. Put the top candidate's `selection_reason` in the PR body VERBATIM; never " +
      "compose your own justification, because when a cluster had two plausible modules the reviewer's " +
      "first question is why this one, and an answer you wrote is one nobody can check. A reason saying " +
      "INDISTINGUISHABLE means the detector could not separate the two at all — raise that as an open " +
      "question for the reviewer instead of presenting the pick as considered. Then PROVE behaviour-equivalence with " +
      "`terraform_equivalence_check` (keys-free — zero uncovered moves, resource set + argument names " +
      "preserved, validate + fmt clean) and, when a plan bundle was supplied, corroborate with " +
      "`terraform_plan` (`refactor_safe: true`). A missing required variable is a PR question for the " +
      "reviewer, never a guessed value. Every candidate also carries `unmapped_attributes` — arguments the " +
      "cluster SETS that the module does not, which adopting it would silently drop (`null` means the module " +
      "is external and its interface was not read, NOT that it is clean). A non-empty list, or any entry in " +
      "the top-level `partial_interfaces`, means DECLINE or extend the module first; never delete the " +
      "argument to make the shapes match.",
    parameters: ModuleExtractionCandidatesParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const library = libraryScope(cwd);
      const candidates = findExtractionCandidates(
        cwd,
        ctx.payload.moduleCatalogue,
        ctx.toolState.orgModuleHcl,
      )
        .filter((c) => ctx.payload.refactorExamples || !isExamplePath(c.cluster.file))
        .map((c) => ({ ...reportOnly(library(c.cluster.file)), ...c }));
      const matched = candidates.filter((c) => c.candidates.length > 0);
      // Record every candidate's reason, keyed by source, for create_pull_request:
      // when a refactor PR's diff adopts one of these modules and the agent left
      // the reason out of the body, the PR tool appends it — "the reason stated
      // in the PR" enforced in code rather than left to the prompt. First
      // occurrence wins: clusters come strongest-first, and one source's reason
      // differs across clusters only in the runner-up clause.
      const reasons: Record<string, string> = {};
      for (const c of candidates)
        for (const candidate of c.candidates)
          if (!(candidate.source in reasons))
            reasons[candidate.source] = candidate.selection_reason;
      if (Object.keys(reasons).length > 0)
        scanSessionOf(ctx.toolState).extractionSelectionReasons = reasons;
      // G5, the pre-edit half. Clustering needs ≥3 related resources, but a
      // partial interface is dangerous at any size — a single bucket losing
      // `object_lock_enabled` is unrecoverable, and object lock cannot be
      // enabled after creation. So this is scanned independently rather than
      // ridden in on a cluster.
      const partialInterfaces = findPartialInterfaces(cwd);
      log.info(
        `» module_extraction_candidates: ${candidates.length} cluster(s), ${matched.length} with a module match` +
          (partialInterfaces.length > 0
            ? `, ${partialInterfaces.length} partial-interface block(s)`
            : ""),
      );
      return toolOk({
        cluster_count: candidates.length,
        matched_count: matched.length,
        candidates,
        partial_interfaces: partialInterfaces,
        note:
          candidates.length === 0
            ? "no extraction-worthy resource clusters found (root files with ≥3 related raw resources, and no smaller group exactly duplicating an existing module)"
            : "prove any refactor with terraform_equivalence_check (keys-free; every candidate's `expected_moves` must all be present) and, when a plan bundle was supplied, terraform_plan (refactor_safe must be true)",
        // Both lists are capped, and a full page must not read as a complete
        // one — "nothing else was found" and "we stopped looking" are different
        // answers, and only one of them means the tree is clean.
        ...(candidates.length >= MAX_CANDIDATES
          ? {
              candidates_truncated: `stopped at ${MAX_CANDIDATES} clusters — more may exist. Convert these, then re-run.`,
            }
          : {}),
        ...(partialInterfaces.length >= MAX_PARTIAL_INTERFACE_FINDINGS
          ? {
              partial_interfaces_truncated: `stopped at ${MAX_PARTIAL_INTERFACE_FINDINGS} findings — more may exist. This list is NOT exhaustive; a module absent from it was not necessarily checked.`,
            }
          : {}),
        ...(partialInterfaces.length > 0
          ? {
              partial_interface_note:
                "DECLINE OR FLAG — do not convert these. The named module does not set the listed arguments, " +
                "so adopting it drops them silently and the equivalence proof cannot see the loss (the argument " +
                "is gone from both sides). Either extend the module to expose them and say so in the PR, or " +
                "leave the resources alone. Deleting the argument to make the shapes match is never the fix.",
            }
          : {}),
      });
    }),
  });
}
