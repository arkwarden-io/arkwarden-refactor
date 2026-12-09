import { runMode, UPDATE_DEPENDENCIES_MODE } from "#app/mcp/guardrails/paths";
import type { ToolState } from "#app/toolState";

/**
 * Whether the engine's `terraform init` for this run must pass `-upgrade`.
 *
 * `UpdateDependencies` edits provider and module version constraints, and an init without
 * `-upgrade` keeps what `.terraform.lock.hcl` and the module cache already hold: it fails on
 * a bumped constraint the lock does not satisfy ("locked provider ... does not match
 * configured version constraint"), or quietly installs the OLD version, so the validate, the
 * equivalence check and the plan that are meant to PROVE the bump would judge a tree on the
 * versions the bump removed. Every other mode keeps the lock as it is, which is what a
 * remediation or a refactor must be judged against.
 */
export function initUpgradeFor(ctx: {
  toolState: Pick<ToolState, "selectedMode">;
  payload?: { mode?: string | undefined } | undefined;
}): boolean {
  return runMode(ctx) === UPDATE_DEPENDENCIES_MODE;
}
