/**
 * Where a `moved {}` block leads: the resource its `to` names, found by walking the module calls.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { isTerraformSource } from "#app/mcp/guardrails/gitTrees";
import { type Binary, filesLoadedBy } from "#app/mcp/guardrails/lifecycleGuard";
import { evaluate, type ModuleScope } from "#app/mcp/guardrails/moduleSwitch";
import type { RegistryModules } from "#app/mcp/guardrails/registryModules";
import { isTfJsonPath, tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import {
  type Multiplicity,
  moduleCallMultiplicity,
  parseResourcesWithArgs,
} from "#app/mcp/terraform/refactor/resources";
import {
  addressKey,
  isExactVersion,
  isModuleAddress,
  moduleHops,
  parseBlocks,
  parseModuleBlocks,
  stripIndices,
  topLevelEntries,
} from "#app/scan/index";

interface ConfigFile {
  path: string;
  hcl: string;
}

export interface MovedTarget {
  /** the files of the directory that declares the resource, as `binary` loads them */
  files: readonly ConfigFile[];
  leaf: string;
  /** the resource is declared inside a registry module */
  registry: boolean;
}

/** the Terraform files of a directory of the checkout; none when it cannot be read */
function filesOnDisk(dir: string): ConfigFile[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && isTerraformSource(e.name))
      .flatMap((e) => {
        const text = readFileSync(join(dir, e.name), "utf-8");
        // a JSON file that cannot be read declares no target, so a move to it covers nothing
        const hcl = isTfJsonPath(e.name) ? tfJsonToHcl(text) : text;
        return hcl === null ? [] : [{ path: e.name, hcl }];
      });
  } catch {
    return [];
  }
}

function argumentsOf(files: readonly ConfigFile[], call: string): Map<string, string> {
  const args = new Map<string, string>();
  for (const block of files.flatMap((f) => parseBlocks(f.hcl, ["module"]))) {
    if (block.labels[0] !== call) continue;
    for (const entry of topLevelEntries(block.body)) {
      // a value cut short is kept as text that has no value
      if (entry.kind === "attr") args.set(entry.name, entry.complete ? (entry.value ?? "") : "");
    }
  }
  return args;
}

/** Why the instance `to` names may not be there, or null when the module's source shows that it is. */
function whyNoInstance(
  to: string,
  multiplicity: Multiplicity | null,
  scope: ModuleScope,
): string | null {
  const index = /\[(.+)\]$/.exec(to)?.[1];
  if (multiplicity === null) {
    return index === undefined ? null : `${to} has an instance key, and the resource has none`;
  }
  if (multiplicity.kind === "for_each") {
    return "the resource has for_each in the module, so its keys are known only from a plan";
  }
  const count = evaluate(multiplicity.expression, scope);
  if (typeof count !== "number") {
    return `the module sets count = ${multiplicity.expression.replace(/\s+/g, " ").slice(0, 120)}, which cannot be worked out from the call without a plan`;
  }
  if (count < 1) return "with the inputs of this call the module does not create the resource";
  if (index === undefined) return `the resource has count in the module: write to = ${to}[0]`;
  return /^\d+$/.test(index) && Number(index) < count
    ? null
    : `the module creates ${count} of the resource, so there is no [${index}]`;
}

/**
 * Find the target of a `moved {}` block in the tree being pushed. `to` is walked from the directory
 * holding the block: each `module.X` hop must be a call in that directory, whose source holds the
 * next, and the final `<type>.<name>` must be a resource declared where the walk ends. Only the
 * files `binary` loads count.
 *
 * A LOCAL call is followed on disk. A REGISTRY call is followed when it pins one exact version and
 * the engine has read that version ({@link RegistryModules}); there, the call must also be shown
 * to create the instance `to` names, because published modules switch their resources with inputs.
 * A git module is not followed.
 *
 * Returns null for a target that is not there, and a sentence for one in a registry module that
 * could not be confirmed.
 */
export function resolveMovedTarget(
  root: string,
  dir: string,
  to: string,
  binary: Binary,
  modules: RegistryModules,
): MovedTarget | string | null {
  // `root` is the repository root and `dir` the repository-relative directory holding the block
  if (isModuleAddress(to)) return null;
  let read = (at: string): readonly ConfigFile[] => filesLoadedBy(filesOnDisk(at), binary);
  let current = resolve(root, dir === "." ? "" : dir);
  let files = read(current);
  let scope: ModuleScope = { files: files.map((f) => f.hcl), args: null, caller: null };
  let registry = false;
  let repeated = false;
  for (const hop of moduleHops(to)) {
    const calls = files.flatMap((f) =>
      parseModuleBlocks(f.hcl)
        .filter((m) => m.name === hop)
        .map((call) => ({ call, hcl: f.hcl })),
    );
    const [found] = calls;
    if (!found) return null;
    const { call, hcl } = found;
    repeated ||= (moduleCallMultiplicity(hcl).get(hop) ?? null) !== null;
    if (call.kind === "local") {
      current = registry ? posix.join(current, call.source) : resolve(current, call.source);
    } else if (call.kind === "registry") {
      if (registry)
        return `module.${hop} is a registry module inside another one, which is not followed`;
      if (calls.length > 1) return `module.${hop} is declared more than once`;
      if (!isExactVersion(call.version)) {
        return `module.${hop} is not pinned to one exact version, so what it creates can change`;
      }
      const fetched = modules.get(call);
      if (fetched === null) return `the source of module.${hop} was not read`;
      if (typeof fetched === "string") return fetched;
      registry = true;
      current = fetched.start;
      read = (at) => filesLoadedBy(fetched.dirs.get(at.replace(/\/$/, "") || ".") ?? [], binary);
    } else {
      return null;
    }
    const args = argumentsOf(files, hop);
    files = read(current);
    scope = { files: files.map((f) => f.hcl), args, caller: scope };
  }
  const leaf = addressKey(to);
  const declared = files
    .flatMap((f) => parseResourcesWithArgs(f.hcl))
    .filter((r) => `${r.type}.${r.name}` === leaf);
  const [resource] = declared;
  if (!registry) return resource ? { files, leaf, registry } : null;
  if (!resource) return `the module does not declare ${leaf}`;
  if (declared.length > 1) return `the module declares ${leaf} more than once`;
  const path = to.slice(0, to.lastIndexOf(leaf));
  if (repeated || stripIndices(path) !== path) {
    return "a module call on the way has count or for_each, so its instances are known only from a plan";
  }
  const why = whyNoInstance(to, resource.multiplicity, scope);
  return why ?? { files, leaf, registry };
}
