// The engine's own `git`, run with no user or system configuration.
//
// A bare `$("git", ...)` reads `~/.gitconfig`, `$XDG_CONFIG_HOME/git/config` and the
// system file. Any of them can run a program (`core.fsmonitor`, `core.pager`, `alias.*`,
// `gpg.program`, a `filter.*` driver such as the `lfs` one the runner image registers) or
// move a remote (`url.<base>.insteadOf`), and a program that runs there runs in the
// engine's own process tree, outside the sandbox, with the run's secrets. The sandboxed
// shell no longer shares or can write the runner's home (see `home.ts` of `@arkwarden/sandbox`), but the
// engine does not rely on that: every git it starts ignores both files.
//
// What the repository's own `.git/config` can name is closed off the same way. An earlier step
// that ran the checkout's code (a husky or lefthook install, a `prepare` script) can leave
// `core.hooksPath` or `core.fsmonitor` pointing at a program the pull request controls, and git
// would start it here, in the action's PID namespace, where `/proc/<pid>/environ` holds the
// run's secrets. So every engine git turns hooks off and pins the program-naming keys
// (`GIT_PROGRAM_PINS`) on the command-line scope, which wins over the repository file, and
// speaks only https (`GIT_ALLOW_PROTOCOL`), the one transport the engine ever uses.
//
// Some keys name the program in their own subsection, so no fixed list can pin them: the
// `filter.<name>.clean|smudge|process` a `.gitattributes` line selects (run by add, checkout,
// status, diff), `diff.<name>.textconv|command` and `merge.<name>.driver`. Those are found in the
// repository's configuration (and what it includes) before each call, and each one found is
// replaced on the command-line scope with a harmless value; `diff`, `log` and `show` also run
// with `--no-ext-diff --no-textconv`. What this does not cover: a program named by a key that
// is not in these families (an alias is only reached by name, which the git tool refuses), and
// a repository whose configuration changes between the read and the call.
//
// `safe.directory` is the one setting such a call still needs, for a checkout owned by
// another user (a container job). `actions/checkout` records it in the global file, which
// is now ignored, so it is given the way git trusts: on the command line, here as
// `GIT_CONFIG_COUNT` entries. The repository's own `.git/config` is still read; it is
// sealed read-only in the shell.

import { execFileSync } from "node:child_process";
import { $, $async, GIT_PROGRAM_PINS } from "@arkwarden/sandbox/shell";
import { engineProgram } from "#app/utils/trustedBinary";

/**
 * Environment that makes git read neither the user's nor the system's configuration, nor
 * any handed down through `GIT_CONFIG_PARAMETERS` or an earlier `GIT_CONFIG_COUNT`.
 */
export const GIT_ISOLATION_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_PARAMETERS: "",
});

/**
 * Keys that make git start a program, as `key: value` for the command-line scope: hooks off,
 * then the sandbox package's pins (fsmonitor, ssh command, credential helper, signing
 * programs, editors, pager). `GIT_PROGRAM_PINS` is a flat `-c key=value` argv list.
 */
export const GIT_PROGRAM_CONFIG: Readonly<Record<string, string>> = Object.freeze({
  "core.hooksPath": "/dev/null",
  // `diff.external` runs for every diff unless `--no-ext-diff` is given (the engine's diff,
  // log and show give it; this covers the other commands that diff, which then fail instead)
  "diff.external": "",
  ...Object.fromEntries(
    GIT_PROGRAM_PINS.filter((arg) => arg !== "-c").map((pin) => {
      const at = pin.indexOf("=");
      return [pin.slice(0, at), pin.slice(at + 1)];
    }),
  ),
});

/**
 * Transport and proxy limits for the engine's own git: https only (no `file`, `ext`, `ssh`
 * or `git` remote can be reached through a planted URL), and no `core.gitProxy` program,
 * which a `-c` value cannot override because git keeps the first one it reads.
 */
