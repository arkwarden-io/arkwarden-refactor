// The engine's own `git`, run with no user or system configuration.
//
// A bare `$("git", ...)` reads `~/.gitconfig`, `$XDG_CONFIG_HOME/git/config` and the
// system file. Any of them can run a program (`core.fsmonitor`, `core.pager`, `alias.*`,
// `gpg.program`, a `filter.*` driver such as the `lfs` one the runner image registers) or
// move a remote (`url.<base>.insteadOf`), and a program that runs there runs in the
// engine's own process tree, outside the sandbox, with the run's secrets. The sandboxed
// shell no longer shares or can write the runner's home (see `shellHome.ts`), but the
// engine does not rely on that: every git it starts ignores both files.
//
// `safe.directory` is the one setting such a call still needs, for a checkout owned by
// another user (a container job). `actions/checkout` records it in the global file, which
// is now ignored, so it is given the way git trusts: on the command line, here as
// `GIT_CONFIG_COUNT` entries. The repository's own `.git/config` is still read; it is
// sealed read-only in the shell.

import { $, $async } from "@infraweaver-io/sandbox/shell";

/**
 * Environment that makes git read neither the user's nor the system's configuration, nor
 * any handed down through `GIT_CONFIG_PARAMETERS` or an earlier `GIT_CONFIG_COUNT`.
 */
export const GIT_ISOLATION_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_PARAMETERS: "",
});

type ShellOptions = NonNullable<Parameters<typeof $>[2]>;

export type GitExecOptions = Omit<ShellOptions, "env"> & {
  /** extra environment, merged over the restricted base and the isolation set. */
  env?: Record<string, string>;
  /** configuration to apply for this call only, as `key: value` (the command-line scope). */
  config?: Record<string, string>;
};

/**
 * The environment for one isolated git call: the isolation set, `safe.directory` and the
 * call's own `config` as `GIT_CONFIG_*` entries, then `env` on top.
 */
export function isolatedGitEnv(
  options: Pick<GitExecOptions, "env" | "config"> = {},
): Record<string, string> {
  const config = { ...options.config, "safe.directory": "*" };
  const env: Record<string, string> = {
    ...GIT_ISOLATION_ENV,
    GIT_CONFIG_COUNT: String(Object.keys(config).length),
  };
  Object.entries(config).forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return { ...env, ...options.env };
}

function invocation(options: GitExecOptions): ShellOptions {
  const { env, config, ...rest } = options;
  return { ...rest, env: isolatedGitEnv({ ...(env && { env }), ...(config && { config }) }) };
}

/** Run `git args` through `$` with the user and system configuration switched off. */
export function gitExec(args: string[], options: GitExecOptions = {}): string {
  return $("git", args, invocation(options));
}

/** `gitExec` that does not block the host (see `$async`): for the calls that can run long. */
export function gitExecAsync(args: string[], options: GitExecOptions = {}): Promise<string> {
  return $async("git", args, invocation(options));
}
