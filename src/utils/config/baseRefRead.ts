/**
 * Reading repo files as they exist on a pull request's BASE ref — the reviewed
 * state of the branch being merged into. See `baseRefConfig.ts` for why the
 * gate's repo-committed inputs come from there on a PR run; this module is only
 * the git plumbing, kept free of logging so the gate modules can import it.
 */

import { isShallow } from "#app/mcp/terraform/baseHistory";
// the sync, restricted-env, timeout-bounded runner every other git shell-out
// uses (`resolveBaseRef` in mcp/terraform/paths.ts does the same) — a config
// read must not inherit the ambient env any more than a scanner does.
import { run } from "#app/mcp/terraform/subprocess";
import { readPullRequestEvent } from "#app/utils/github/pullRequestEvent";
import { liveEnv } from "#app/utils/processEnv";
import { buildModuleFetchGitEnv, moduleFetchHosts } from "#app/utils/setup/moduleFetch";

/**
 * The base could not be made available, so the policy a PR is judged by cannot
 * be read from a state the PR did not write. Thrown rather than degraded to the
 * head's values: a run that cannot see the base must not fall back to the very
 * files the PR controls.
 */
export class BaseRefUnavailableError extends Error {
  constructor(baseRef: string, detail: string) {
    super(
      `the base branch "${baseRef}" is not available locally and could not be fetched (${detail}). ` +
        "The review reads the policy from the base so a pull request cannot relax it, and will not " +
        "fall back to the pull request's own files. Check that the base branch exists on origin " +
        "and that the job's token can read it.",
    );
    this.name = "BaseRefUnavailableError";
  }
}

/** a branch name safe to hand to `git fetch` as a refspec: no leading dash, no `..`, no git-special characters. */
const SAFE_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
function isSafeBranch(name: string): boolean {
  return (
    SAFE_BRANCH.test(name) &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.endsWith("/") &&
    !name.endsWith(".") &&
    !name.endsWith(".lock") &&
    !name.includes("/.")
  );
}

/**
 * Authorises the one base fetch of an Azure Pipelines build (`persistCredentials: false` leaves no
 * credential behind) with the job token as a bearer header, as Microsoft documents for `git` in a
 * script step. Scoped to the collection's host; nothing is written to the git config.
 */
function azureFetchAuth(
  token: string | undefined,
  collectionUri: string | undefined,
): Record<string, string> | undefined {
  if (!token || !collectionUri) return undefined;
  let host: string;
  try {
    host = new URL(collectionUri).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (host !== "dev.azure.com" && !host.endsWith(".visualstudio.com")) return undefined;
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: bearer ${token}`,
  };
}

/** the commit a ref names, or undefined when it does not resolve. */
function revOf(cwd: string, ref: string): string | undefined {
  const r = run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

// the base is fetched once per (cwd, baseRef) per process.
const ensured = new Set<string>();

/**
 * Make `origin/<baseRef>` a ref the readers can trust, so a workflow does not
 * have to check out the whole history (`fetch-depth: 2` is enough) for the
 * policy to come from the base.
 *
 * Skipped when the ref already exists and, if the pull request event names the
 * base commit, points at it. Otherwise it is fetched with an explicit
 * destination refspec (a single-branch checkout configures a head-only one, so
 * a bare `origin <base>` would never create the tracking ref): one commit into a
 * shallow clone, and without `--depth` into a full one, which `--depth` would
 * turn shallow.
 *
 * Throws {@link BaseRefUnavailableError} when the fetch fails and there is no
 * ref to read. A ref that already exists but could not be refreshed is used as
 * it is: it was fetched by the checkout, not written by the pull request.
 */
export function ensureBaseRef(
  cwd: string,
  baseRef: string,
  env: NodeJS.ProcessEnv = liveEnv(),
): void {
  const key = `${cwd}::${baseRef}`;
  if (ensured.has(key)) return;
  if (!isSafeBranch(baseRef)) {
    throw new BaseRefUnavailableError(baseRef, "not a valid branch name");
  }
  const ref = `refs/remotes/origin/${baseRef}`;
  const event = readPullRequestEvent(env)?.pr;
  const eventBase = event?.baseRef === baseRef ? event.baseSha.toLowerCase() : undefined;
  const have = revOf(cwd, ref);
  if (have && (!eventBase || have.toLowerCase() === eventBase)) {
    ensured.add(key);
    return;
  }
  const depth = isShallow(cwd) ? ["--depth=1"] : [];
  // a checkout with `persist-credentials: false` leaves no credential behind, so
  // the job's own token authorises this one fetch through the process env, as
  // module fetching does: nothing is written to the git config.
  const token = (env.GITHUB_TOKEN || env.GH_TOKEN || "").trim();
  const auth = token
    ? buildModuleFetchGitEnv(token, moduleFetchHosts())
    : azureFetchAuth(env.SYSTEM_ACCESSTOKEN?.trim(), env.SYSTEM_COLLECTIONURI);
  const fetched = run(
    "git",
    ["fetch", "--no-tags", "--quiet", ...depth, "origin", `+refs/heads/${baseRef}:${ref}`],
    cwd,
    auth,
  );
  // a failed fetch is only fatal when nothing resolves: the local branch of the
  // same name (`checkout_pr` creates it from origin/<base>) is the last candidate
  // the readers accept, so it counts as available.
  if (fetched.status !== 0 && !revOf(cwd, ref) && !revOf(cwd, `refs/heads/${baseRef}`)) {
    const why =
      (fetched.stderr || fetched.stdout).trim().split("\n")[0] || `exit ${fetched.status}`;
    throw new BaseRefUnavailableError(baseRef, why);
  }
  ensured.add(key);
}

/** `git show <ref>:<path>`, or null when the ref/path pair doesn't resolve. */
export function showAtRef(cwd: string, ref: string, path: string): string | null {
  const r = run("git", ["show", `${ref}:${path}`], cwd);
  return r.status === 0 ? r.stdout : null;
}

/** Candidate git refs for the PR's base, most-specific first. */
function baseRefCandidates(baseRef: string): string[] {
  return [`origin/${baseRef}`, `refs/remotes/origin/${baseRef}`, baseRef];
}

/**
 * The first candidate for the PR's base that resolves to a commit. The base is
 * fetched first when it is not there ({@link ensureBaseRef}), which throws when
 * it can be neither found nor fetched, so null only means no candidate resolved.
 */
export function resolveBaseCommitRef(cwd: string, baseRef: string): string | null {
  ensureBaseRef(cwd, baseRef);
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
