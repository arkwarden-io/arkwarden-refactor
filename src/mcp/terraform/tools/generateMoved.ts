import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { generateMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";

const TerraformGenerateMovedParams = type({
  resources: type.string
    .array()
    .describe(
      "the CURRENT addresses of the resources being relocated, e.g. ['aws_s3_bucket.logs', 'aws_s3_bucket_policy.logs'] (root) or ['module.old.aws_vpc.main'] (module→module).",
    ),
  to_module: type.string.describe(
    'the local name of the `module "<name>"` call the resources are moving INTO (the new address prefix).',
  ),
  instance_keys: type.string
    .array()
    .describe(
      "REQUIRED when the resource's `count`/`for_each` is moving onto the module call: every instance " +
        'key of the collection (["logs", "artifacts"], or ["0", "1"] for count), with `repetition` ' +
        "saying which. One block is then generated per key, with the key repositioned onto the module call — the only form that works, " +
        "because a single unindexed block would name a source address that no longer exists and " +
        "Terraform would DESTROY and RECREATE every instance. Omit it when the repetition stays on the " +
        "resource, or when there is none.",
    )
    .optional(),
  repetition: type("'count' | 'for_each'")
    .describe(
      "REQUIRED with `instance_keys`: the meta-argument the resource repeats by. It decides the index " +
        "form, not the key's shape — `count` is addressed `[0]`, and `for_each` is ALWAYS a quoted " +
        'key, even when the key looks numeric: toset(["80", "443"]) is addressed ["80"], and [80] would ' +
        "name no instance, so both would be destroyed and recreated.",
    )
    .optional(),
});

export function TerraformGenerateMovedTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_generate_moved",
    description:
      "Generate the EXHAUSTIVE `moved {}` blocks for a resources→module refactor — one per relocated " +
      "address (old → `module.<to_module>.<leaf>`), so the move set is complete by construction. Returns " +
      "the ready-to-paste `hcl` (put it in a ROOT file) and `expected_moves` (the authoritative mapping " +
      "`terraform_equivalence_check` verifies coverage against). A missing `moved {}` block is the single " +
      "highest-risk refactor defect (a silent destroy/recreate) — generate them here rather than hand-" +
      "writing so none is forgotten.",
    parameters: TerraformGenerateMovedParams,
    // pure string generation — no state change, safe for subagents.
    execute: execute(async ({ resources, to_module, instance_keys, repetition }) => {
      void ctx;
      const { hcl, expected_moves } = generateMovedBlocks(
        resources,
        to_module,
        instance_keys ? { instanceKeys: instance_keys, ...(repetition ? { repetition } : {}) } : {},
      );
      return toolOk({
        count: expected_moves.length,
        expected_moves,
        hcl,
        note:
          "paste `hcl` into a root .tf file, then prove the refactor with terraform_equivalence_check (and terraform_plan when a plan bundle was supplied)." +
          (instance_keys?.length
            ? ""
            : " If the resource's `count`/`for_each` is moving onto the module call, these blocks are NOT sufficient — re-run with `instance_keys` and `repetition` so each instance is covered."),
      });
    }),
  });
}