export const ENGINE_GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_ALLOW_PROTOCOL: "https",
  GIT_PROXY_COMMAND: "",
});

/** the repository keys that name a program in a subsection of their own */
const DRIVER_KEYS = "^(filter|diff|merge)\\..+\\.(clean|smudge|process|textconv|command|driver)$";

/** what each driver key is replaced with: a filter or textconv that passes content through, nothing to run otherwise */
const NEUTRAL_DRIVER_VALUE: Readonly<Record<string, string>> = {
  clean: "cat",
  smudge: "cat",
  textconv: "cat",
  process: "",
  command: "",
  driver: "",
};

/**
 * The configuration that switches off every per-name program the repository (and the files it
 * includes) defines: a `filter`'s `clean`, `smudge` and `process`, a `diff`'s `textconv` and
 * `command`, a `merge`'s `driver`. Read with the user and system files ignored, so the keys
 * found are the repository's own. Empty when there is nothing to neutralise or git cannot say.
 */
export function repositoryDriverConfig(cwd?: string): Record<string, string> {
  let output: string;
  try {
    output = execFileSync(
      engineProgram("git"),
      ["config", "--includes", "--get-regexp", "-z", DRIVER_KEYS],
      {
        cwd,
        encoding: "utf-8",
        // env-direct: a child-process env, with only the PATH git is found on
        env: { PATH: process.env.PATH ?? "", ...isolatedGitEnv() },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      },
    );
  } catch {
    // exit 1: no such key; anything else: git cannot say, and there is nothing to neutralise
    return {};
  }
  const neutral: Record<string, string> = {};
  for (const entry of output.split("\0")) {
    const key = entry.split("\n", 1)[0];
    if (!key) continue;
    const parts = key.split(".");
    const variable = parts[parts.length - 1] ?? "";
    const replacement = NEUTRAL_DRIVER_VALUE[variable];
    if (replacement === undefined) continue;
    neutral[key] = replacement;
    // a filter that is required fails the command when its program is not what it expects
    if (parts[0] === "filter") neutral[`${parts.slice(0, -1).join(".")}.required`] = "false";
  }
  return neutral;
}

const DIFFING_COMMANDS = new Set(["diff", "log", "show"]);

/** `args` with `--no-ext-diff --no-textconv` right after a `diff`, `log` or `show` subcommand. */
function withoutDiffPrograms(args: string[]): string[] {
  let at = 0;
  while ((args[at] === "-c" || args[at] === "-C") && at + 1 < args.length) at += 2;
  const command = args[at];
  if (command === undefined || !DIFFING_COMMANDS.has(command)) return args;
  const missing = ["--no-ext-diff", "--no-textconv"].filter((flag) => !args.includes(flag));
  return missing.length === 0
    ? args
    : [...args.slice(0, at + 1), ...missing, ...args.slice(at + 1)];
}

type ShellOptions = NonNullable<Parameters<typeof $>[2]>;

export type GitExecOptions = Omit<ShellOptions, "env"> & {
  /** extra environment, merged over the restricted base and the isolation set. */
  env?: Record<string, string>;
  /** configuration to apply for this call only, as `key: value` (the command-line scope). The pinned program keys win over it. */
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
  return {
    ...rest,
    env: isolatedGitEnv({
      env: { ...ENGINE_GIT_ENV, ...env },
      config: { ...config, ...GIT_PROGRAM_CONFIG, ...repositoryDriverConfig(options.cwd) },
    }),
  };
}

/** Run `git args` through `$` with the user and system configuration switched off. */
export function gitExec(args: string[], options: GitExecOptions = {}): string {
  return $(engineProgram("git"), withoutDiffPrograms(args), invocation(options));
}

/** `gitExec` that does not block the host (see `$async`): for the calls that can run long. */
export function gitExecAsync(args: string[], options: GitExecOptions = {}): Promise<string> {
  return $async(engineProgram("git"), withoutDiffPrograms(args), invocation(options));
}
