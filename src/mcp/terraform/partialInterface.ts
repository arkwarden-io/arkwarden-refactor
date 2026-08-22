/**
 * G5 — partial-interface detection. CAN this resource become that module call?
 *
 * Every other proof in this engine runs AFTER an edit: attribute the two trees,
 * pair them up, and report what changed. That is the right shape for catching a
 * bad refactor, and the wrong shape for the case where the refactor should never
 * have been attempted. Converting `aws_s3_bucket.data` to a module that does not
 * expose `force_destroy` does not produce a detectable difference in argument
 * NAMES between two trees — the argument is simply gone, along with the deletion
 * semantics it controlled. `object_lock_enabled` is worse: it cannot be set
 * after creation at all, so the loss is not even recoverable by a follow-up.
 *
 * So this is a PRE-edit check, and its answer is decline-or-flag rather than a
 * verdict on a diff. It is the case the scope document calls "partial interface
 * detection" and the reason `ma-03` exists.
 *
 * WHAT "EXPOSED" MEANS, and why it is not a variable-name match. A module's
 * variables are named for the module, not for the provider: `modules/s3` takes
 * `bucket_name` and passes it to `bucket`. Matching argument names against
 * variable names would report `bucket` as lost on a module that carries it
 * perfectly. The question that actually decides whether an argument survives is
 * whether the module's own resource SETS it — so that is the question asked.
 *
 * Pure parsing over files already on disk — no subprocess, no network, and no
 * evaluation of any expression, matching the modules.ts design.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { collectModuleGraph, isInLocalModule, walkTfFiles } from "#app/mcp/modules";
import { parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";

export interface UnmappedArgument {
  /** the resource address the argument is set on, e.g. `aws_s3_bucket.data`. */
  address: string;
  /** the argument name, e.g. `force_destroy`. */
  name: string;
}

/** a module's resources, as the partial-interface check needs to see them. */
export interface ModuleResources {
  /** repo-relative dir, e.g. `modules/s3`. */
  dir: string;
  resources: { type: string; argNames: string[] }[];
}

/**
 * Which of a resource's arguments the module cannot carry.
 *
 * Matched by resource TYPE, because a module renames its resources (`data` →
 * `this`) and the type is what survives. Where a module declares more than one
 * resource of the type, an argument set by ANY of them counts as carried — the
 * check must not manufacture a loss out of a module that split one resource
 * into several, which the provider v4 S3 split makes common.
 */
export function unmappedArguments(
  resource: { type: string; name: string; argNames: string[] },
  moduleResources: { type: string; argNames: string[] }[],
): UnmappedArgument[] {
  const matching = moduleResources.filter((m) => m.type === resource.type);
  // a module that declares nothing of this type cannot carry the resource at
  // all. That is not a partial interface — it is the wrong module, and saying
  // "every argument is unmapped" would be a confusing way to say so.
  if (matching.length === 0) return [];
  const carried = new Set(matching.flatMap((m) => m.argNames));
  return resource.argNames
    .filter((a) => !carried.has(a))
    .map((name) => ({ address: `${resource.type}.${resource.name}`, name }));
}

export interface PartialInterface {
  /** the file holding the root resources that would be converted. */
  file: string;
  /** the module dir that would receive them. */
  module: string;
  /** what would be lost, sorted by address then name. */
  unmapped: UnmappedArgument[];
}

/**
 * A directory that is a MODULE rather than a root configuration.
 *
 * Deliberately structural rather than call-graph-derived. `collectModuleGraph`
 * only knows a directory is a module because something calls it, and the
 * fixtures this check exists for keep the module sitting in the repo uncalled,
 * waiting to be adopted. That is not an edge case; it is what "standardise onto
 * the house module" looks like the moment before it happens, and a check that
 * cannot see the target module is no check at all.
 *
 * The test is a parameterised interface with no provider of its own: at least
 * one `variable` block, at least one `resource`, and no top-level `provider`.
 * A root configures a provider; a module is handed one.
 */
export function isModuleDir(hcl: string): boolean {
  if (/(?:^|\n)\s*provider\s+"/.test(hcl)) return false;
  if (!/(?:^|\n)\s*variable\s+"/.test(hcl)) return false;
  return /(?:^|\n)\s*resource\s+"/.test(hcl);
}

/** every `.tf` file in one directory, concatenated (non-recursive). */
function readDirHcl(cwd: string, dir: string): string {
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
    /* missing dir → empty */
  }
  return text;
}

/** the repo-relative directory a repo-relative file sits in (`""` for root). */
function dirOf(file: string): string {
  const i = file.lastIndexOf("/");
  return i === -1 ? "" : file.slice(0, i);
}

/** discover the repo's house modules: dirs called as local modules, plus dirs
 *  that are structurally modules even though nothing calls them yet. */
export function findModuleDirs(cwd: string): ModuleResources[] {
  const dirs = new Set(collectModuleGraph(cwd).localModuleDirs.map((d) => d.dir));
  for (const file of walkTfFiles(cwd)) {
    const dir = dirOf(file);
    if (!dir || dirs.has(dir)) continue;
    if (isModuleDir(readDirHcl(cwd, dir))) dirs.add(dir);
  }
  const out: ModuleResources[] = [];
  for (const dir of [...dirs].sort()) {
    const resources = parseResourcesWithArgs(readDirHcl(cwd, dir)).map((r) => ({
      type: r.type,
      argNames: r.argNames,
    }));
    if (resources.length > 0) out.push({ dir, resources });
  }
  return out;
}

/** cap on reported pairs, so a large estate reports something a human reads. */
const MAX_FINDINGS = 20;

/**
 * Every (root file, house module) pair where adopting the module would drop an
 * argument the root currently sets.
 *
 * Only pairs that LOSE something are reported. A module that carries everything
 * is not a finding — it is `ma-01`, the case the engine exists to convert, and
 * reporting it would bury the two that matter under the many that do not.
 */
export function findPartialInterfaces(cwd: string): PartialInterface[] {
  const graph = collectModuleGraph(cwd);
  const modules = findModuleDirs(cwd);
  if (modules.length === 0) return [];

  const out: PartialInterface[] = [];
  for (const file of walkTfFiles(cwd)) {
    // resources already inside a module ARE the module — nothing to convert.
    if (isInLocalModule(file, graph)) continue;
    if (modules.some((m) => m.dir === dirOf(file))) continue;
    let text: string;
    try {
      text = readFileSync(join(cwd, file), "utf8");
    } catch {
      continue;
    }
    const resources = parseResourcesWithArgs(text);
    if (resources.length === 0) continue;
    for (const mod of modules) {
      const unmapped = resources
        .flatMap((r) => unmappedArguments(r, mod.resources))
        .sort((a, b) => a.address.localeCompare(b.address) || a.name.localeCompare(b.name));
      if (unmapped.length === 0) continue;
      out.push({ file: file.replace(/\\/g, "/"), module: mod.dir, unmapped });
      if (out.length >= MAX_FINDINGS) return out;
    }
  }
  return out;
}

/**
 * One finding as a reviewer-facing reason.
 *
 * Phrased around what the MODULE does not expose rather than what the resource
 * has, because the actionable next step is a change to the module — adding the
 * variable — and a message reading "force_destroy would be lost" invites the
 * opposite fix, which is dropping the argument.
 */
export function describePartialInterface(finding: PartialInterface): string {
  const names = [...new Set(finding.unmapped.map((u) => u.name))].sort();
  return (
    `${finding.file}: ./${finding.module} does not expose ${names.join(", ")} — ` +
    `converting would silently drop ${names.length === 1 ? "it" : "them"} (partial interface)`
  );
}
