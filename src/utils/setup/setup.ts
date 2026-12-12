import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { $, $async } from "@arkwarden/sandbox/shell";
import { BOT_EMAIL, BOT_LOGIN, PRODUCT_SLUG } from "#app/brand";
import type { ShellPermission } from "#app/external";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import * as core from "#app/utils/github/ghaCore";
import type { OctokitWithPlugins } from "#app/utils/github/github";
import { gitServerUrl } from "#app/utils/github/serverUrl";
import { isInsideDocker } from "#app/utils/globals";
import { actionEnv, readRawEnv, runnerEnv, setEnvVar } from "#app/utils/processEnv";
import { TEMP_DIR_STATE_KEY } from "#app/utils/setup/tempDirCleanup";
import { engineProgram } from "#app/utils/trustedBinary";

export interface SetupOptions {
  tempDir: string;
}

/**
 * Create a shared temp directory for the action
 */
export function createTempDirectory(): string {
  const sharedTempDir = mkdtempSync(join(tmpdir(), `${PRODUCT_SLUG}-`));
  setEnvVar("ARKWARDEN_TEMP_DIR", sharedTempDir);
  // Hand the path to the `post:` hook so it can delete the directory. The env
  // var alone is not enough: `post:` runs in a separate node process, so it
  // never sees a `process.env` mutation made here. `$GITHUB_STATE` survives
  // that boundary and is explicitly preserved by `wipeRunnerLeakSurface()`.
  core.saveState(TEMP_DIR_STATE_KEY, sharedTempDir);
  log.info(`» created temp dir at ${sharedTempDir}`);
  return sharedTempDir;
}

/**
 * The run's shared temp directory: the one `createTempDirectory` already made in
 * this process, or a new one when there is none. A second `createTempDirectory`
 * would overwrite `ARKWARDEN_TEMP_DIR` and the `$GITHUB_STATE` key the post
 * hook reads, leaking the first directory (and the CLI installed into it) and
 * sending later installs to a directory that misses the first one's cache.
 */
export function sharedTempDirectory(): string {
  const existing = actionEnv.ARKWARDEN_TEMP_DIR;
  if (existing && existsSync(existing)) return existing;
  return createTempDirectory();
}

/**
 * snapshot-and-delete the GHA runner's known credential leak surfaces inside
 * `$RUNNER_TEMP` before the agent spawns. without this, a shell-capable agent
 * can grep:
 *   - `_runner_file_commands/set_output_*` for `core.setOutput('token', ghs_…)`
 *     calls made by earlier composite-action steps (e.g.
 *     arkwarden-io/arkwarden-refactor/get-installation-token);
 *   - `<uuid>.sh` rendered step scripts whose `run: |` body embeds
 *     `${{ steps.token.outputs.token }}` literally (GHA expands BEFORE writing);
 *   - `git-credentials-*.config` written by `actions/checkout@v6` for the
 *     workflow GITHUB_TOKEN.
 *
 * the running bash process already has its own `.sh` open via fd, so the
 * unlink is safe — `unlink` removes the dirent, the kernel keeps reading.
 *
 * preserves every `_runner_file_commands/` file path the runner pre-allocated
 * for OUR step — `$GITHUB_OUTPUT`, `$GITHUB_ENV`, `$GITHUB_PATH`,
 * `$GITHUB_STATE`, `$GITHUB_STEP_SUMMARY`. those are read by the runner
 * AFTER we exit (or by our own `post:` hook), and wiping them would break
 * arkwarden's `result` output, `post:` state handoff, and job summary.
 *
 * silent no-op when `$RUNNER_TEMP` is unset (local dev, `pnpm dev:run`).
 * per-file errors are tolerated — the runner may delete files between
 * our readdir and our unlink.
 */
export function wipeRunnerLeakSurface(): void {
  const runnerTemp = runnerEnv.RUNNER_TEMP;
  if (!runnerTemp) return;

  const preserve = new Set<string>();
  for (const envVar of [
    "GITHUB_OUTPUT",
    "GITHUB_ENV",
    "GITHUB_PATH",
    "GITHUB_STATE",
    "GITHUB_STEP_SUMMARY",
  ]) {
    const path = readRawEnv(envVar);
    if (!path) continue;
    try {
      preserve.add(realpathSync(path));
    } catch {
      // path may not exist yet — preserve the literal in case it gets created later
      preserve.add(path);
    }
  }

  const wiped: string[] = [];

  const tryUnlink = (path: string): void => {
    let resolved = path;
    try {
      resolved = realpathSync(path);
    } catch {
      // file may already be gone — fall through to unlink for the race-tolerant path
    }
    if (preserve.has(resolved) || preserve.has(path)) return;
    try {
      unlinkSync(path);
      wiped.push(path);
    } catch {
      // race-tolerant: file may have been deleted between readdir and unlink
    }
  };

  const listDir = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };

  const fileCommandsDir = join(runnerTemp, "_runner_file_commands");
  for (const entry of listDir(fileCommandsDir)) {
    tryUnlink(join(fileCommandsDir, entry));
  }

  for (const entry of listDir(runnerTemp)) {
    if (entry.endsWith(".sh") || /^git-credentials-.*\.config$/.test(entry)) {
      tryUnlink(join(runnerTemp, entry));
    }
  }

  if (wiped.length > 0) {
    log.info(`» wiped ${wiped.length} leak-surface file(s) from $RUNNER_TEMP`);
    log.debug(`» wiped paths: ${wiped.join(", ")}`);
  }
}

