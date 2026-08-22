/**
 * Modularization-as-remediation (M2, the example-estate pattern) — DETECTION.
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

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import {
  collectModuleGraph,
  collectModuleInterface,
  isInLocalModule,
  type ModuleCatalogueEntry,
  type ModuleSourceKind,
  parseModuleCatalogue,
  walkTfFiles,
} from "#app/mcp/modules";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { findPartialInterfaces, unmappedArguments } from "#app/mcp/terraform/partialInterface";
import { generateMovedBlocks, type MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import { parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";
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
  const re = /(?:^|\n)\s*resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const resourceType = m[1];
    const name = m[2];
    if (resourceType !== undefined && name !== undefined) {
      out.push({ type: resourceType, name });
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
}

function distinctTypes(resources: ParsedResource[]): string[] {
  return [...new Set(resources.map((r) => r.type))].sort();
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
  source: string;
  version: string | null;
  kind: ModuleSourceKind;
  /** how the match was made: a house module's actual resource types, or a
   * catalogue module's name matching the cluster's service keywords. */
  match: "resource_signature" | "name_keyword";
  /** fraction of the cluster's resource types the candidate covers (signature
   * matches) or whose service keyword hits the candidate's name (keyword). */
  overlap: number;
  /** house modules only — what the call site must wire up. */
  required_variables?: string[];
  /**
   * Arguments the cluster SETS that this module cannot carry — the G5
   * partial-interface check. A non-empty list means adopting the candidate
   * silently drops configuration, so the refactor must be declined or the
   * module extended first; it is never something to fix by deleting the
   * argument.
   *
   * `null` means NOT CHECKED, and the distinction is the point. A registry or
   * git module's resource bodies are not in this repo, so nothing was read and
   * `[]` would claim a clean interface on the strength of never having looked.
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
   * `null` means NOT CHECKED — a registry or git module's resource bodies are
   * not in this repo, so nothing was read.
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
}

/** fraction of cluster types present in the module's own resource-type set. */
function signatureOverlap(clusterTypes: string[], moduleTypes: string[]): number {
  if (clusterTypes.length === 0) return 0;
  const moduleSet = new Set(moduleTypes);
  const hit = clusterTypes.filter((t) => moduleSet.has(t)).length;
  return hit / clusterTypes.length;
}

