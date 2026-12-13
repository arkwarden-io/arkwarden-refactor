import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { loadProvidersSchema, unknownArgsForResource } from "#app/mcp/providerSchema";
import { execute, tool } from "#app/mcp/shared";
import { log } from "#app/utils/cli";

/** `terraform_provider_schema`, over the schema reader in `mcp/providerSchema.ts`. */

const TerraformProviderSchemaParams = type({
  resource_type: type.string.describe(
    "the Terraform resource type to inspect, e.g. 'aws_s3_bucket'.",
  ),
  "args?": type.string
    .array()
    .describe(
      "optional argument/block names a fix introduces — the tool reports which are NOT valid for the installed provider version.",
    ),
});

export function TerraformProviderSchemaTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_provider_schema",
    description:
      "Inspect the INSTALLED provider's schema for a resource type so a fix targets the right " +
      "arguments for the pinned provider major. Returns the resource's valid `attributes` and nested " +
      "`blocks`, plus `deprecated` — settable arguments the provider still accepts but has marked for " +
      "removal, which a fix should not introduce; " +
      "when you pass `args`, it reports which are `unknown` (would break `plan`). Requires the dir " +
      "to be `terraform init`-ed (run `terraform_validate` first); degrades green " +
      "(`ok: false`) when terraform isn't installed or the schema isn't available. Read per Terraform root; cached until a root's init changes.",
    parameters: TerraformProviderSchemaParams,
    execute: execute(async ({ resource_type, args }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const schema = loadProvidersSchema(cwd);
      if (!schema) {
        return {
          ok: false,
          code: "schema_unavailable",
          detail:
            "provider schema unavailable — run terraform_validate first to init the dir, or terraform isn't installed.",
        };
      }
      const res = schema.get(resource_type);
      if (!res) {
        return {
          ok: false,
          code: "unknown_resource_type",
          detail: `no schema for '${resource_type}' in the installed providers — check the type name and that its provider is required.`,
        };
      }
      const verdict =
        args && args.length > 0 ? unknownArgsForResource(schema, resource_type, args) : null;
      log.info(
        `» terraform_provider_schema(${resource_type}): ${res.attributes.size} attr / ${res.blocks.size} block(s)` +
          (verdict ? `, ${verdict.unknown.length} unknown arg(s)` : ""),
      );
      return {
        ok: true,
        resource_type,
        attributes: [...res.attributes].sort(),
        blocks: [...res.blocks].sort(),
        // Valid and DEPRECATED are different answers, and a fix that targets a
        // deprecated argument passes `unknown_args` while writing code with an
        // end date. The schema knows; hiding it would make this tool's whole
        // premise — "target the right arguments for the pinned provider" —
        // half-true.
        deprecated: [...res.deprecated].sort(),
        ...(verdict ? { unknown_args: verdict.unknown } : {}),
      };
    }),
  });
}
