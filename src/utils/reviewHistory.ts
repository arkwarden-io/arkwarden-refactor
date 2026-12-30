// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The commits a pull-request scan reads, fetched with the run's token before the scan starts.
 *
 * `@arkwarden/scan` deepens a shallow clone with a plain `git fetch`, which has no credential: on a
 * private repository checked out with `persist-credentials: false` it fails, and the secret scan
 * cannot run. The Action holds a token, so it fetches here, over GIT_ASKPASS: the token is never
 * written to `.git/config`, put on a command line or left in an environment a scanner can read.
 * The scan then finds the commits present and fetches nothing.
 */
import { $git, setGitAuthServer } from "@arkwarden/ci/gitAuth";
import { startGitAuthServer } from "@arkwarden/ci/gitAuthServer";
import { errorMessage } from "@arkwarden/core/errors";
import { PRODUCT_SLUG } from "#app/brand";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";

/** how many more commits each round asks for, as the scanner's own deepening does */
const DEEPEN_STEPS = [50, 500, 5000];

const ADVICE =
  "The pull request's commits are not all in this checkout and could not be fetched. Set " +
  "`fetch-depth: 0` on actions/checkout, or check that the job's token has `contents: read`.";

export type ReviewHistoryRequest = {
  cwd: string;
  baseSha: string;
  headSha: string;
  /** the secret scan reads every commit from the fork point to HEAD, not only the two ends */
  range: boolean;
  /** read only when something has to be fetched */
  token: () => string;
};

/** git's output, or undefined when the command fails */
function read(cwd: string, args: string[]): string | undefined {
  try {
    return gitExec(args, { cwd, log: false }).trim();
  } catch {
    return undefined;
  }
}

/** whether the fork point is known and, for `range`, no commit after it is cut off */
function isComplete({ cwd, baseSha, range }: ReviewHistoryRequest): boolean {
  const mergeBase = read(cwd, ["merge-base", baseSha, "HEAD"]);
  if (!mergeBase) return false;
  if (!range) return true;
  // a commit at the shallow boundary reads as parentless
  const commits = read(cwd, ["rev-list", "--parents", `${mergeBase}..HEAD`]);
  return commits !== undefined && !commits.split("\n").some((line) => /^[0-9a-f]+$/.test(line));
}

/**
 * Make the history between a pull request's base and HEAD present, as far as the scan needs it.
 * Needs a git auth server (`setGitAuthServer`). A complete clone is left alone. Returns what to
 * tell the reader when the history could not be fetched; it never throws.
 */
export async function fetchReviewHistory(
  request: ReviewHistoryRequest,
): Promise<string | undefined> {
  const { cwd, baseSha, headSha } = request;
  const shallow = () => read(cwd, ["rev-parse", "--is-shallow-repository"]) === "true";
  const hasBase = () => read(cwd, ["cat-file", "-e", `${baseSha}^{commit}`]) !== undefined;
  const fetch = async (args: string[]) => {
    await $git("fetch", ["--no-tags", "--quiet", ...args], { cwd, token: request.token() });
  };
  try {
    // `--depth` would turn a complete clone shallow
    if (!hasBase()) await fetch([...(shallow() ? ["--depth=1"] : []), "origin", baseSha]);
    for (const n of DEEPEN_STEPS) {
      if (!shallow() || isComplete(request)) break;
      const head = read(cwd, ["rev-parse", "HEAD"]) ?? headSha;
      try {
        await fetch([`--deepen=${n}`, "origin", baseSha, head]);
      } catch {
        // a merge commit GitHub has since replaced may be refused: the PR's own head is not
        await fetch([`--deepen=${n}`, "origin", baseSha, headSha]);
      }
    }
    if (hasBase() && (!shallow() || isComplete(request))) return undefined;
    log.warning(`» ${ADVICE}`);
  } catch (error) {
    log.warning(`» ${ADVICE} (${errorMessage(error)})`);
  }
  return ADVICE;
}

/**
 * {@link fetchReviewHistory} for a run with no agent, which has no git auth server: one is started
 * in `tmpdir` for the fetch and closed, its scripts removed, before the scan.
 */
export async function fetchReviewHistoryWithoutAgent(
  request: ReviewHistoryRequest & { tmpdir: string },
): Promise<string | undefined> {
  try {
    await using server = await startGitAuthServer(request.tmpdir, { userAgent: PRODUCT_SLUG });
    setGitAuthServer(server);
    return await fetchReviewHistory(request);
  } catch (error) {
    log.warning(`» ${ADVICE} (${errorMessage(error)})`);
    return ADVICE;
  }
}