/**
 * Setup the test repository for running actions
 */
export async function setupTestRepo(options: SetupOptions): Promise<void> {
  const tempDir = options.tempDir;
  const repo = runnerEnv.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  log.info(`» cloning ${repo} into ${tempDir}...`);

  // use https with token in ci or when running inside docker
  if (runnerEnv.CI || isInsideDocker) {
    const token = runnerEnv.GITHUB_TOKEN ?? runnerEnv.GH_TOKEN;
    if (!token) {
      throw new Error("GITHUB_TOKEN or GH_TOKEN is required for https clone in ci or docker");
    }
    await $async(engineProgram("git"), [
      "clone",
      `https://x-access-token:${token}@github.com/${repo}.git`,
      tempDir,
    ]);
  } else {
    await $async(engineProgram("git"), ["clone", `git@github.com:${repo}.git`, tempDir]);
  }
}

/**
 * build an env suitable for targeting a specific git repo via `cwd`.
 *
 * inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE override cwd resolution,
 * which matters when this code runs as a child of `git push` (pre-push hook)
 * or inside another git subcommand. if we don't strip them, a call that
 * names `repoDir` in cwd silently operates on the outer repo instead.
 */
function envScopedToRepo(): NodeJS.ProcessEnv {
  // env-direct: copies the whole inherited environment for git children, minus GIT_* below
  const scoped = { ...process.env };
  for (const key of Object.keys(scoped)) {
    if (key.startsWith("GIT_")) delete scoped[key];
  }
  return scoped;
}

/**
 * remove any `[includeIf ...]` entries from the local git config so that
 * actions/checkout-persisted credentials don't ride alongside ASKPASS-provided
 * auth for subsequent git operations.
 *
 * SECURITY: git config subsection values can contain arbitrary characters
 * including `$(...)` command substitutions, and `${IFS}` spacing tricks defeat
 * naive split-on-space filtering. we read keys via the `-z` (null-terminated)
 * output format and feed them to a spawn-array `git config --unset-all` so
 * the shell never interpolates key contents — closing the RCE path that a
 * string-interpolated `execSync(...)` would expose.
 */
export function removeIncludeIfEntries(repoDir: string): void {
  const env = envScopedToRepo();
  let configOutput: string;
  try {
    configOutput = execSync("git config --local --get-regexp -z ^includeif\\.", {
      cwd: repoDir,
      encoding: "utf-8",
      stdio: "pipe",
      env,
    });
  } catch {
    log.debug("» no includeIf credential entries to remove");
    return;
  }
  const seen = new Set<string>();
  for (const entry of configOutput.split("\0")) {
    if (!entry) continue;
    // -z format: each entry is "<key>\n<value>". the key is up to the first newline.
    const nl = entry.indexOf("\n");
    const key = nl === -1 ? entry : entry.slice(0, nl);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    try {
      // execFileSync (not execSync) so the key — which can contain arbitrary
      // characters including shell metacharacters and $() command substitutions
      // — is passed as an argv element and never interpolated by a shell.
      // this is the load-bearing side of a9aa3b2b's injection fix.
      execFileSync(engineProgram("git"), ["config", "--local", "--unset-all", key], {
        cwd: repoDir,
        stdio: "pipe",
        env,
      });
    } catch (error) {
      log.debug(`» failed to unset ${key}: ${errorMessage(error)}`);
    }
  }
  if (seen.size > 0)
    log.info(
      `» removed ${seen.size} includeIf credential ${seen.size === 1 ? "entry" : "entries"}`,
    );
}

export interface GitContext {
  gitToken: string;
  owner: string;
  name: string;
  octokit: OctokitWithPlugins;
  toolState: ToolState;
  // shell permission level — controls hook and security behavior:
  //   enabled: full shell, hooks run, no restrictions
  //   restricted: MCP shell in stripped env, hooks run, token protection on auth ops
  //   disabled: no shell, hooks disabled globally, all code execution paths blocked
  shell: ShellPermission;
  postCheckoutScript: string | null;
}

export type SetupGitParams = GitContext;

/**
 * setup git configuration and authentication for the repository.
 * - configures git identity (user.email, user.name)
 * - sets up authentication via gitToken (minimal contents:write)
 *
 * gitToken is a minimal-permission token (contents + workflows) used for git operations.
 * it is assumed to be potentially exfiltratable, so it has limited scope.
 */
