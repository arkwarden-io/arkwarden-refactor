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

/**
 * Authorises the one base fetch of a GitLab CI job with the job's own token, as GitLab documents
 * for git over HTTPS ("Use `gitlab-ci-token` as the user, and the value of the job token as the
 * password", CI/CD job token page). The header is scoped to the CI server's own host (from
 * `CI_SERVER_URL`, parsed, https only): git sends it to no other host, and nothing is written to
 * the git config.
 */
function gitlabFetchAuth(
  token: string | undefined,
  serverUrl: string | undefined,
): Record<string, string> | undefined {
  if (!token || !serverUrl) return undefined;
  let server: URL;
  try {
    server = new URL(serverUrl);
  } catch {
    return undefined;
  }
  if (server.protocol !== "https:" || server.username !== "" || server.password !== "") {
    return undefined;
  }
  const basic = Buffer.from(`gitlab-ci-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.https://${server.host}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

/** where the base branch is kept: the one ref the readers trust, fully qualified. */
const remoteRefOf = (baseRef: string): string => `refs/remotes/origin/${baseRef}`;

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The commit a FULLY QUALIFIED ref names, or undefined when it does not exist. `show-ref --verify`
 * takes the exact name and none of git's short-name search, so a tag or branch the pull request
 * made (`origin/main`, `refs/remotes/origin/main` as a tag name) cannot answer in its place.
 */
function commitOfRef(cwd: string, fullRef: string): string | undefined {
  const named = run("git", ["show-ref", "--verify", "--hash", "--", fullRef], cwd);
  const id = named.stdout.trim();
  if (named.status !== 0 || !OBJECT_ID.test(id)) return undefined;
  const peeled = run(
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${id}^{commit}`],
    cwd,
  );
  const commit = peeled.stdout.trim();
  return peeled.status === 0 && OBJECT_ID.test(commit) ? commit : undefined;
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
  if (
    !isSafeBranch(baseRef) ||
    run("git", ["check-ref-format", "--branch", baseRef], cwd).status !== 0
  ) {
    throw new BaseRefUnavailableError(baseRef, "not a valid branch name");
  }
  const ref = remoteRefOf(baseRef);
  const event = readPullRequestEvent(env)?.pr;
  const eventBase = event?.baseRef === baseRef ? event.baseSha.toLowerCase() : undefined;
  const have = commitOfRef(cwd, ref);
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
    : (azureFetchAuth(env.SYSTEM_ACCESSTOKEN?.trim(), env.SYSTEM_COLLECTIONURI) ??
      gitlabFetchAuth(env.CI_JOB_TOKEN?.trim(), env.CI_SERVER_URL?.trim()));
  const fetched = run(
    "git",
    ["fetch", "--no-tags", "--quiet", ...depth, "origin", `+refs/heads/${baseRef}:${ref}`],
    cwd,
    auth,
  );
  // a failed fetch is only fatal when the remote-tracking ref does not exist: one that does was
  // written by the checkout, not by the pull request. No local branch or tag stands in for it.
  if (fetched.status !== 0 && !commitOfRef(cwd, ref)) {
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

/**
 * The commit the PR's base resolves to, as an object id, or null when it does not resolve. The
 * base is fetched first when it is not there ({@link ensureBaseRef}), which throws when it can be
 * neither found nor fetched. Only `refs/remotes/origin/<base>` is consulted, and every read after
 * this one is of the returned id, so the base cannot change or be replaced between reads.
 */
export function resolveBaseCommitRef(cwd: string, baseRef: string): string | null {
  ensureBaseRef(cwd, baseRef);
  return commitOfRef(cwd, remoteRefOf(baseRef)) ?? null;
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
