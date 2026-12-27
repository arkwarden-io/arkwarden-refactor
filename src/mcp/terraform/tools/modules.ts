import { resolveWithinCwd } from "@arkwarden/sandbox/pathSafety";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { collectModuleContracts, exampleCall, moduleKey } from "#app/mcp/moduleContracts";
import { execute, tool, toolOk } from "#app/mcp/shared";
import {
  collectModuleGraph,
  collectModuleInterface,
  dependencyOrderedModuleDirs,
  moduleDirExists,
  noteReadThirdPartyText,
  parseModuleCatalogue,
  registryHosts,
} from "#app/scan/index";
import { log } from "#app/utils/cli";

/**
 * The module tools: `list_modules`, `terraform_module_graph` and
 * `terraform_module_interface`, over the parsing in `mcp/modules.ts`.
 */

const ListModulesParams = type({});

/** The `interface` field for the module at a source, `{}` where it could not be read. */
async function moduleInterfaces(
  ctx: LocalToolContext,
  cwd: string,
): Promise<(source: string, name: string) => { interface?: Record<string, unknown> }> {
  const { payload, toolState } = ctx;
  toolState.moduleContracts ??= new Map();
  const { contracts } = await collectModuleContracts({
    cwd,
    catalogue: payload.moduleCatalogue,
    orgModuleHcl: toolState.orgModuleHcl,
    auth: { allowedHosts: registryHosts(payload.registryHost), token: payload.registryToken },
    releasePolicy: payload.releasePolicy,
    // a run that read third-party text saves no PR summary
    includeRemote: !toolState.summaryFilePath,
    cache: toolState.moduleContracts,
  });
  if (contracts.some((c) => c.remote)) {
    noteReadThirdPartyText(toolState, "module interfaces (list_modules)");
  }
  return (source, name) => {
    // two entries may name one registry module at two versions; a directory is one module
    const c = contracts.find(
      (m) =>
        moduleKey(m.source) === moduleKey(source) && (source.startsWith(".") || m.label === name),
    );
    if (!c) return {};
    return {
      interface: {
        version: c.version,
        required_inputs: c.required,
        optional_inputs: c.optional,
        optional_count: c.optionalCount,
        outputs: c.outputs,
        example: exampleCall(c),
      },
    };
  };
}

export function ListModulesTool(ctx: LocalToolContext) {
  return tool({
    name: "list_modules",
    description:
      "List the modules to PREFER over hand-rolling raw resources. Combines the operator-approved " +
      "`module_catalogue` input (registry modules like `terraform-aws-modules/vpc/aws` or house modules at " +
      "a local path) with `discovered_house_modules` — local modules already used in THIS repo (e.g. " +
      "`modules/cloudwatch_logs`), auto-detected so an existing house module is reused " +
      "with its real interface rather than re-implemented. Includes modules nothing calls yet — an unadopted " +
      "module is usually the standard the repo is converging on. Use a module's exact variable names and pin its " +
      "`version` (a git module's pin is its `?ref=`). When nothing is configured or discovered, fall back to " +
      "what recommend_module finds: a public registry module marked verified (pinned) or well-formed raw resources. Where a module's " +
      "`interface` could be read it is included: the `version` to write, `required_inputs` with their types, " +
      "`optional_inputs`, `outputs` and an `example` call to start from.",
    parameters: ListModulesParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const entries = parseModuleCatalogue(ctx.payload.moduleCatalogue);
      // Auto-discover this repo's house modules. Read from `houseModuleDirs`,
      // not the call graph: a module nobody has adopted YET is the one most
      // worth telling the agent about, and it is invisible to the call graph by
      // definition. `callers` is empty for those — which is the signal, not a
      // gap. One definition of "house module" across every consumer.
      const graph = collectModuleGraph(cwd);
      const callersByDir = new Map(graph.localModuleDirs.map((d) => [d.dir, d.callers]));
      const interfaceOf = await moduleInterfaces(ctx, cwd);
      const discovered = graph.houseModuleDirs.map((dir) => ({
        name: dir.split("/").pop() ?? dir,
        path: dir,
        callers: callersByDir.get(dir) ?? [],
        exists: moduleDirExists(cwd, dir),
        ...interfaceOf(`./${dir}`, dir),
      }));
      log.info(
        `» list_modules: ${entries.length} catalogue module(s), ${discovered.length} discovered house module(s)`,
      );
      return toolOk({
        configured: entries.length > 0,
        modules: entries.map((entry) => ({ ...entry, ...interfaceOf(entry.source, entry.name) })),
        discovered_house_modules: discovered,
        note:
          entries.length > 0 || discovered.length > 0
            ? "Prefer these modules (exact variable names; pin the version). Reuse a discovered house module with its real interface rather than re-implementing it."
            : "No catalogue or house modules. Call recommend_module with the resource types you need: it finds a public registry module marked verified, or says to write resources.",
      });
    }),
  });
}

