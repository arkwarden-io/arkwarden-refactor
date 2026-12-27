import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, skipResult, tool, toolOk } from "#app/mcp/shared";
import { type ModuleSearchResult, searchRegistryModules } from "#app/mcp/terraform/registry";
import { noteReadThirdPartyText } from "#app/scan/index";

const TerraformModuleSearchParams = type({
  query: type("string").describe("free-text search, e.g. `vpc`, `eks cluster`, `s3 bucket`."),
  "namespace?": type("string").describe(
    "limit results to one publisher namespace — pass your organisation's registry namespace to surface ONLY your own published modules to reuse.",
  ),
  "provider?": type("string").describe("limit to a provider, e.g. `aws`, `google`, `azurerm`."),
  "verified?": type("boolean").describe(
    "whether to return only the modules the registry marks verified. Default: true, or false when `namespace` is set (a publisher you name, such as your own organisation, is often not verified).",
  ),
  "limit?": type("number").describe("max results (default 10, clamped to 25)."),
});

/** What the result means for the choice, when there is something to say. */
function searchNote(verifiedOnly: boolean, modules: ModuleSearchResult[]): { note?: string } {
  if (verifiedOnly && modules.length === 0) {
    return { note: "No verified module matches. Write well-formed resources instead." };
  }
  if (modules.some((m) => !m.verified)) {
    return {
      note: "Use a module with `verified: false` only when it is approved, the request names it, or your own organisation publishes it.",
    };
  }
  return {};
}

export function TerraformModuleSearchTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_search",
    description:
      "Search the public Terraform Registry for PUBLISHED modules to reuse instead of writing raw resources, " +
      "when no approved module (list_modules) fits. Returns only modules the registry marks verified unless " +
      "`namespace` is set. Do not call a module with `verified: false` unless it is approved, the request names " +
      "it, or your own organisation publishes it. " +
      "Set `namespace` to your organisation's registry namespace to surface ONLY your own published modules — " +
      "the fastest way to make a fix reuse your vetted building blocks. Returns ranked `modules` (each with an " +
      "`address` of namespace/name/provider, latest `version`, `description`, `downloads`, `verified`); follow " +
      "up with terraform_module_lookup on a hit to get its inputs/outputs before wiring a `module {}` block. " +
      "Searches the PUBLIC default registry only (private registries aren't searchable via the protocol — look " +
      "those up directly by their `host/namespace/name/provider` address). Network-dependent and degrades green.",
    parameters: TerraformModuleSearchParams,
    execute: execute(async ({ query, namespace, provider, verified, limit }) => {
      const verifiedOnly = verified ?? !namespace;
      const result = await searchRegistryModules({
        query,
        namespace,
        provider,
        verified: verifiedOnly,
        limit,
      });
      if (result.status !== "ok") {
        return skipResult(
          "registry_unreachable",
          `registry search for '${query}' failed — registry.terraform.io unreachable from this runner`,
        );
      }
      noteReadThirdPartyText(
        ctx.toolState,
        "registry module search results (terraform_module_search)",
      );
      return toolOk({
        query,
        result_count: result.modules.length,
        limit: result.limit,
        verified_only: verifiedOnly,
        ...(namespace ? { namespace } : {}),
        modules: result.modules,
        ...searchNote(verifiedOnly, result.modules),
      });
    }),
  });
}
