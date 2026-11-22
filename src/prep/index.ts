import { performance } from "node:perf_hooks";
import { spawn } from "@infraweaver-io/sandbox/subprocess";
import { installNodeDependencies } from "#app/prep/installNodeDependencies";
import { skippedInstall } from "#app/prep/installPlan";
import { installPythonDependencies } from "#app/prep/installPythonDependencies";
import { InstallNotRunError } from "#app/prep/treeGuard";
import type { PrepDefinition, PrepOptions, PrepResult } from "#app/prep/types";
import { log } from "#app/utils/cli";
import { isolatedGitEnv } from "#app/utils/gitExec";
import { liveEnv } from "#app/utils/processEnv";

export type { PrepOptions, PrepResult } from "#app/prep/types";

// register all prep steps here
const prepSteps: PrepDefinition[] = [installNodeDependencies, installPythonDependencies];

/**
 * tracked paths with staged or unstaged modifications, relative to the working
 * directory: `git restore -- <path>` reads pathspecs from there, while plain
 * `diff --name-only` prints them from the repository root (the run changes into
 * `payload.cwd`, so a subdirectory run's restore failed on a pathspec error).
 * `-z` keeps a non-ASCII path unquoted.
 */
async function dirtyTrackedPaths(): Promise<Set<string>> {
  const result = await spawn({
    cmd: "git",
    args: ["diff", "--name-only", "--relative", "-z", "HEAD"],
    env: { ...liveEnv(), ...isolatedGitEnv() },
    activityTimeout: 0,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git diff --name-only HEAD failed (exit ${result.exitCode}): ${result.stderr.trim() || "(no stderr)"}`,
    );
  }
  return new Set(result.stdout.split("\0").filter(Boolean));
}

/**
 * discard tracked-file mods left by prep steps so the customer checkout is
 * clean before agent tools run (#906: frozen installs run package lifecycle
 * scripts that rewrite tracked generated files like the msw worker, and the
 * resulting dirt makes `checkout_pr` refuse). only paths that were clean
 * before prep are restored — pre-existing dirt is never clobbered. untracked
 * files (e.g. node_modules) are unaffected.
 *
 * Outside `shell: enabled` prep runs beside the agent, so a path the agent edited
 * while the install ran would also look "dirtied since the snapshot". Only
 * lifecycle scripts rewrite tracked files, and those are suppressed unless
 * `shell: enabled`, so the restore is skipped whenever they were (see
 * `runPrepPhase`): there is nothing of prep's to undo, and a restore could only
 * discard the agent's own work. With `shell: enabled` the restore does run, and
 * the agent is not started until the install has finished (`armToolPlane`), so
 * there are no agent edits for it to find.
 */
async function restorePrepDirtiedFiles(preDirty: Set<string>): Promise<void> {
  const dirtied = [...(await dirtyTrackedPaths())].filter((path) => !preDirty.has(path));
  if (dirtied.length === 0) return;
  const result = await spawn({
    cmd: "git",
    args: ["restore", "--staged", "--worktree", "--", ...dirtied],
    env: { ...liveEnv(), ...isolatedGitEnv() },
    activityTimeout: 0,
  });
  if (result.exitCode !== 0) {
    log.warning(
      `» failed to restore ${dirtied.length} tracked file(s) modified by prep: ${result.stderr.trim() || "(no stderr)"}`,
    );
    return;
  }
  log.info(`» restored ${dirtied.length} tracked file(s) modified by prep: ${dirtied.join(", ")}`);
}

/**
 * run all prep steps sequentially.
 * failures are logged as warnings but don't stop the run.
 */
export async function runPrepPhase(options: PrepOptions): Promise<PrepResult[]> {
  log.debug("» starting prep phase...");
  const startTime = performance.now();
  const results: PrepResult[] = [];

  // prep is non-mutating by contract; snapshot so any tracked drift from
  // lifecycle scripts can be attributed to prep and restored, even when a
  // step fails partway through.
  // (skipped when lifecycle scripts are suppressed: nothing can have been rewritten)
  const preDirty = options.ignoreNodeScripts ? undefined : await dirtyTrackedPaths();

  try {
    for (const step of prepSteps) {
      const shouldRun = await step.shouldRun();
      if (!shouldRun) {
        log.debug(`» skipping ${step.name} (not applicable)`);
        continue;
      }

      log.debug(`» running ${step.name}...`);
      let result: PrepResult;
      try {
        result = await step.run(options);
      } catch (error) {
        // a command that was about to start on a tree that has become untrusted: not run
        if (error instanceof InstallNotRunError) {
          const skipped = skippedInstall(error.reason);
          results.push(skipped);
          log.warning(`» ${step.name}: ${skipped.issues[0]}`);
          continue;
        }
        // a step that dies (a killed install, a spawn failure) is one step's
        // problem: the others still run, and the agent is told why this one did not
        const reason = error instanceof Error ? error.message : String(error);
        result = {
          language: "unknown",
          dependenciesInstalled: false,
          issues: [`${step.name} failed: ${reason}`],
        };
      }
      results.push(result);

      if (result.dependenciesInstalled) {
        log.debug(`» ${step.name}: dependencies installed`);
      } else if (result.issues.length > 0) {
        log.warning(`» ${step.name}: ${result.issues[0]}`);
      }
    }
  } finally {
    if (preDirty) await restorePrepDirtiedFiles(preDirty);
  }

  const totalDurationMs = performance.now() - startTime;
  log.debug(`» prep phase completed (${Math.round(totalDurationMs)}ms)`);

  return results;
}
