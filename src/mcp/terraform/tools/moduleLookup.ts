import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { splitModuleAddress } from "#app/mcp/terraform/currency";
import { fetchModuleDetail } from "#app/mcp/terraform/registry";
import { skipResult } from "#app/mcp/terraform/types";
import { noteReadThirdPartyText } from "#app/mcp/thirdPartyText";
import { registryHosts } from "#app/utils/setup/registryAuth";

const TerraformModuleLookupParams = type({
  source: type("string").describe(
    "the module address. Public registry: `namespace/name/provider` (e.g. `terraform-aws-modules/vpc/aws`, or your own `your-org/networking/aws`); a leading `registry.terraform.io/` is accepted. PRIVATE registry (HCP Terraform / Terraform Enterprise): host-prefix it — `app.terraform.io/your-org/networking/aws` — and the run must supply `registry_token` (+ `registry_host` for a non-default host).",
  ),
  "version?": type("string").describe(
    "pin the lookup to a specific published version (e.g. `5.8.1`); omit for the latest.",
  ),
});

export function TerraformModuleLookupTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_lookup",
    description:
      "Look up a PUBLISHED registry module's interface so you can wire a `module {}` block against its real " +
      "inputs/outputs instead of guessing variable names. Returns the resolved `version`, `description`, " +
      "`verified` (partner) flag, `provider_dependencies`, the `required_inputs` (name, type, default) you MUST " +
      "set, the `optional_inputs` available, and the module `outputs` (reference these by their real names). Use " +
      "it before adopting a third-party module (the refactor third-party-module path) or reusing your " +
      "organisation's own published modules. Works on the public default registry AND on a PRIVATE registry " +
      "(HCP Terraform / Terraform Enterprise) — host-prefix the source (`app.terraform.io/<org>/<name>/<provider>`) " +
      "and the run supplies `registry_token`/`registry_host`; the token is only ever sent to an allow-listed host. " +
      "Network-dependent and degrades green (an unknown / unauthorised / unreachable module returns `ok: false` " +
      "with a `code`, never an error).",
    parameters: TerraformModuleLookupParams,
    execute: execute(async ({ source, version }) => {
      const auth = {
        allowedHosts: registryHosts(ctx.payload.registryHost),
        token: ctx.payload.registryToken,
      };
      const { status, module } = await fetchModuleDetail(source, { version, auth });
      if (status === "unsupported_source") {
        return skipResult(
          "unsupported_source",
          `'${source}' is not a module address (expected namespace/name/provider, or host/namespace/name/provider for a private registry)`,
        );
      }
      const { host } = splitModuleAddress(source);
      if (status === "host_not_allowed") {
        return skipResult(
          "host_not_allowed",
          `private registry host '${host}' is not authorised — add it to the run's registry_host (and supply registry_token) to look up its modules`,
        );
      }
      if (status === "auth_required") {
        return skipResult(
          "auth_required",
          `looking up a private module on '${host}' needs a registry_token (and registry_host) on the run`,
        );
      }
      if (status === "not_found") {
        return skipResult(
          "module_not_found",
          `no published module '${source}'${version ? ` at version ${version}` : ""}`,
        );
      }
      if (status !== "ok" || module === null) {
        return skipResult(
          "registry_unreachable",
          `registry lookup for '${source}' failed — the registry was unreachable from this runner`,
        );
      }
      noteReadThirdPartyText(ctx.toolState, "registry module details (terraform_module_lookup)");
      const required = module.inputs.filter((i) => i.required);
      const optional = module.inputs.filter((i) => !i.required);
      return toolOk({
        source: module.source,
        version: module.version,
        description: module.description,
        verified: module.verified,
        downloads: module.downloads,
        published_at: module.published_at,
        provider_dependencies: module.provider_dependencies,
        inputs_total: module.inputs.length,
        required_inputs: required,
        optional_inputs: optional.map((i) => ({ name: i.name, type: i.type, default: i.default })),
        outputs: module.outputs,
      });
    }),
  });
}
