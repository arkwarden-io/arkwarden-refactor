import { errorMessage } from "@arkwarden/core/errors";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import {
  collectModuleContracts,
  exampleCall,
  type ModuleContract,
  verifiedContracts,
} from "#app/mcp/moduleContracts";
import { type Pick, pickModules, providerOf, searchWords } from "#app/mcp/moduleRecommendation";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import { searchRegistryModules } from "#app/mcp/terraform/registry";
import { noteReadThirdPartyText, registryHosts } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { mapWithConcurrency } from "#app/utils/concurrency";

const RESOURCE_TYPE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const MAX_TYPES = 30;
/** Enough for any list a person keeps; the prompt shows ten. */
const MAX_COMPARED = 40;
const APPROVED_DEADLINE_MS = 20_000;
const MAX_SEARCHES = 4;
const MAX_VERIFIED = 6;
const CONCURRENCY = 4;
const VERIFIED_DEADLINE_MS = 20_000;

const RecommendModuleParams = type({
  resource_types: type("string[]").describe(
    "the Terraform resource types the task needs, e.g. `aws_vpc`, `aws_subnet`, `azurerm_storage_account`.",
  ),
  "search?": type("string").describe(
    "one or two words to search the registry with when no approved module fits, e.g. `storage account`. Default: taken from the resource types.",
  ),
});

interface Verified {
  contracts: ModuleContract[];
  status: "read" | "none" | "unreachable";
}

/** The registry's verified modules for `types`, with what each creates. Never throws. */
async function findVerified(
  types: string[],
  search: string | undefined,
  releasePolicy: LocalToolContext["payload"]["releasePolicy"],
): Promise<Verified> {
  const addresses = new Set<string>();
  let answered = false;
  const words = [...(search?.trim() ? [search.trim()] : []), ...searchWords(types)];
  for (const query of [...new Set(words)].slice(0, MAX_SEARCHES)) {
    const provider = providerOf(types[0] ?? "");
    const found = await searchRegistryModules({ query, provider, verified: true, limit: 5 });
    if (found.status !== "ok") break;
    answered = true;
    for (const m of found.modules) if (m.verified) addresses.add(m.address);
    if (addresses.size >= MAX_VERIFIED) break;
  }
  const wanted = [...addresses].slice(0, MAX_VERIFIED);
  const read = new Map<string, ModuleContract[]>();
  let late = false;
  const reads = mapWithConcurrency(wanted, CONCURRENCY, async (address) => {
    if (late) return;
    try {
      const found = await verifiedContracts(address, releasePolicy);
      if (!late) read.set(address, found);
    } catch (error) {
      log.info(`» recommend_module: could not read a verified module: ${errorMessage(error)}`);
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, VERIFIED_DEADLINE_MS);
  });
  await Promise.race([reads, deadline]);
  clearTimeout(timer);
  late = true;
  // in the order the searches gave them, not the order they arrived in
  const contracts = wanted.flatMap((address) => read.get(address) ?? []);
  if (contracts.length > 0) return { contracts, status: "read" };
  return { contracts, status: answered ? "none" : "unreachable" };
}

const shown = ({ module, covers, others, reason }: Pick) => ({
  source: module.source,
  version: module.version,
  origin: module.origin,
  covers,
  other_types_created: others,
  reason,
  required_inputs: module.required,
  optional_inputs: module.optional,
  optional_count: module.optionalCount,
  outputs: module.outputs,
  example: exampleCall(module),
});

/** What to do about the types no module covers, in one sentence for each case. */
function noteFor(left: string[], verified: Verified["status"] | "skipped"): string {
  const use =
    "Start from each example, keep its source and version, and give its `reason` in the pull request.";
  if (left.length === 0) return use;
  const tail = `Write ${left.join(", ")} as resources; do not use an unverified module for them unless the request names it.`;
  if (verified === "unreachable") return `${use} The registry could not be searched. ${tail}`;
  if (verified === "skipped") {
    return `${use} This run keeps a pull request summary, so nothing outside the repository was read. ${tail}`;
  }
  return `${use} ${tail}`;
}

