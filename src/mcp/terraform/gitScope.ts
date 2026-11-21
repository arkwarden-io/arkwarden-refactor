import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { run, runAsync } from "#app/mcp/terraform/subprocess";

/**
 * Two things every base-vs-head comparison needs, kept in one place so they stop
 * drifting apart:
 *
 *   - paths. `git` reports repository-root-relative paths, while a scan's
 *     findings are relative to the scan directory `cwd`, which is a repository
 *     SUBDIRECTORY when the `cwd` input points below the root. `scanPrefix` is
 *     that directory's path from the root and `relativeToPrefix` re-bases a git
 *     path onto it.
 *   - the base itself. `checkOutDetached` puts a ref in a throwaway detached
 *     worktree so the checkout the agent works in is never touched.
 */

/**
 * `git rev-parse --show-prefix`: the path from the repository root to `cwd`,
 * POSIX, with a trailing slash (`infra/prod/`); empty at the root. Null when git
 * cannot say.
 */
export function scanPrefixOrNull(cwd: string): string | null {
  const r = run("git", ["rev-parse", "--show-prefix"], cwd);
  return r.status === 0 ? toPosixRepoPath(r.stdout.trim()) : null;
}

/** {@link scanPrefixOrNull}, with "the root" for a `cwd` git cannot place. */
export function scanPrefix(cwd: string): string {
  return scanPrefixOrNull(cwd) ?? "";
}

/** A git path as a POSIX path with no leading `./`. */
export function toPosixRepoPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * A repository-root-relative path re-based onto the scan directory (`prefix`
 * from {@link scanPrefix}); null when it lies outside that directory.
 */
export function relativeToPrefix(repoPath: string, prefix: string): string | null {
  const p = toPosixRepoPath(repoPath);
  return p.startsWith(prefix) ? p.slice(prefix.length) : null;
}

/** A detached worktree of `ref`, for the scan directory's own subtree. */
export interface DetachedWorktree {
  /** the worktree's root. */
  root: string;
  /** the scan directory inside it: `root` joined with the prefix. */
  cwd: string;
  /** the scan directory's path from the repository root. */
  prefix: string;
  /** remove the worktree and its parent directory. */
  close: () => void;
}

/**
 * Check `ref` out in a detached worktree under `tmp`, or null when git cannot.
 *
 * The parent comes from `mkdtemp` and the worktree goes in a not-yet-existing
 * child: `git worktree add` refuses a path that exists, and a predictable name is
 * one a local actor could pre-create or symlink. `label` names the parent
 * (`<label>-XXXXXX`). The caller must `close()` the result, in a `finally`.
 */
export async function checkOutDetached(opts: {
  cwd: string;
  ref: string;
  tmp: string;
  label: string;
}): Promise<DetachedWorktree | null> {
  const { cwd, ref } = opts;
  const prefix = scanPrefix(cwd);
  const parent = mkdtempSync(join(opts.tmp, `${opts.label}-`));
  const root = join(parent, "wt");
  // populating a worktree writes the whole tree: the one slow step, so it does not block the host
  const added = await runAsync("git", ["worktree", "add", "--detach", "--quiet", root, ref], cwd);
  if (added.status !== 0) {
    rmSync(parent, { recursive: true, force: true });
    return null;
  }
  return {
    root,
    cwd: prefix ? join(root, prefix) : root,
    prefix,
    close: () => {
      run("git", ["worktree", "remove", "--force", root], cwd);
      rmSync(parent, { recursive: true, force: true });
    },
  };
}
