/**
 * Reading repo files as they exist on a pull request's BASE ref — the reviewed
 * state of the branch being merged into. See `baseRefConfig.ts` for why the
 * gate's repo-committed inputs come from there on a PR run; this module is only
 * the git plumbing, kept free of logging so the gate modules can import it.
 */

// the sync, restricted-env, timeout-bounded runner every other git shell-out
// uses (`resolveBaseRef` in mcp/terraform/paths.ts does the same) — a config
// read must not inherit the ambient env any more than a scanner does.
import { run } from "#app/mcp/terraform/subprocess";

/** `git show <ref>:<path>`, or null when the ref/path pair doesn't resolve. */
export function showAtRef(cwd: string, ref: string, path: string): string | null {
  const r = run("git", ["show", `${ref}:${path}`], cwd);
  return r.status === 0 ? r.stdout : null;
}

/** Candidate git refs for the PR's base, most-specific first. */
function baseRefCandidates(baseRef: string): string[] {
  return [`origin/${baseRef}`, `refs/remotes/origin/${baseRef}`, baseRef];
}

/** The first candidate for the PR's base that resolves to a commit, or null. */
export function resolveBaseCommitRef(cwd: string, baseRef: string): string | null {
  for (const ref of baseRefCandidates(baseRef)) {
    if (run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd).status === 0) {
      return ref;
    }
  }
  return null;
}

/**
 * A file as it exists on the base ref, path relative to `cwd`. `absent` means
 * the base resolved and has no such file (so none applies); `unavailable` means
 * we could not look, and must never be read as `absent`.
 */
export type BaseFileSource =
  | { kind: "unavailable" }
  | { kind: "absent"; ref: string }
  | { kind: "file"; ref: string; raw: string };

export function readFileAtBaseRef(
  cwd: string,
  baseRef: string | undefined,
  path: string,
): BaseFileSource {
  if (!baseRef) return { kind: "unavailable" };
  const ref = resolveBaseCommitRef(cwd, baseRef);
  if (!ref) return { kind: "unavailable" };
  // `./` makes the path relative to `cwd`, not the repository root.
  const raw = showAtRef(cwd, ref, `./${path}`);
  return raw === null ? { kind: "absent", ref } : { kind: "file", ref, raw };
}

/** Every file under `dir` on the base ref (empty when the directory is absent
 *  there), paths relative to `cwd`. */
export function readTreeAtBaseRef(
  cwd: string,
  baseRef: string | undefined,
  dir: string,
): { kind: "unavailable" } | { kind: "tree"; ref: string; files: { path: string; raw: string }[] } {
  if (!baseRef) return { kind: "unavailable" };
  const ref = resolveBaseCommitRef(cwd, baseRef);
  if (!ref) return { kind: "unavailable" };
  // ls-tree reports paths relative to `cwd` unless --full-name is given.
  // -z: NUL-separated and never quoted — a quoted non-ASCII name would not
  // resolve in `git show`, silently dropping that file from the base policy.
  const listing = run("git", ["ls-tree", "-r", "-z", "--name-only", ref, "--", `./${dir}/`], cwd);
  if (listing.status !== 0) return { kind: "unavailable" };
  const files: { path: string; raw: string }[] = [];
  for (const path of listing.stdout.split("\0").filter(Boolean)) {
    const raw = showAtRef(cwd, ref, `./${path}`);
    if (raw !== null) files.push({ path, raw });
  }
  return { kind: "tree", ref, files };
}
