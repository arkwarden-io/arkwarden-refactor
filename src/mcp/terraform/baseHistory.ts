import { run, runAsync } from "#app/mcp/terraform/subprocess";

/**
 * The history a review needs, fetched on demand.
 *
 * A review compares the PR's base with its head, so it needs the base commit and
 * the fork point between the two. A workflow does not have to check out the whole
 * history for that: on GitHub's `refs/pull/N/merge` checkout the base is the first
 * parent of HEAD, and `fetch-depth: 2` already holds it. A shallower clone is made
 * whole enough here, one step at a time, instead of every run paying for a full
 * `fetch-depth: 0` clone in case it is needed.
 */

/** how many more commits each deepening round asks for — the fork point is rarely far */
const DEEPEN_STEPS = [50, 500, 5000];

const git = (cwd: string, args: string[]) => run("git", args, cwd);

/** a fetch talks to the remote, so it does not block the host while it waits. */
const gitAsync = (cwd: string, args: string[]) => runAsync("git", args, cwd);

/** true when the clone has the commit, not just a ref that names it. */
export function hasCommit(cwd: string, sha: string): boolean {
  return git(cwd, ["cat-file", "-e", `${sha}^{commit}`]).status === 0;
}

export function isShallow(cwd: string): boolean {
  return git(cwd, ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true";
}

/**
 * Fetch one commit from origin. Into a shallow clone it comes as a single commit;
 * into a full one it comes with its history, because `--depth` would turn a
 * complete clone shallow. False when origin cannot be reached or will not serve it.
 */
export async function fetchCommit(cwd: string, sha: string): Promise<boolean> {
  const depth = isShallow(cwd) ? ["--depth=1"] : [];
  return (
    (await gitAsync(cwd, ["fetch", "--no-tags", "--quiet", ...depth, "origin", sha])).status === 0
  );
}

/**
 * Ask origin for `n` more commits below the current shallow boundary, for the
 * tips named. HEAD can be a merge commit origin only knows through a ref, so a
 * refusal of the whole set is retried with the first tip alone.
 */
async function deepen(cwd: string, n: number, tips: string[]): Promise<boolean> {
  const args = ["fetch", "--no-tags", "--quiet", `--deepen=${n}`, "origin"];
  if ((await gitAsync(cwd, [...args, ...tips])).status === 0) return true;
  return tips.length > 1 && (await gitAsync(cwd, [...args, ...tips.slice(0, 1)])).status === 0;
}

/**
 * The fork point of `baseSha` and HEAD. In a shallow clone the two histories may
 * not meet yet, so the clone is deepened (both tips together) until they do, a few
 * rounds at most. Undefined when they never meet, and the caller falls back to the
 * base commit itself.
 */
export async function mergeBaseOf(cwd: string, baseSha: string): Promise<string | undefined> {
  const find = () => {
    const r = git(cwd, ["merge-base", baseSha, "HEAD"]);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
  };
  const found = find();
  if (found || !isShallow(cwd)) return found;
  const head = git(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  for (const n of DEEPEN_STEPS) {
    if (!(await deepen(cwd, n, [baseSha, head]))) return undefined;
    const merged = find();
    if (merged) return merged;
    if (!isShallow(cwd)) return undefined;
  }
  return undefined;
}

/**
 * Whether every commit in `mergeBase..HEAD` is present with its parents, deepening
 * a shallow clone until it is. A commit the clone cut off reads as parentless, so
 * a scan of the range would see its whole tree as added by the PR. False when the
 * range cannot be completed, and the caller must not scan it.
 */
export async function completeRange(cwd: string, mergeBase: string): Promise<boolean> {
  const truncated = (): boolean => {
    const r = git(cwd, ["rev-list", "--parents", `${mergeBase}..HEAD`]);
    if (r.status !== 0) return true;
    return r.stdout.split("\n").some((line) => line.trim() !== "" && !line.trim().includes(" "));
  };
  if (!isShallow(cwd) || !truncated()) return true;
  const head = git(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  for (const n of DEEPEN_STEPS) {
    if (!(await deepen(cwd, n, [head]))) return false;
    if (!truncated()) return true;
    if (!isShallow(cwd)) return false;
  }
  return false;
}