export async function setupGit(params: SetupGitParams): Promise<void> {
  const repoDir = process.cwd();

  // 1. configure git identity
  log.info("» setting up git configuration...");
  try {
    // check current config - only set defaults if not configured or using generic bot
    let currentEmail = "";
    try {
      currentEmail = execSync("git config user.email", {
        cwd: repoDir,
        stdio: "pipe",
        encoding: "utf-8",
      }).trim();
    } catch {
      // not configured
    }

    const shouldSetDefaults =
      !currentEmail || currentEmail === "github-actions[bot]@users.noreply.github.com";

    if (shouldSetDefaults) {
      // plain noreply email with no numeric account id — the upstream id
      // resolved commits to the wrong bot account on GitHub.
      execSync(`git config --local user.email "${BOT_EMAIL}"`, {
        cwd: repoDir,
        stdio: "pipe",
      });
      execSync(`git config --local user.name "${BOT_LOGIN}"`, {
        cwd: repoDir,
        stdio: "pipe",
      });
      log.debug("» git user configured (using defaults)");
    } else {
      log.debug(`» git user already configured (${currentEmail}), skipping`);
    }

    // SECURITY: disable git hooks when shell is disabled to prevent code execution.
    // in restricted mode, the git MCP tool passes its own core.hooksPath
    // override, since its spawn runs outside the sandbox.
    // in enabled mode, the agent has full shell anyway.
    // in disabled mode, hooks are the primary code-execution escape vector.
    if (params.shell === "disabled") {
      execSync("git config --local core.hooksPath /dev/null", {
        cwd: repoDir,
        stdio: "pipe",
      });
      log.debug("» git hooks disabled (shell=disabled)");
    }
  } catch (error) {
    // If git config fails, log warning but don't fail the action
    // This can happen if we're not in a git repo or git isn't available
    log.info(`Failed to set git config: ${errorMessage(error)}`);
  }

  // 2. setup authentication
  // remove existing git auth headers that actions/checkout might have set
  try {
    execSync(`git config --local --unset-all http.${gitServerUrl()}/.extraheader`, {
      cwd: repoDir,
      stdio: "pipe",
    });
    log.info("» removed existing authentication headers");
  } catch {
    log.debug("» no existing authentication headers to remove");
  }

  // remove includeIf entries that actions/checkout@v6 uses for credential persistence.
  // v6 stores credentials in an external file loaded via includeIf.gitdir, which our
  // --unset-all above doesn't catch. without this, stale credentials from actions/checkout
  // would be sent alongside ASKPASS-provided credentials.
  removeIncludeIfEntries(repoDir);

  // SECURITY: set origin URL without token - auth is injected via GIT_ASKPASS
  // in $git() calls. this prevents token leakage to git hooks and subprocesses.
  const originUrl = `${gitServerUrl()}/${params.owner}/${params.name}.git`;
  $(engineProgram("git"), ["remote", "set-url", "origin", originUrl], { cwd: repoDir });

  // `set-url` writes remote.origin.url only, but push_branch reads `get-url --push`,
  // which prefers a pre-existing remote.origin.pushurl and honours
  // url.*.pushInsteadOf from the runner's global config. --replace-all is exit-0
  // for absent, single- and multi-valued.
  $(
    engineProgram("git"),
    ["config", "--local", "--replace-all", "remote.origin.pushurl", originUrl],
    {
      cwd: repoDir,
    },
  );

  // initialize pushUrl to base repo - may be updated by checkout_pr for fork PRs
  params.toolState.pushUrl = originUrl;
  params.toolState.originUrl = originUrl;

  // disable credential helpers to prevent prompts and ensure clean auth state
  $(engineProgram("git"), ["config", "--local", "credential.helper", ""], { cwd: repoDir });

  // pin the run-entry HEAD for the checkout_pr initial-branch invariant; see
  // captureInitialHead for the named-branch vs detached split and why it
  // matters (zed-industries/cloud 2026-05-18 cross-PR clobber shape).
  params.toolState.initialHead = captureInitialHead(repoDir);
  params.toolState.initialSha = captureInitialSha(repoDir);

  log.info("» git authentication configured");
}

/**
 * snapshot the current HEAD as either a branch name (when on a named branch)
 * or a literal SHA (when detached). used by setupGit to pin the run-entry
 * position and by checkout_pr to compare the live HEAD against it.
 *
 * splitting the two cases is load-bearing: `git rev-parse --abbrev-ref HEAD`
 * returns the sentinel string `"HEAD"` on detached entry — which is the
 * default `actions/checkout` state for `pull_request` events. storing that
 * raw string would make any future detached state (including a subagent's
 * `git checkout --detach <sha>`) compare equal.
 */
/** the commit HEAD points at now, or undefined when git cannot say (an unborn branch). */
function captureInitialSha(repoDir: string): string | undefined {
  try {
    const sha = $(engineProgram("git"), ["rev-parse", "HEAD"], { cwd: repoDir, log: false }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

export function captureInitialHead(
  repoDir: string,
): { kind: "branch"; name: string } | { kind: "detached"; sha: string } {
  try {
    const name = $(engineProgram("git"), ["symbolic-ref", "--short", "HEAD"], {
      cwd: repoDir,
      log: false,
    }).trim();
    if (name) return { kind: "branch", name };
  } catch {
    // detached HEAD — fall through
  }
  const sha = $(engineProgram("git"), ["rev-parse", "HEAD"], {
    cwd: repoDir,
    log: false,
  }).trim();
  return { kind: "detached", sha };
}
