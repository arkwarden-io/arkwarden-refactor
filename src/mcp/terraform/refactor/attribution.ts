/**
 * Which module instance owns which address.
 *
 * A resource declared in `modules/s3` does not live at `aws_s3_bucket.this` —
 * it lives at `module.data.aws_s3_bucket.this`, once per call, and at
 * `module.env["dev"].module.data.aws_s3_bucket.this` when the call itself is
 * multiplied. Working that out is a graph walk over the whole tree: read every
 * directory's module calls, follow the local ones (and the git ones whose
 * fetched content the caller supplied), and carry each call's multiplicity
 * down into the addresses it produces.
 *
 * It is separated from [[equivalence]] because it answers a question about ONE
 * tree. The proof compares two, and keeping "what does this tree contain" apart
 * from "did these two trees stay equivalent" is what makes the second one
 * readable.
 *
 * BOUNDED DELIBERATELY. A module cycle or a generated fan-out could otherwise
 * walk forever or allocate without limit, and this runs inside a CI step on
 * someone else's repository. Both caps are stated as constants and both stop
 * the walk rather than throwing — a truncated attribution makes the proof
 * refuse, which is the safe direction.
 */

import { posix } from "node:path";
import { parseModuleBlocks } from "#app/mcp/modules";
import { type MovedBlock, parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";
import {
  type Multiplicity,
  moduleCallMultiplicity,
  moduleCallProviders,
  parseResourcesWithArgs,
  type ResourceRef,
} from "#app/mcp/terraform/refactor/resources";
import type { FetchedModules } from "#app/mcp/terraform/refactor/workspace";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { pushInto } from "#app/utils/collect";

/**
 * A resolved `module "<name>" { source = "./dir" }` call.
 *
 * LOCAL sources always resolve here. A GIT source resolves only when the
 * caller supplies the content `terraform init` fetched for it (see
 * [[readFetchedGitModules]]) — matched on the verbatim source string, ref
 * included, so a ref change between two trees never silently resolves to one
 * side's content. A REGISTRY module never resolves: adopting a third-party
 * module is an ALTERING change this proof declines rather than blesses, and an
 * unresolved source of any kind contributes nothing rather than a guess.
 */
interface ModuleCall {
  /** repo-relative posix dir the source resolves to. */
  dir: string;
  callName: string;
  /** the CALL's own `count`/`for_each` — the outer half of the effective
   *  multiplicity chain. See [[Multiplicity]]. */
  multiplicity: Multiplicity | null;
  /** the CALL's `providers` map, or null when it passes none — the module then
   *  inherits the caller's default configurations. See [[parseProvider]]. */
  providers: Map<string, string> | null;
}

/** a module's name for a provider configuration → the root's, or null when the
 *  module cannot reach that configuration at all. */
type ProviderScope = (local: string) => string | null;

/** the scope inside a module called with `providers` (or without it). Without
 *  the map a module inherits only the caller's DEFAULT configurations; an
 *  aliased one must be passed explicitly. */
function childScope(parent: ProviderScope, providers: Map<string, string> | null): ProviderScope {
  if (providers === null) return (local) => (local.includes(".") ? null : parent(local));
  return (local) => {
    const passed = providers.get(local);
    return passed === undefined ? null : parent(passed);
  };
}

/** the configuration a resource is managed through, as the root names it. */
function effectiveProvider(
  r: { type: string; provider: string | null },
  scope: ProviderScope,
): string {
  // a resource with no `provider` uses the default configuration of the
  // provider its type names: `aws_s3_bucket` → `aws`
  const local = r.provider ?? r.type.split("_")[0] ?? r.type;
  return scope(local) ?? `${local} (not passed to this module)`;
}

/** one `.tf` file, parsed once — everything the attribution walk needs. */
interface ParsedFile {
  /** the directory the file lives in. For Terraform this IS the module: a
   *  configuration is a directory of `.tf` files and never recurses into
   *  subdirectories. */
  dir: string;
  resources: ReturnType<typeof parseResourcesWithArgs>;
  calls: ModuleCall[];
  moved: MovedBlock[];
}

function parseTree(
  files: SourceFile[],
  fetchedBySource?: Map<string, string>,
): Map<string, ParsedFile[]> {
  const byDir = new Map<string, ParsedFile[]>();
  for (const f of files) {
    const dir = posix.dirname(f.path);
    const callMultiplicity = moduleCallMultiplicity(f.hcl);
    const callProviders = moduleCallProviders(f.hcl);
    const calls: ModuleCall[] = [];
    for (const block of parseModuleBlocks(f.hcl)) {
      const targetDir =
        block.kind === "local"
          ? posix.normalize(posix.join(dir, block.source)).replace(/\/+$/, "")
          : block.kind === "git"
            ? (fetchedBySource?.get(block.source) ?? null)
            : null;
      if (targetDir === null) continue;
      calls.push({
        dir: targetDir,
        callName: block.name,
        multiplicity: callMultiplicity.get(block.name) ?? null,
        providers: callProviders.get(block.name) ?? null,
      });
    }
    const parsed: ParsedFile = {
      dir,
      resources: parseResourcesWithArgs(f.hcl),
      calls,
      moved: parseMovedBlocks(f.hcl),
    };
    pushInto(byDir, dir, parsed);
  }
  return byDir;
}

/** every directory some local `module` block in this tree points at. Parses only
 *  the `module` blocks; the full tree parse happens once, inside the walk. */
function localModuleTargets(files: SourceFile[]): Set<string> {
  const dirs = new Set<string>();
  for (const f of files) {
    const dir = posix.dirname(f.path);
    for (const block of parseModuleBlocks(f.hcl)) {
      if (block.kind !== "local") continue;
      dirs.add(posix.normalize(posix.join(dir, block.source)).replace(/\/+$/, ""));
    }
  }
  return dirs;
}

/** A module call graph deeper than this is not something a static read should
 *  keep expanding; it is reported as unattributable instead. */
const MAX_MODULE_DEPTH = 12;

/** and a call graph wider than this — `attributeAddresses` expands a module
 *  ONCE PER CALL PATH, which is correct but multiplicative. */
const MAX_ATTRIBUTED_RESOURCES = 50_000;

export interface Attribution {
  resources: ResourceRef[];
  /** addresses that could not be attributed deterministically — a call cycle or
   *  a graph past the expansion limits. Non-empty means `unverifiable`, never a
   *  guess. */
  ambiguous: string[];
  /** the root modules found: repo-relative posix dirs whose `.tf` files no local
   *  `module` block points at. Each root has its OWN state and its own address
   *  space. */
  roots: string[];
  /** every `moved {}` block, resolved to the root it acts in and prefixed with
   *  the module path it was found under. A `moved` block inside a module applies
   *  once per caller, with that caller's prefix — this is where that happens. */
  moved: MovedBlock[];
  /** module directories nothing in THIS tree instantiates. Their resources are
   *  in no state and are deliberately excluded; listed so the exclusion is
   *  visible rather than silent. */
  uninstantiated: string[];
}

/**
 * Attribute every resource in a file tree to its root module and full address.
 *
 * THE ADDRESS SPACE IS PER-ROOT, and that is the whole design. A Terraform
 * address is only unique inside the configuration whose state holds it:
 * `module.data.aws_s3_bucket.this` under `env/dev` and the identical string
 * under `env/prod` are two different objects in two different state files.
 * Flattening them into one namespace makes a `moved {}` block in one root look
 * like it covers a relocation in another, so `ResourceRef.root` carries the
 * qualifier and every comparison is scoped by it.
 *
 * A module is expanded ONCE PER CALL PATH rather than once per directory. Three
 * roots calling `modules/s3` produce three sets of resources, because that is
 * what Terraform produces — the previous reading, which refused to attribute any
 * module with more than one caller, could not see the commonest shape there is
 * (one module shared across environments).
 *
 * `moduleDirs` extends the set of directories treated as modules beyond those
 * this tree calls. That matters when comparing two trees: a directory the AFTER
 * tree instantiates is a module in the BEFORE tree too, even though nothing
 * called it yet. Without it, a module added to the repo in an earlier commit
 * reads as a root full of resources that the refactor then "deleted". Use
 * `attributePair` rather than passing this by hand.
 *
 * Pure.
 */
export function attributeAddresses(
  files: SourceFile[],
  opts: { moduleDirs?: Iterable<string>; fetchedBySource?: Map<string, string> } = {},
): Attribution {
  const byDir = parseTree(files, opts.fetchedBySource);
  const moduleDirs = new Set<string>(opts.moduleDirs ?? []);
  for (const parsed of byDir.values())
    for (const p of parsed) for (const c of p.calls) moduleDirs.add(c.dir);

  const roots = [...byDir.keys()].filter((d) => !moduleDirs.has(d)).sort();

  const resources: ResourceRef[] = [];
  const moved: MovedBlock[] = [];
  const ambiguous = new Set<string>();
  const reached = new Set<string>();

  const visit = (
    dir: string,
    root: string,
    prefix: string,
    chain: Multiplicity[],
    path: string[],
    scope: ProviderScope,
  ): void => {
    if (path.includes(dir)) {
      ambiguous.add(`${root}: module call cycle ${[...path, dir].join(" -> ")}`);
      return;
    }
    if (path.length >= MAX_MODULE_DEPTH) {
      ambiguous.add(`${root}: module nesting deeper than ${MAX_MODULE_DEPTH} at ${dir}`);
      return;
    }
    if (resources.length >= MAX_ATTRIBUTED_RESOURCES) {
      ambiguous.add(`attribution stopped at ${MAX_ATTRIBUTED_RESOURCES} resources`);
      return;
    }
    reached.add(dir);
    for (const p of byDir.get(dir) ?? []) {
      for (const r of p.resources) {
        const key = `${r.type}.${r.name}`;
        resources.push({
          root,
          address: `${prefix}${key}`,
          key,
          type: r.type,
          name: r.name,
          argNames: r.argNames,
          multiplicity: r.multiplicity
            ? [...chain, { ...r.multiplicity, at: "resource" as const }]
            : chain,
          provider: effectiveProvider(r, scope),
        });
      }
      for (const mv of p.moved) {
        moved.push({ root, from: `${prefix}${mv.from}`, to: `${prefix}${mv.to}` });
      }
      for (const c of p.calls) {
        // a local source with no `.tf` files in the tree (unfetched, or outside
        // the scanned subtree) contributes nothing rather than a fabricated
        // address.
        if (!byDir.has(c.dir)) continue;
        visit(
          c.dir,
          root,
          `${prefix}module.${c.callName}.`,
          c.multiplicity ? [...chain, { ...c.multiplicity, at: "module" as const }] : chain,
          [...path, dir],
          childScope(scope, c.providers),
        );
      }
    }
  };

  // at a root every configuration is its own name
  for (const root of roots) visit(root, root, "", [], [], (local) => local);

  const uninstantiated = [...byDir.keys()].filter((d) => !reached.has(d)).sort();
  return { resources, ambiguous: [...ambiguous].sort(), roots, moved, uninstantiated };
}

/**
 * Attribute a before/after pair together.
 *
 * The only reason this exists rather than two independent calls: whether a
 * directory is a MODULE or a ROOT is a property of the change, not of one
 * snapshot. `ma-04` is the canonical case — `modules/bucket` sits in the repo
 * uncalled before the refactor and is instantiated after it. Read alone, the
 * before tree has no reason to think that directory is a module, so its
 * resources would be attributed to a root of their own and then reported as
 * DELETED by a refactor that did nothing of the kind.
 *
 * Taking the union of both trees' module targets settles it symmetrically and
 * without a heuristic: a directory either tree instantiates is a module in both.
 *
 * `fetched` extends the same symmetry to git-sourced calls: the content
 * `terraform init` fetched is injected into BOTH trees (so a call present on
 * either side resolves to the same pinned content), and every fetched dir is a
 * module dir even in the tree that does not call it — otherwise the before
 * tree of an adoption would read the fetched files as a root full of
 * resources the refactor then "added".
 */
export function attributePair(
  beforeFiles: SourceFile[],
  afterFiles: SourceFile[],
  fetched?: FetchedModules,
): { before: Attribution; after: Attribution } {
  const moduleDirs = new Set([
    ...localModuleTargets(beforeFiles),
    ...localModuleTargets(afterFiles),
    ...(fetched?.dirs ?? []),
  ]);
  const withFetched = (files: SourceFile[]): SourceFile[] => {
    if (!fetched || fetched.files.length === 0) return files;
    const present = new Set(files.map((f) => f.path));
    return [...files, ...fetched.files.filter((f) => !present.has(f.path))];
  };
  const opts = fetched ? { moduleDirs, fetchedBySource: fetched.bySource } : { moduleDirs };
  return {
    before: attributeAddresses(withFetched(beforeFiles), opts),
    after: attributeAddresses(withFetched(afterFiles), opts),
  };
}
