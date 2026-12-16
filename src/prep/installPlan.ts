import type { SandboxMethod } from "@arkwarden/sandbox/runner";
import type { PrepResult } from "#app/prep/types";

/**
 * Where, if anywhere, the eager dependency install runs.
 *
 * An install is code execution the repository chooses: lifecycle scripts, a
 * pnpmfile, a Yarn release file or plugin, a `setup.py`, a build backend, a path
 * or VCS dependency. Reading the manifests to find the dangerous ones is a game
 * the manifest wins (TOML and YAML quote, continue and escape in ways a regex
 * does not follow, and pip's parser differs from any reimplementation), so the
 * question is not asked. Trust decides instead:
 *
 *   - an untrusted tree (a fork's pull request, a comment from a non-collaborator)
 *     gets no install at all;
 *   - otherwise the install runs in the engine's own sandbox, the PID namespace
 *     with the privilege drop, scrubbed environment and fenced runner files the
 *     agent's shell commands already run in, so whatever the manifest triggers
 *     runs where the agent's own commands do;
 *   - a runner that cannot sandbox skips the install, unless `shell: enabled`
 *     already gives the tree an unsandboxed shell (it then runs on the host, as
 *     it always has).
 *
 * The package managers' own switches (`--ignore-scripts`, `--ignore-pnpmfile`,
 * `YARN_ENABLE_SCRIPTS=0` with `--mode=skip-build`, pip's `--only-binary=:all:`)
 * stay on as a second layer, never the first.
 */
export type InstallPlan = { mode: "sandbox" } | { mode: "host" } | { mode: "skip"; reason: string };

export function planInstall(input: {
  /** why the tree is untrusted, if it is (see `untrustedTreeReason`) */
  untrustedReason: string | undefined;
  /** what the engine's sandbox probe found */
  sandbox: SandboxMethod;
  /** a CI run requires the sandbox; outside CI the shell tool has none either, and runs plain */
  ci: boolean;
  shell: "disabled" | "restricted" | "enabled";
}): InstallPlan {
  if (input.untrustedReason !== undefined) {
    return {
      mode: "skip",
      reason: `the checked-out tree is untrusted (${input.untrustedReason}), and installing its dependencies runs the repository's own code`,
    };
  }
  if (input.sandbox === "none" && input.ci) {
    return input.shell === "enabled"
      ? { mode: "host" }
      : {
          mode: "skip",
          reason:
            "this runner cannot sandbox (no PID namespace isolation), and installing dependencies runs the repository's own code",
        };
  }
  // outside CI there is no sandbox for the agent's shell either: `runSandboxed` runs plain there
  return { mode: "sandbox" };
}

/** the prep result for an install that was not run, which says so and what it means. */
export function skippedInstall(reason: string): PrepResult {
  return {
    language: "unknown",
    dependenciesInstalled: false,
    issues: [
      `not run: dependencies were not installed because ${reason}. Anything that needs them (tests, builds, scanners that load project code) was not run either; this is neither a pass nor a failure. Install them from the sandboxed shell if they are needed.`,
    ],
  };
}