export function RecommendModuleTool(ctx: LocalToolContext) {
  return tool({
    name: "recommend_module",
    description:
      "Which modules to call for the resource types a task needs. Compares them with what each approved " +
      "module and each module in this repository really creates, then, for the types those leave, with the " +
      "modules the public registry marks verified. Returns `recommended` (the fewest modules that cover the " +
      "types, each with the comparison as its `reason`, its required inputs and an example call), " +
      "`write_as_resources` (the types no such module covers), `not_recommended` (modules that create one of " +
      "those for their own use, but are made for something else), `not_compared` (approved modules whose resources could not " +
      "be read) and `verified_by_name` (Microsoft's modules the search found, which can only be matched by name). Use " +
      "it before writing NEW infrastructure. It does not allow moving existing resources into a module: for " +
      "that use module_extraction_candidates and the Refactor rules. Network-dependent and degrades green.",
    parameters: RecommendModuleParams,
    execute: execute(async ({ resource_types, search }) => {
      const types = [...new Set(resource_types.map((t) => t.trim()))].filter((t) =>
        RESOURCE_TYPE.test(t),
      );
      if (types.length === 0 || types.length > MAX_TYPES) {
        return toolSkip(
          "bad_resource_types",
          `give 1 to ${MAX_TYPES} resource types, such as aws_vpc or azurerm_storage_account`,
        );
      }
      const { payload, toolState } = ctx;
      // a run that read third-party text saves no PR summary
      const mayReadOutside = !toolState.summaryFilePath;
      toolState.moduleContracts ??= new Map();
      const own = await collectModuleContracts({
        cwd: payload.cwd ?? process.cwd(),
        catalogue: payload.moduleCatalogue,
        orgModuleHcl: toolState.orgModuleHcl,
        auth: { allowedHosts: registryHosts(payload.registryHost), token: payload.registryToken },
        releasePolicy: payload.releasePolicy,
        includeRemote: mayReadOutside,
        cache: toolState.moduleContracts,
        limit: MAX_COMPARED,
        deadlineMs: APPROVED_DEADLINE_MS,
      });
      const first = pickModules(types, own.contracts);
      let { left } = first;
      let picks = first.picks;
      let passed = first.passed;
      let status: Verified["status"] | "skipped" = mayReadOutside ? "none" : "skipped";
      const byName: string[] = [];
      let readOutside = own.contracts.some((c) => c.remote);
      if (left.length > 0 && mayReadOutside) {
        // one search per provider: a task can need more than one
        for (const provider of new Set(left.map(providerOf))) {
          const wanted = left.filter((t) => providerOf(t) === provider);
          const found = await findVerified(wanted, search, payload.releasePolicy);
          status = found.status;
          readOutside ||= found.contracts.length > 0;
          const second = pickModules(wanted, found.contracts);
          picks = [...picks, ...second.picks];
          passed = [...passed, ...second.passed];
          left = left.filter((t) => !wanted.includes(t) || second.left.includes(t));
          byName.push(
            ...found.contracts
              .filter((c) => !c.source.includes("//") && c.creates.some((t) => /^azapi_/.test(t)))
              .map((c) => c.source),
          );
        }
      }
      if (readOutside) noteReadThirdPartyText(toolState, "module interfaces (recommend_module)");
      const notCompared = [
        ...own.nameOnly.map((m) => m.source),
        ...own.contracts.filter((c) => c.creates.length === 0).map((c) => c.source),
      ];
      log.info(
        `» recommend_module: ${types.length} type(s), ${picks.length} module(s) recommended, ${left.length} type(s) left`,
      );
      return toolOk({
        resource_types: types,
        recommended: picks.map(shown),
        write_as_resources: left,
        ...(passed.length > 0 ? { not_recommended: passed } : {}),
        ...(notCompared.length > 0 ? { not_compared: notCompared } : {}),
        ...(byName.length > 0
          ? {
              verified_by_name: byName.slice(0, 3),
              verified_by_name_note:
                "Microsoft's modules create resources through the azapi provider, so their types cannot be compared. If one is named for what you need, prefer it: read it with terraform_module_lookup first.",
            }
          : {}),
        note: noteFor(left, status),
      });
    }),
  });
}
