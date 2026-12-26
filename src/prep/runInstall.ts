import { runSandboxed } from "@arkwarden/sandbox/runner";
import { spawn } from "@arkwarden/sandbox/subprocess";
import { shellEnv } from "#app/mcp/sandboxHost";
import { assertTreeStillTrusted } from "#app/prep/treeGuard";
import { INSTALL_TIMEOUT_MS } from "#app/prep/types";
import { nodeLauncher } from "#app/utils/setup/nodeShims";

export interface InstallCall {
  cmd: string;
  args: string[];
  /** what the install needs on top of the scrubbed environment (PATH, HOME, switches) */
  env: Record<string, string>;
  /** where the command runs; the repository (the process's own directory) when unset. Package
   *  manager provisioning sets it outside the repository, so no repository file configures it. */
  cwd?: string;
}

export interface InstallOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * Run one install command where `mode` says (see `installPlan.ts`).
 *
 * `sandbox` is the shell tool's own wrapper: PID namespace, privileges dropped for
 * good, the environment the shell tool gets (`shellEnv`: no token, and no GitHub or registry
 * publish credential even one the workflow allow-listed), `.git`, the runner's
 * file commands and the engine data dir fenced off, and a timeout enforced inside the
 * namespace. The network is the shell tool's allow-list (the Terraform registries, PyPI's file host, GitHub's download hosts
 * and `shell_network_allow`; `pypi.org` needs the workflow's `shell_network_restore`): a private registry has to be added there, or the install fails
 * with the registry refused. Output comes back merged, as the shell tool reports it.
 *
 * The tree's trust is checked again first, since it can change after the plan was made.
 */
export async function runInstall(
  mode: "sandbox" | "host",
  call: InstallCall,
): Promise<InstallOutcome> {
  assertTreeStillTrusted();
  if (mode === "host") {
    const result = await spawn({
      cmd: nodeLauncher(call.cmd),
      args: call.args,
      env: call.env,
      ...(call.cwd !== undefined ? { cwd: call.cwd } : {}),
      // an overall bound, not a silence bound: a quiet install (a long native
      // build) is not stuck, and a kill must not reject the whole prep phase
      timeout: INSTALL_TIMEOUT_MS,
      activityTimeout: 0,
      // host mode has no PID namespace to reap what a lifecycle script forked, so the
      // timeout signals the whole process group
      killGroup: true,
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }
  const result = await runSandboxed({
    command: [call.cmd, ...call.args].map(quote).join(" "),
    env: { ...shellEnv("restricted"), ...call.env },
    cwd: call.cwd ?? process.cwd(),
    timeout: INSTALL_TIMEOUT_MS,
  });
  return { exitCode: result.exitCode, stdout: result.output, stderr: result.spawnError ?? "" };
}
