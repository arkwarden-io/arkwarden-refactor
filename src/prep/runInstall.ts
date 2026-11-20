import { filterEnv } from "@infraweaver-io/core/secrets";
import { spawn } from "@infraweaver-io/sandbox/subprocess";
import { runSandboxed } from "#app/mcp/shell";
import { assertTreeStillTrusted } from "#app/prep/treeGuard";
import { INSTALL_TIMEOUT_MS } from "#app/prep/types";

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
 * good, the environment passed through `filterEnv` (no tokens), `.git`, the runner's
 * file commands and the engine data dir fenced off, and a timeout enforced inside the
 * namespace. The network is not cut: an install needs its registry. Output comes back
 * merged, as the shell tool reports it.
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
      cmd: call.cmd,
      args: call.args,
      env: call.env,
      ...(call.cwd !== undefined ? { cwd: call.cwd } : {}),
      // an overall bound, not a silence bound: a quiet install (a long native
      // build) is not stuck, and a kill must not reject the whole prep phase
      timeout: INSTALL_TIMEOUT_MS,
      activityTimeout: 0,
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }
  const result = await runSandboxed({
    command: [call.cmd, ...call.args].map(quote).join(" "),
    env: { ...filterEnv(), ...call.env },
    cwd: call.cwd ?? process.cwd(),
    timeout: INSTALL_TIMEOUT_MS,
  });
  return { exitCode: result.exitCode, stdout: result.output, stderr: result.spawnError ?? "" };
}
