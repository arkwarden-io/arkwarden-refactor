// The home directory the sandboxed shell runs with.
//
// The shell used to share the runner's HOME with the engine, whose own spawns (git,
// terraform, tflint, Checkov) read their user configuration from it outside the sandbox:
// a `~/.gitconfig` with `core.fsmonitor`, a `~/.terraformrc` with `dev_overrides`, a
// `~/.checkov.yaml` with `external-checks-dir`, a `~/.tflint.hcl`. Anything the shell
// appended there ran later with the run's secrets. So the shell gets a home of its own, in
// the run's temp dir, with the XDG directories under it, and the runner's real home is
// mounted read-only in the shell's namespace (see `homeSealCommands`). What the shell's
// tools write to their caches and config stays in this directory.

import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTempDir } from "#app/utils/env";

/** The directory under the run's temp dir that holds the shell's home. */
const SHELL_HOME_DIRNAME = "shell-home";

/** the names the shell's environment points at the throwaway home, with their sub-paths. */
const HOME_VARIABLES = {
  XDG_CONFIG_HOME: [".config"],
  XDG_DATA_HOME: [".local", "share"],
  XDG_CACHE_HOME: [".cache"],
  XDG_STATE_HOME: [".local", "state"],
  XDG_RUNTIME_DIR: [".run"],
} as const;

let fallbackHome: string | undefined;

/**
 * The shell's home: `<run temp dir>/shell-home`, created when missing. Outside an action
 * run (no temp dir) a private directory under the system temp dir, once per process.
 */
function shellHomeDir(): string {
  const tempDir = readTempDir();
  if (tempDir) {
    const home = join(tempDir, SHELL_HOME_DIRNAME);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return home;
  }
  fallbackHome ??= mkdtempSync(join(tmpdir(), "shell-home-"));
  return fallbackHome;
}

/**
 * `HOME` and the XDG directories for the sandboxed shell, all under its own home and all
 * created. They replace the runner's, which the environment allow-list otherwise passes on.
 */
export function shellHomeEnv(home: string = shellHomeDir()): Record<string, string> {
  const env: Record<string, string> = { HOME: home };
  for (const [name, parts] of Object.entries(HOME_VARIABLES)) {
    const dir = join(home, ...parts);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    env[name] = dir;
  }
  return env;
}

/** the temp directory a tool with a home of its own gets, under that home */
const PRIVATE_TMP = ".tmp";

/**
 * The environment for a command whose home is `home` and nothing the shell shares: `HOME`, the
 * XDG directories and `TMPDIR` under it. Nothing is created here (the home is a mount point on
 * the host and a tmpfs only inside the command's namespace); `privateHomeDirs` lists what the
 * command's own start-up creates.
 */
export function privateHomeEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, TMPDIR: join(home, PRIVATE_TMP) };
  for (const [name, parts] of Object.entries(HOME_VARIABLES)) env[name] = join(home, ...parts);
  return env;
}

/** the directories `privateHomeEnv` points at, each of which must exist before the command starts. */
export function privateHomeDirs(home: string): string[] {
  return Object.values(privateHomeEnv(home)).filter((dir) => dir !== home);
}
