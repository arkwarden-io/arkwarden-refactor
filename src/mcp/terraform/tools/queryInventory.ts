import { collectQueryInventory } from "#app/mcp/terraform/tfquery";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { log } from "#app/utils/cli";

// --- the tool -----------------------------------------------------------------

export const TerraformQueryInventoryParams = type({});

export function TerraformQueryInventoryTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_query_inventory",
    description:
      "Inventory the repo's Terraform QUERY files (`*.tfquery.hcl`, Terraform 1.14 `list` blocks) — the " +
      "declared intent to discover infrastructure that is NOT yet under Terraform management. Returns, per " +
      "file, each `list` block's resource type, local name, `provider`, `limit` and `include_resource`, plus " +
      "the distinct resource types across the tree. READ-ONLY DISCOVERY INPUT: use it to describe management " +
      'coverage in an assessment ("the team is adopting N unmanaged resource types"). It NEVER produces ' +
      "findings and its results must NEVER drive remediation — a `list` block describes resources nobody has " +
      "adopted yet, so writing configuration from one would invent managed infrastructure. Query files are " +
      "not `*.tf`, so the push guardrail refuses to write them and the fix loop drops them regardless.",
    parameters: TerraformQueryInventoryParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const inventory = collectQueryInventory(cwd);
      log.info(
        `» terraform_query_inventory: ${inventory.total} list block(s) across ${inventory.files.length} query file(s)`,
      );
      return toolOk({
        ...inventory,
        note:
          inventory.total === 0
            ? "no *.tfquery.hcl files found — nothing declared as pending discovery"
            : "read-only discovery input: report it as management-coverage context, never as findings and never as remediation input",
      });
    }),
  });
}