const TerraformModuleGraphParams = type({});

export function TerraformModuleGraphTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_graph",
    description:
      "Build the repo's module call-graph so a fix lands in the right place. Parses every " +
      '`module "x" { source = … }` block and classifies each source as local / registry / git / remote — or ' +
      "`dynamic` when the source is an expression (a Terraform 1.15 const variable): unresolvable statically, " +
      "so it is reported as such rather than matched against the catalogue or assumed external. " +
      "Returns `local_module_dirs` (each with the caller files that use it) — a concern INSIDE one of these " +
      "dirs should be fixed ONCE at the module source (the fix propagates to every caller), not patched at " +
      "each call site. A concern whose fix would require editing a registry/git/remote module is NOT " +
      "editable in this repo — open an issue naming the upstream module + version instead of attempting it.",
    parameters: TerraformModuleGraphParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const graph = collectModuleGraph(cwd);
      log.info(
        `» terraform_module_graph: ${graph.modules.length} module block(s), ` +
          `${graph.localModuleDirs.length} local dir(s), ${graph.externalCount} external`,
      );
      return toolOk({
        modules: graph.modules.map((m) => ({
          name: m.name,
          source: m.source,
          version: m.version,
          subdir: m.subdir,
          kind: m.kind,
          declared_in: m.declaredIn,
        })),
        local_module_dirs: graph.localModuleDirs,
        external_module_count: graph.externalCount,
        // fix shared/depended-on modules BEFORE their dependents so
        // sequenced remediation PRs don't conflict; advisory ordering of the
        // local module dirs (a module others depend on comes first).
        dependency_order: dependencyOrderedModuleDirs(graph),
      });
    }),
  });
}

const TerraformModuleInterfaceParams = type({
  module_dir: type.string.describe(
    "the module's repo-relative dir (e.g. 'modules/cloudwatch_logs' or a discovered house module's path).",
  ),
});

export function TerraformModuleInterfaceTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_interface",
    description:
      "Parse a module's PUBLIC INTERFACE — its `variable`s (name, type, description, and whether each is " +
      "REQUIRED, i.e. has no default) and its `output`s — so a `module` block you write (or a Terratest " +
      "scaffold) uses the module's REAL variable names and sets every required input, instead of " +
      "guessing. Point it at a local/house module dir (from `list_modules` / `terraform_module_graph`).",
    parameters: TerraformModuleInterfaceParams,
    execute: execute(async ({ module_dir }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied module dir to the workspace so it
      // can't read `*.tf` files from outside the repo (e.g. '../../etc').
      resolveWithinCwd(cwd, module_dir);
      const iface = collectModuleInterface(cwd, module_dir);
      log.info(
        `» terraform_module_interface(${module_dir}): ${iface.variables.length} var(s), ${iface.outputs.length} output(s)`,
      );
      return {
        ok: true,
        module_dir,
        required_variables: iface.variables.filter((v) => v.required).map((v) => v.name),
        variables: iface.variables,
        outputs: iface.outputs,
      };
    }),
  });
}
