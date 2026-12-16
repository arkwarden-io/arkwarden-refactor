import { sandboxMode } from "@arkwarden/sandbox/runner";
import { noteScannerExposed } from "#app/mcp/terraform/scannerNetns";
import { processSlot, type RunResult } from "#app/mcp/terraform/subprocess";
import { runTerraformSandboxedSync, runToolSandboxed } from "#app/mcp/terraform/tfSandbox";
import type { ToolIsolation } from "#app/mcp/terraform/toolIsolation";

/**
 * Where a tool that reads code or configuration out of the checked-out tree runs.
 *
 * Checkov imports Python from the `external-checks-dir` of a `.checkov.yaml`, tflint
 * installs and starts the plugin binaries a `.tflint.hcl` names, and `conftest` evaluates
 * the Rego the tree holds. On a tree the agent has written that is agent-chosen code, and
 * on the engine's own host it runs as the runner user with the job's environment one
 * `/proc/<pid>/environ` read away. So these tools run where the agent's shell runs (see
 * tfSandbox.ts): its namespaces, its seals, a throwaway home and, for the tools that need
 * a network, the shell's allow-list. They have no credentials there.
 *
 * - `sandbox`: the runner can give the sandbox (it always does, even for a tree nobody
 *   has touched: the cost is a namespace, and the rule is then the same everywhere).
 * - `host`: outside CI, where the shell itself runs plain `bash`, or a CI runner with no
 *   sandbox in a run where no agent has been able to write to the tree (the checkout is
 *   the gated base). That is how these tools ran before.
 * - `refused`: a CI runner with no sandbox in a run where an agent may have written the
 *   tree. Never a run on the host; the caller reports "not run".
 */
export type TreeToolRoute = "sandbox" | "host" | "refused";

let agentMayWriteTree = false;

/** record that an agent (a shell, an editor) runs in this process and can write the checkout. */
export function markAgentMayWriteTree(): void {
  agentMayWriteTree = true;
}

/** test seam: forget that an agent ran. */
export function resetAgentMayWriteTree(): void {
  agentMayWriteTree = false;
}

/** how the tools that read the tree's own code and configuration run this run. */
export function treeToolRoute(): TreeToolRoute {
  const mode = sandboxMode();
  if (mode === "sandboxed") return "sandbox";
  if (mode === "unsandboxed") return "host";
  return agentMayWriteTree ? "refused" : "host";
}

/** the sentence for a tool that was not started because the tree may hold agent-written code and no sandbox exists. */
export function treeToolRefusal(tool: string): string {
  return (
    `not run: \`${tool}\` reads code or configuration from the checked-out tree, which an agent in this run can ` +
    "write, and this runner cannot sandbox it (it needs `unshare` and `setpriv`, or passwordless `sudo` for them), " +
    "so it was not run on the host. This is neither a pass nor a failure."
  );
}

/**
 * Run `cmd` in the sandbox with the `RunResult` contract of the host runner. `network` is
 * `shell` (the shell's allow-list) for a tool that fetches something and `none` for one that
 * needs no route at all. A tool that was given a route counts as having run outside a
 * network namespace of its own (see `egressIsolationOf`). `input` is written to its stdin; `hosts` narrows the shell's allow-list to the hosts that tool needs.
 * `isolation` is for a tool that holds a credential: its own home and PATH (see `toolIsolation.ts`).
 */
export function runTreeToolSandboxed(
  cmd: string,
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> | undefined,
  network: "shell" | "none",
  timeoutMs: number,
  input?: Uint8Array,
  hosts?: readonly string[],
  isolation?: ToolIsolation,
): Promise<RunResult> {
  if (network === "shell") noteScannerExposed(cmd);
  return processSlot(() =>
    runToolSandboxed(cmd, args, cwd, extraEnv, network, timeoutMs, false, input, hosts, isolation),
  );
}

/** `runTreeToolSandboxed` for a synchronous caller that needs no network (policy evaluation). */
export function runTreeToolSandboxedSync(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): RunResult {
  return runTerraformSandboxedSync(cmd, args, cwd, timeoutMs, false);
}
