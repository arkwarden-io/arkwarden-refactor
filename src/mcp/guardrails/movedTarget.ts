/**
 * Where a `moved {}` block leads: the resource its `to` names, found by walking the module calls.
 */
import { posix } from "node:path";
import { type Binary, filesLoadedBy } from "#app/mcp/guardrails/lifecycleGuard";
import {
  type BlockContents,
  evaluate,
  type ModuleScope,
  readBlock,
} from "#app/mcp/guardrails/moduleSwitch";
import type { RegistryModules } from "#app/mcp/guardrails/registryModules";
import { isTfJsonPath } from "#app/mcp/terraform/jsonConfig";
import { type Multiplicity, parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";
import {
  addressKey,
  isExactVersion,
  isModuleAddress,
  type ModuleBlock,
  maskNonCode,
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

/** The configuration of a directory of the commit being pushed, named from the repository root. */
export type ReadDir = (dir: string) => readonly (ConfigFile & {
  /** the file is there and its text could not be read as Terraform */
  unreadable?: boolean;
})[];

export interface MovedTarget {
  /** the files of the directory that declares the resource, as `binary` loads them */
  files: readonly ConfigFile[];
  leaf: string;
  /** the resource is declared inside a registry module */
  registry: boolean;
}

const OVERRIDE = /(?:^|[/_])override\.(?:tf|tofu)(?:\.json)?$/;

/**
 * Can values be read from this directory? Not from JSON, which reaches the readers without its
 * inputs, locals and variables; not beside an override file, which can change a value set
 * elsewhere; and not from text that holds a byte the readers and Terraform may take differently.
 */
function valuesAreHidden(files: ReturnType<ReadDir>): boolean {
  return files.some(
    (f) =>
      f.unreadable ||
      isTfJsonPath(f.path) ||
      OVERRIDE.test(f.path) ||
      /\uFEFF|\r(?!\n)/.test(f.hcl),
  );
}

/**
 * What a call sets, or null when that is not certain. `call` is what the module reader made of
 * the block, and that reader takes the first `source` and `version` it meets, an input's nested
 * one included: they count only when the block itself says the same.
 */
function contentsOf(hcl: string, call: ModuleBlock): BlockContents | null {
  const [block, another] = parseBlocks(hcl, ["module"]).filter((b) => b.labels[0] === call.name);
  const contents = block && !another ? readBlock(block.body) : null;
  if (contents?.attributes.get("source") !== JSON.stringify(call.source)) return null;
  const version = call.version ? JSON.stringify(call.version) : undefined;
  return contents?.attributes.get("version") === version ? contents : null;
}

/** OpenTofu's `lifecycle { enabled = … }` decides on the instance as `count` does */
function hasEnabledSwitch(files: readonly ConfigFile[], leaf: string): boolean {
  return files
    .flatMap((f) => parseBlocks(f.hcl, ["resource"]))
    .filter((b) => b.labels.join(".") === leaf)
    .flatMap((b) => topLevelEntries(maskNonCode(b.body)))
    .some((e) => e.name === "lifecycle" && /\benabled\s*=/.test(e.value ?? ""));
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
 * A LOCAL call is followed in the commit being pushed, never on disk, where the agent can hold
 * other text than it commits. A REGISTRY call is followed when it pins one exact version and
 * the engine has read that version ({@link RegistryModules}); there, the call must also be shown
 * to create the instance `to` names, because published modules switch their resources with inputs.
 * A git module is not followed.
 *
 * Returns null for a target that is not there, and a sentence for one in a registry module that
 * could not be confirmed.
 */
export function resolveMovedTarget(
  readDir: ReadDir,
  dir: string,
  to: string,
  binary: Binary,
  modules: RegistryModules,
): MovedTarget | string | null {
  if (isModuleAddress(to)) return null;
  let read: ReadDir = (at) => filesLoadedBy(readDir(at), binary);
  let current = posix.normalize(dir);
  let files = read(current);
  let scope: ModuleScope = { files: files.map((f) => f.hcl), args: null, caller: null };
  let registry = false;
  let repeated = false;
  let switched = false;
  let hidden = valuesAreHidden(files);
  const HIDDEN =
    "a directory on the way holds a JSON, override or unreadable file, so its values cannot be told without a plan";
  for (const hop of moduleHops(to)) {
    const calls = files.flatMap((f) =>
      parseModuleBlocks(f.hcl)
        .filter((m) => m.name === hop)
        .map((call) => ({ call, hcl: f.hcl })),
    );
    const [found] = calls;
    if (!found) return null;
    const { call, hcl } = found;
    if (call.kind !== "local" && call.kind !== "registry") return null;
    if (call.kind === "registry" || registry) {
      if (hidden) return HIDDEN;
      if (calls.length > 1) return `module.${hop} is declared more than once`;
    }
    const contents = contentsOf(hcl, call);
    if (!contents) return `the block of module.${hop} cannot be read with certainty`;
    repeated ||= contents.attributes.has("count") || contents.attributes.has("for_each");
    // the only block a call can hold is OpenTofu's `lifecycle { enabled = … }`
    switched ||= contents.blocks.length > 0;
    if (call.kind === "local") {
      current = posix.join(current, call.source);
    } else {
      if (registry) {
        return `module.${hop} is a registry module inside another one, which is not followed`;
      }
      if (!isExactVersion(call.version)) {
        return `module.${hop} is not pinned to one exact version, so what it creates can change`;
      }
      const fetched = modules.get(call);
      if (fetched === null) return `the source of module.${hop} was not read`;
      if (typeof fetched === "string") return fetched;
      registry = true;
      current = fetched.start;
      read = (at) => filesLoadedBy(fetched.dirs.get(at) ?? [], binary);
    }
    current = current.replace(/(?<=.)\/$/, "");
    files = read(current);
    hidden ||= valuesAreHidden(files);
    scope = { files: files.map((f) => f.hcl), args: contents.attributes, caller: scope };
  }
  const leaf = addressKey(to);
  const declared = files
    .flatMap((f) => parseResourcesWithArgs(f.hcl))
    .filter((r) => `${r.type}.${r.name}` === leaf);
  const [resource] = declared;
  if (!registry) return resource ? { files, leaf, registry } : null;
  if (hidden) return HIDDEN;
  if (!resource) return `the module does not declare ${leaf}`;
  if (declared.length > 1) return `the module declares ${leaf} more than once`;
  const path = to.slice(0, to.lastIndexOf(leaf));
  if (repeated || stripIndices(path) !== path) {
    return "a module call on the way has count or for_each, so its instances are known only from a plan";
  }
  if (switched || hasEnabledSwitch(files, leaf)) {
    return "a lifecycle block can switch the resource off, so whether it is there is known only from a plan";
  }
  const why = whyNoInstance(to, resource.multiplicity, scope);
  return why ?? { files, leaf, registry };
}
