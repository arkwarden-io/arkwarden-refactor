import { errorMessage } from "@arkwarden/core/errors";
import type { Octokit } from "@octokit/rest";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";

/**
 * How much history `checkout_pr` fetches into a shallow clone.
 *
 * `actions/checkout` leaves one commit. The PR's base branch and head are then fetched, and
 * the merge base of each PR version has to be reachable from both: `git log origin/<base>..HEAD`
 * and the incremental diff's `git merge-base` both read it. An unscoped fetch into a shallow
 * clone sends the whole history of the branch, which on a large monorepo is minutes, so each
 * ref is fetched to the depth its own compare says it needs, and nothing deeper.
 *
 * The compare API gives, per PR version (the head, and the commit the last review saw):
 *   ahead_by    commits on the version that the base branch lacks
 *   behind_by   commits on the base branch that the version lacks
 *   merge_base  the merge base itself
 * A version's tip is `ahead_by + 1` commits from its merge base, so that depth takes the
 * version far enough; the base branch's tip is `behind_by + 1` from it. The base branch
 * serves every version, so it takes the largest `behind_by`.
 */

/** Spare commits on top of the counted depth, for a head that moved between the compare and the fetch. */
const DEPTH_MARGIN = 5;

/** What `--deepen` adds when the sized fetch did not reach a merge base and nothing better is known. */
export const FALLBACK_DEEPEN = 1000;

type VersionSizing = {
  sha: string;
  aheadBy: number;
  behindBy: number;
  /** `undefined` when the API did not name one */
  mergeBase: string | undefined;
};

export type FetchSizing = {
  head: VersionSizing | undefined;
  before: VersionSizing | undefined;
  /** `--depth` for the base branch; `undefined` when no compare answered */
  baseDepth: number | undefined;
  headDepth: number | undefined;
  beforeDepth: number | undefined;
};

async function compareVersion(params: {
  octokit: Octokit;
  owner: string;
  repo: string;
  baseRef: string;
  sha: string;
}): Promise<VersionSizing | undefined> {
  try {
    const { data } = await params.octokit.rest.repos.compareCommits({
      owner: params.owner,
      repo: params.repo,
      base: params.baseRef,
      head: params.sha,
    });
    return {
      sha: params.sha,
      aheadBy: data.ahead_by,
      behindBy: data.behind_by,
      mergeBase: data.merge_base_commit?.sha,
    };
  } catch (err) {
    // a compare that cannot be made (a commit of a fork, an API outage) sizes nothing; the
    // fetch of that version falls back to one commit and the merge-base check deepens it
    log.debug(
      `» compare ${params.baseRef}...${params.sha.slice(0, 7)} failed: ${errorMessage(err)}`,
    );
    return undefined;
  }
}

/** The depth each ref of a shallow clone is fetched to. Never throws. */
export async function sizeShallowFetches(params: {
  octokit: Octokit;
  owner: string;
  repo: string;
  baseRef: string;
  headSha: string;
  beforeSha: string | undefined;
}): Promise<FetchSizing> {
  const { beforeSha, ...rest } = params;
  const [head, before] = await Promise.all([
    compareVersion({ ...rest, sha: params.headSha }),
    beforeSha ? compareVersion({ ...rest, sha: beforeSha }) : undefined,
  ]);
  const depthFor = (count: number) => count + 1 + DEPTH_MARGIN;
  // the base branch must reach every version's merge base; without the head's answer it cannot be sized at all
  const baseDepth = head ? depthFor(Math.max(head.behindBy, before?.behindBy ?? 0)) : undefined;
  const sizing: FetchSizing = {
    head,
    before,
    baseDepth,
    headDepth: head && depthFor(head.aheadBy),
    beforeDepth: before && depthFor(before.aheadBy),
  };
  log.debug(
    head
      ? `» PR: ${head.aheadBy} ahead / ${head.behindBy} behind` +
          (before ? `, before_sha: ${before.aheadBy} ahead / ${before.behindBy} behind` : "") +
          `; fetching base to depth ${baseDepth}, head to ${sizing.headDepth}` +
          (sizing.beforeDepth ? `, before_sha to ${sizing.beforeDepth}` : "")
      : "» compare API gave no sizes; fetching one commit per ref",
  );
  return sizing;
}

/** `--depth=N` for a fetch into a shallow clone: the sized depth, else the one commit a tip needs. */
export function depthArgs(isShallow: boolean, depth: number | undefined): string[] {
  return isShallow ? [`--depth=${depth ?? 1}`] : [];
}

/**
 * Whether `sha` and the base branch meet at a merge base the clone can see. In a shallow
 * clone `git merge-base` can succeed on a COMMON ANCESTOR that is older than the true merge
 * base (the cut hides the newer one), so when the compare API named the merge base the two
 * must agree; a merge base git cannot find, or one that differs, is not reached.
 */
export function mergeBaseReached(
  baseRef: string,
  sha: string,
  expected: string | undefined,
): boolean {
  try {
    const found = gitExec(["merge-base", `origin/${baseRef}`, sha], { log: false }).trim();
    return found !== "" && (expected === undefined || found === expected);
  } catch {
    return false;
  }
}
