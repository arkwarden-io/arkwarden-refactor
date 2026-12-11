import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { workspaceToolBinary } from "#app/mcp/workspaceTool";
import { readTempDir } from "#app/utils/env";
import { ENGINE_GIT_ENV, GIT_PROGRAM_CONFIG, isolatedGitEnv } from "#app/utils/gitExec";
import { TRUSTED_DIRS } from "#app/utils/trustedBinary";

/**
 * What a tool that holds a credential and evaluates the checked-out tree runs with in the
 * sandbox (infracost: the pricing API key, the HCL it parses, the modules it clones with git).
 *
 * The shell's home and PATH are the agent's to influence: it writes to `~/.gitconfig`
 * (`core.sshCommand`, a credential helper, `core.fsmonitor`, `url.<base>.insteadOf`) and to
 * `~/.config/<tool>` before the tool starts, and a program of its own on a PATH entry it can
 * write is found first. Whatever the tool or the git it starts then runs has the credential in
 * its environment. So the tool gets, for this one run:
 *
 * - a home of its own, a new mode-0700 directory in the run's temp dir that the sandbox covers
 *   with a tmpfs inside the tool's namespace (see `privateHome` in `runSandboxed`), so it is
 *   empty when the tool starts, unreachable from the agent's shell while it runs, and removed
 *   afterwards. The engine's fenced scratch directory (`fencedScratch.ts`) is not used: the
 *   sandbox hides the engine data dir from every command, this one included.
 * - a PATH of the root-owned system directories and the directory the tool itself is installed
 *   in, found the way the other workflow tools are (never in the checkout or the run's temp dir).
 * - git told to read no user or system configuration, to ask nothing on a terminal, to start no
 *   program, and no `GIT_*` or `SSH_*` variable of the runner (see `isolatedToolEnv`).
 */
export interface ToolIsolation {
  /** the PATH the tool runs with. */
  readonly path: string;
  /** the tool's home: a directory that is a tmpfs inside its namespace. */
  readonly home: string;
  /** remove the home from the host; safe to call twice. */
  dispose(): void;
}

/** the tool's isolation, or the result to return in place of running it. */
export type PreparedIsolation = { isolation: ToolIsolation } | { result: RunResult };

/** a tool outside the checkout is not found on PATH: the result `runToolSandboxed` gives for a missing one. */
function missing(cmd: string): PreparedIsolation {
  return {
    result: { status: -1, stdout: "", stderr: `${cmd}: not found on PATH`, missing: true },
  };
}

/** the result of a run that was not started because its isolation could not be made. */
export function isolationRefusal(cmd: string, why: string): RunResult {
  return {
    status: -1,
    stdout: "",
    stderr:
      `not run: \`${cmd}\` holds a credential and reads code from the checked-out tree, and ${why}, ` +
      "so it was not run with the shell's home. This is neither a pass nor a failure.",
    missing: false,
    refused: true,
  };
}

/** make the isolation for one run of `cmd`; the caller calls `dispose` when the run is over. */
export function prepareToolIsolation(cmd: string): PreparedIsolation {
  const binary = workspaceToolBinary(cmd);
  if (binary === undefined) return missing(cmd);
  let home: string;
  try {
    home = mkdtempSync(join(readTempDir() ?? tmpdir(), "tool-home-"));
  } catch {
    return { result: isolationRefusal(cmd, "this runner could not make a home of its own for it") };
  }
  return {
    isolation: {
      path: [...TRUSTED_DIRS, dirname(binary)].join(":"),
      home,
      dispose: () => rmSync(home, { recursive: true, force: true }),
    },
  };
}

/** a name that points git or ssh at configuration, a program or an agent of the runner's. */
const INHERITED_NAME = /^(GIT_|SSH_)/i;

/**
 * `base` with every `GIT_*` and `SSH_*` variable removed, then git's own isolation set (no user
 * or system configuration, https only, no terminal prompt, the program-naming keys pinned on the
 * command-line scope where they win over a repository's `.git/config`) and the isolation's PATH.
 * `HOME`, the XDG directories and `TMPDIR` are set by the sandbox (see `privateHome`).
 */
export function isolatedToolEnv(
  base: Record<string, string>,
  isolation: ToolIsolation,
): Record<string, string> {
  const kept = Object.entries(base).filter(([name]) => !INHERITED_NAME.test(name));
  return {
    ...Object.fromEntries(kept),
    ...isolatedGitEnv({
      env: { ...ENGINE_GIT_ENV, GIT_TERMINAL_PROMPT: "0" },
      config: GIT_PROGRAM_CONFIG,
    }),
    PATH: isolation.path,
  };
}
