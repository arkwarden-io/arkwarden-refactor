import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool } from "#app/mcp/shared";
import { detectEnvironmentTwins, discoverTerraformRoots } from "#app/scan/index";
import { log } from "#app/utils/cli";

/** `terraform_roots`, over the root discovery in `mcp/roots.ts`. */

const TerraformRootsParams = type({});

export function TerraformRootsTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_roots",
    description:
      "Discover the Terraform ROOT modules in the repo — the dirs you'd run `terraform init/plan/apply` in " +
      "(they configure a `provider` or a `backend`), as opposed to child modules under `modules/`. A repo " +
      "can have several (e.g. `terraform/` and `terraform/core/`). `terraform_scan` already scans the whole " +
      "tree, but `terraform_plan`/`terraform_validate` act on one dir — run them once PER ROOT (set the " +
      "`cwd` accordingly) when there is more than one, so each root's real-world effect is checked. Returns " +
      "an empty list when no root is detected (then treat the scan `cwd` as the single root).",
    parameters: TerraformRootsParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const roots = discoverTerraformRoots(cwd);
      // parallel per-environment/region stacks among the roots; a fix to
      // one twin should usually be offered for the others.
      const twins = detectEnvironmentTwins(roots.map((r) => r.dir).filter(Boolean));
      log.info(
        `» terraform_roots: ${roots.length} root(s) [${roots.map((r) => r.dir || ".").join(", ")}]` +
          (twins.length ? `, ${twins.length} env-twin group(s)` : ""),
      );
      return {
        ok: true,
        root_count: roots.length,
        roots: roots.map((r) => ({
          dir: r.dir || ".",
          has_backend: r.hasBackend,
          has_provider_config: r.hasProviderConfig,
          tf_file_count: r.tfFileCount,
        })),
        // environment/region twin groups (≥2 stacks differing only by an
        // env/region segment). Empty when there are none.
        environment_twins: twins,
        note:
          roots.length > 1
            ? "Multiple roots — terraform_plan/terraform_validate run per root automatically. " +
              (twins.length
                ? "Detected environment twins: a fix to one stack should usually be offered for its twins."
                : "")
            : "Single root (or none detected) — the scan cwd is the root.",
      };
    }),
  });
}