/** fraction of cluster types with ≥1 service keyword in the candidate's name/source. */
function keywordOverlap(clusterTypes: string[], haystack: string): number {
  if (clusterTypes.length === 0) return 0;
  const target = haystack.toLowerCase();
  const hit = clusterTypes.filter((t) =>
    serviceKeywords(t).some((kw) => target.includes(kw)),
  ).length;
  return hit / clusterTypes.length;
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
export function suggestedCallName(cluster: ExtractionCluster): string {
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

export function matchCluster(
  cluster: ExtractionCluster,
  houseModules: HouseModuleSignature[],
  catalogue: ModuleCatalogueEntry[],
  clusterArgs?: Map<string, string[]>,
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

  const out: CandidateModule[] = [];
  for (const house of houseModules) {
    const overlap = signatureOverlap(cluster.resource_types, house.resourceTypes);
    if (overlap < MIN_OVERLAP) continue;
    const name = house.dir.split("/").filter(Boolean).pop() ?? house.dir;
    const mapped = movesIntoHouse(cluster, callName, house);
    out.push({
      name,
      source: `./${house.dir}`,
      version: null,
      kind: "local",
      match: "resource_signature",
      overlap: Number(overlap.toFixed(2)),
      required_variables: house.requiredVariables,
      // G5. Only house modules can be checked — their resource bodies are in
      // this repo. See [[CandidateModule.unmapped_attributes]] for why the
      // others report null rather than an empty list.
      unmapped_attributes: clusterArgs
        ? [
            ...new Set(
              cluster.resources.flatMap((r) =>
                unmappedArguments(
                  {
                    type: r.type,
                    name: r.name,
                    argNames: clusterArgs.get(`${r.type}.${r.name}`) ?? [],
                  },
                  house.resources,
                ).map((u) => u.name),
              ),
            ),
          ].sort()
        : null,
      expected_moves: mapped.moves,
      unmovable_addresses: mapped.unmovable,
    });
  }
  for (const entry of catalogue) {
    // local catalogue entries are house modules — already covered by signature.
    if (entry.kind === "local") continue;
    const overlap = keywordOverlap(cluster.resource_types, `${entry.name} ${entry.source}`);
    if (overlap < MIN_OVERLAP) continue;
    out.push({
      name: entry.name,
      source: entry.source,
      version: entry.version,
      kind: entry.kind,
      match: "name_keyword",
      overlap: Number(overlap.toFixed(2)),
      // a registry/git module's resource bodies are not in this repo, so the
      // interface was never read and must not be reported as clean.
      unmapped_attributes: null,
      // A registry/git module's resource bodies are not in this repo, so the
      // leaf names cannot be read and these moves keep the root's own names —
      // a template the agent must correct against the module's real addresses,
      // which is what `unmovable_addresses: null` says.
      expected_moves: movesInto(callName),
      unmovable_addresses: null,
    });
  }
  // strongest candidates first; signature beats keyword at equal overlap.
  return out.sort((a, b) => {
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (a.match !== b.match) return a.match === "resource_signature" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

// --- workspace scan (I/O composition) ------------------------------------------

export interface ExtractionCandidate {
  cluster: ExtractionCluster;
  candidates: CandidateModule[];
}

/** non-recursive resource-type signature of a local module dir. */
function houseModuleSignature(cwd: string, dir: string): HouseModuleSignature {
  let text = "";
  try {
    for (const f of readdirSync(join(cwd, dir))) {
      if (!f.endsWith(".tf")) continue;
      try {
        text += `${readFileSync(join(cwd, dir, f), "utf8")}\n`;
      } catch {
        /* skip unreadable file */
      }
    }
  } catch {
    /* missing dir → empty signature */
  }
  return {
    dir,
    resourceTypes: distinctTypes(parseResourceBlocks(text)),
    requiredVariables: collectModuleInterface(cwd, dir)
      .variables.filter((v) => v.required)
      .map((v) => v.name),
    resources: parseResourcesWithArgs(text).map((r) => ({
      type: r.type,
      name: r.name,
      argNames: r.argNames,
    })),
  };
}

const MAX_CANDIDATES = 20;

export function findExtractionCandidates(
  cwd: string,
  rawCatalogue: string | undefined,
): ExtractionCandidate[] {
  const graph = collectModuleGraph(cwd);
  const houseModules = graph.localModuleDirs.map((d) => houseModuleSignature(cwd, d.dir));
  const catalogue = parseModuleCatalogue(rawCatalogue);

  const out: ExtractionCandidate[] = [];
  for (const file of walkTfFiles(cwd)) {
    // resources already inside a module dir ARE the module — never re-extract.
    if (isInLocalModule(file, graph)) continue;
    let text: string;
    try {
      text = readFileSync(join(cwd, file), "utf8");
    } catch {
      continue;
    }
    // the arguments each root resource SETS — the other half of the G5 check.
    // Read from the same text the clusters come from, so a candidate can never
    // be judged against a stale reading of the file.
    const clusterArgs = new Map(
      parseResourcesWithArgs(text).map((r) => [`${r.type}.${r.name}`, r.argNames] as const),
    );
    for (const cluster of clusterResources(file, parseResourceBlocks(text))) {
      out.push({
        cluster,
        candidates: matchCluster(cluster, houseModules, catalogue, clusterArgs),
      });
      if (out.length >= MAX_CANDIDATES) return out;
    }
  }
  return out;
}

// --- the tool -------------------------------------------------------------------

export const ModuleExtractionCandidatesParams = type({});

export function ModuleExtractionCandidatesTool(ctx: LocalToolContext) {
  return tool({
    name: "module_extraction_candidates",
    description:
      "Find clusters of RAW resources that should likely be a module call (M2 modularization-as-" +
      "remediation). Deterministically clusters each root file's resources by shared name prefix " +
      "(falling back to a cohesive whole file), then matches every cluster against the repo's house " +
      "modules (by their REAL resource-type signature, with `required_variables` so you wire the actual " +
      "interface) and the operator's `module_catalogue` (by service keyword). Each candidate carries " +
      "`expected_moves` — the EXHAUSTIVE `moved {}` mapping for adopting it (every cluster resource → its " +
      "new module address). Files already inside a local module dir are never re-extracted. Refactor " +
      "contract: ONE PR per cluster on a `infraweaver/refactor-*` branch; replace the raw resources with the " +
      "candidate module call; emit every `moved {}` block (use `terraform_generate_moved`, or the " +
      "candidate's `expected_moves`) so state is preserved; then PROVE behaviour-equivalence with " +
      "`terraform_equivalence_check` (keys-free — zero uncovered moves, resource set + argument names " +
      "preserved, validate + fmt clean) and, when cloud creds are present, corroborate with " +
      "`terraform_plan` (`refactor_safe: true`). A missing required variable is a PR question for the " +
      "reviewer, never a guessed value. Every candidate also carries `unmapped_attributes` — arguments the " +
      "cluster SETS that the module does not, which adopting it would silently drop (`null` means the module " +
      "is external and its interface was not read, NOT that it is clean). A non-empty list, or any entry in " +
      "the top-level `partial_interfaces`, means DECLINE or extend the module first; never delete the " +
      "argument to make the shapes match.",
    parameters: ModuleExtractionCandidatesParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const candidates = findExtractionCandidates(cwd, ctx.payload.moduleCatalogue);
      const matched = candidates.filter((c) => c.candidates.length > 0);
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
            ? "no extraction-worthy resource clusters found (root files with ≥3 related raw resources)"
            : "prove any refactor with terraform_equivalence_check (keys-free; every candidate's `expected_moves` must all be present) and, when cloud creds exist, terraform_plan (refactor_safe must be true)",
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
