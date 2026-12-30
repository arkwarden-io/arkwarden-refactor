import { createHash } from "node:crypto";
import { statSync, unlinkSync } from "node:fs";
import { countLines, createDiffCoverageState } from "@arkwarden/ci/diffCoverage";
import { $git, $gitFetchWithDeepen } from "@arkwarden/ci/gitAuth";
import { errorMessage } from "@arkwarden/core/errors";
import { retry } from "@arkwarden/core/retry";
import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import type { Octokit, RestEndpointMethodTypes } from "@octokit/rest";
import { type } from "arktype";
import { writerOf } from "#app/host/writer";
import type { GitHubToolContext, GitToolContext } from "#app/mcp/capabilityContext";
import { settleDependencyInstallation } from "#app/mcp/dependencySettle";
import { rejectIfLeadingDash } from "#app/mcp/git";
import { noteReadFrom, noteReadRoot } from "#app/mcp/outsiderText";
import { changeRange, isPartialClone, prefetchBlobs } from "#app/mcp/partialClone";
import { commentableLinesForFile } from "#app/mcp/reviewAnchor";
import { recordCheckedOutPull } from "#app/mcp/scope";
import {
  depthArgs,
  FALLBACK_DEEPEN,
  type FetchSizing,
  mergeBaseReached,
  sizeShallowFetches,
} from "#app/mcp/shallowFetch";
import { execute, tool } from "#app/mcp/shared";
import { fenceUntrusted, neutralizeMarkup } from "#app/mcp/untrustedContent";
import { markTreeUntrusted, recordCheckedOutPrBase } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { getTempDir } from "#app/utils/env";
import { computeIncrementalDiff } from "#app/utils/github/rangeDiff";
import { actionEnv } from "#app/utils/processEnv";
import { createChangeImpactArtifact } from "#app/utils/prompt/changeImpact";
import { executeLifecycleHook } from "#app/utils/run/lifecycle";
import { parseDiffLines } from "#app/utils/unifiedDiff";

/**
 * checkout_pr genuinely spans two capabilities: it reads the PR + its files over
 * the GitHub API AND fetches/checks-out the branch over git, then runs the
 * post-checkout lifecycle hook. Its context is the honest intersection of both
 * surfaces plus that one lifecycle script.
 */
type CheckoutToolContext = GitHubToolContext &
  GitToolContext & { postCheckoutScript: string | null };

type PullFile = RestEndpointMethodTypes["pulls"]["listFiles"]["response"]["data"][number];

export type FormatFilesResult = {
  content: string;
  toc: string;
};

export type FetchAndFormatPrDiffResult = FormatFilesResult & {
  files: PullFile[];
};

/**
 * formats PR files with explicit line numbers for each code line.
 * preserves all original diff info (file headers, hunk headers) and adds:
 * | OLD | NEW | TYPE | code
 * returns both the formatted content and a TOC with line ranges per file.
 */
export function formatFilesWithLineNumbers(files: PullFile[]): FormatFilesResult {
  const output: string[] = [];
  const tocEntries: Array<{
    filename: string;
    startLine: number;
    endLine: number;
  }> = [];

  // calculate TOC header size: "## Files (N)\n" + N entries + "\n---\n\n"
  const tocHeaderSize = 1 + files.length + 2;
  let currentLine = tocHeaderSize + 1;

  for (const file of files) {
    const fileStartLine = currentLine;

    // file header
    output.push(`diff --git a/${file.filename} b/${file.filename}`);
    output.push(`--- a/${file.filename}`);
    output.push(`+++ b/${file.filename}`);
    currentLine += 3;

    if (!file.patch) {
      output.push("(binary file or no changes)");
      output.push("");
      currentLine += 2;
      tocEntries.push({
        filename: file.filename,
        startLine: fileStartLine,
        endLine: currentLine - 1,
      });
      continue;
    }

    // format the patch with line numbers
    for (const line of parseDiffLines(file.patch)) {
      if (line.kind === "remove") {
        // removed line: show old line number, no new line number
        output.push(`| ${padNum(line.oldLine)} |      | - | ${line.text}`);
      } else if (line.kind === "add") {
        // added line: no old line number, show new line number
        output.push(`|      | ${padNum(line.newLine)} | + | ${line.text}`);
      } else if (line.kind === "context") {
        output.push(`| ${padNum(line.oldLine)} | ${padNum(line.newLine)} |   | ${line.text}`);
      } else {
        // hunk header, "\ No newline at end of file" or unknown: pass through unchanged
        output.push(line.raw);
      }
      currentLine++;
    }
    output.push(""); // blank line between files
    currentLine++;

    tocEntries.push({
      filename: file.filename,
      startLine: fileStartLine,
      endLine: currentLine - 1,
    });
  }

  // build TOC. each entry includes the precomputed sha256 anchor used in
  // github PR Files Changed URLs (#diff-<hex>), so the agent never needs to
  // shell out to sha256sum.
  const tocLines = [`## Files (${files.length})`];
  for (const entry of tocEntries) {
    const anchor = createHash("sha256").update(entry.filename).digest("hex");
    tocLines.push(
      `- ${entry.filename} → lines ${entry.startLine}-${entry.endLine} · diff-${anchor}`,
    );
  }
  tocLines.push("");
  tocLines.push("---");
  tocLines.push("");

  const toc = tocLines.join("\n");
  const content = toc + output.join("\n");

  return { content, toc };
}

function padNum(n: number): string {
  return n.toString().padStart(4, " ");
}

const CheckoutPr = type({
  pull_number: type.number.describe("the pull request number to checkout"),
});

export type CheckoutPrResult = {
  success: true;
  number: number;
  title: string;
  body: string | null;
  base: string;
  localBranch: string;
  remoteBranch: string;
  isFork: boolean;
  maintainerCanModify: boolean;
  url: string;
  headRepo: string;
  diffPath: string;
  incrementalDiffPath?: string | undefined;
  /** supplemental, explicitly-incomplete change-impact leads (references to the
   * PR's changed HCL declarations). Absent when no TF declarations changed or
   * generation was disabled/failed. Never a coverage source. */
  impactPath?: string | undefined;
  toc: string;
  commitCount: number;
  commitLog: string;
  /** true when commitLog was capped because the PR has more commits than we render */
  commitLogTruncated: boolean;
  /** true when commit metadata could not be computed (e.g. base ref unreachable after shallow fetch). commitCount/commitLog are zero/empty in that case, not "no commits". */
  commitLogUnavailable: boolean;
  /** non-fatal warning from the post-checkout lifecycle hook, if any */
  hookWarning?: string | undefined;
  instructions: string;
};

/**
 * fetches PR files from GitHub and formats them with line numbers and TOC.
 * this is the core diff formatting logic, extracted for testability.
 */
async function fetchAndFormatPrDiff(
  ctx: CheckoutToolContext,
  pullNumber: number,
): Promise<FetchAndFormatPrDiffResult> {
  const files = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listFiles, {
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: pullNumber,
    per_page: 100,
  });
  return { ...formatFilesWithLineNumbers(files), files };
}

import { gitExec } from "#app/utils/gitExec";
import { captureInitialHead, type GitContext } from "#app/utils/setup/setup";

export type PrData = {
  number: number;
  headSha: string;
  headRef: string;
  headRepoFullName: string;
  baseRef: string;
  baseRepoFullName: string;
  maintainerCanModify: boolean;
};

type EnsureBeforeShaParams = {
  sha: string;
  octokit: Octokit;
  owner: string;
  repo: string;
  gitToken: string;
  isShallow: boolean;
  /** how deep to fetch it into a shallow clone, from its compare; one commit when unknown */
  depth?: number | undefined;
  /** the PR's head lives in another repository */
  isFork: boolean;
};

type CreateTempBranchParams = {
  octokit: Octokit;
  owner: string;
  repo: string;
  ref: string;
  sha: string;
};

async function createTempBranch(params: CreateTempBranchParams) {
  const response = await params.octokit.rest.git.createRef({
    owner: params.owner,
    repo: params.repo,
    ref: `refs/heads/${params.ref}`,
    sha: params.sha,
  });
  return {
    data: response.data,
    async [Symbol.asyncDispose]() {
      try {
        await params.octokit.rest.git.deleteRef({
          owner: params.owner,
          repo: params.repo,
          ref: `heads/${params.ref}`,
        });
        log.debug(`» deleted temp branch ${params.ref}`);
      } catch (e) {
        log.debug(`» failed to delete temp branch ${params.ref}: ${errorMessage(e)}`);
      }
    },
  };
}

async function ensureBeforeShaReachable(params: EnsureBeforeShaParams): Promise<boolean> {
  try {
    gitExec(["cat-file", "-t", params.sha], { log: false });
    log.debug(`» before_sha ${params.sha.slice(0, 7)} is reachable`);
    return true;
  } catch {
    // not available locally — create a temporary branch to fetch it
  }

  // SECURITY: never for a fork. A branch in the base repository that points at a
  // commit from a fork puts the fork's code (and its workflow files) in front of the
  // base repository's push-triggered workflows, which run with the base repo's secrets.
  // Without the commit the incremental diff degrades to the full one.
  if (params.isFork) {
    log.debug(`» before_sha ${params.sha.slice(0, 7)} is not reachable and the PR is from a fork`);
    return false;
  }

  const tempBranch = `arkwarden/tmp/${params.sha.slice(0, 12)}`;
  try {
    log.debug(`» before_sha ${params.sha.slice(0, 7)} not reachable, creating temp branch...`);
    await using _ref = await createTempBranch({
      octokit: params.octokit,
      owner: params.owner,
      repo: params.repo,
      sha: params.sha,
      ref: tempBranch,
    });
    await $gitFetchWithDeepen(
      ["--no-tags", ...depthArgs(params.isShallow, params.depth), "origin", tempBranch],
      { token: params.gitToken },
      `before_sha temp branch ${tempBranch}`,
    );
    log.debug(`» fetched before_sha via temp branch ${tempBranch}`);
    return true;
  } catch (e) {
    log.debug(`» failed to fetch before_sha: ${errorMessage(e)}`);
    return false;
  }
}

type CheckoutPrBranchParams = GitContext & {
  beforeSha?: string | undefined;
};

// stale lock files left over from a crashed/cancelled prior git process block
// every subsequent fetch with `Unable to create '<path>': File exists`. only
// sweep locks older than this threshold so we never race a concurrent
// legitimate git op that's holding the lock.
const STALE_LOCK_AGE_MS = 30_000;

// PR head refs (refs/pull/N/head) sometimes lag the pull_request.opened
// webhook by a few seconds. retry the missing-ref case with backoff
// before giving up — see issue #591.
const PULL_REF_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const PULL_REF_MISSING_PATTERN = /couldn't find remote ref pull\/\d+\/head/i;

const GIT_LOCK_PATHS = [
  ".git/shallow.lock",
  ".git/index.lock",
  ".git/objects/maintenance.lock",
] as const;

function cleanupStaleGitLocks(): void {
  const now = Date.now();
  for (const relPath of GIT_LOCK_PATHS) {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(relPath).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtimeMs < STALE_LOCK_AGE_MS) continue;
    try {
      unlinkSync(relPath);
      log.warning(`» removed stale ${relPath} from prior run`);
    } catch (e) {
      log.debug(`» failed to remove stale ${relPath}: ${errorMessage(e)}`);
    }
  }
}

/**
 * Returns false when a PR's current state diverges from what we dispatched
 * on (closed/merged, or head SHA differs from pr.headSha). Used to short-
 * circuit the pull/N/head retry loop when the ref is missing because the
 * PR has moved on, not because of a webhook race.
 *
 * Network failures here are treated as "still valid" — we'd rather burn the
 * retry budget than wrongly abort on a transient API blip.
 *
 * Note: this answers "should we keep trying?", NOT "will the next fetch
 * succeed?". `pulls.get` (REST API) and `pull/N/head` (git ref) are served
 * by independent GitHub replicas with their own propagation lag, so
 * `pulls.get` reporting an open PR with a matching head SHA does not
 * guarantee the git ref is yet visible — and vice versa (see issue #591
 * for the original webhook-vs-ref replication-lag context).
 */
async function isPullRequestStillDispatchable(args: {
  octokit: Octokit;
  owner: string;
  repo: string;
  pr: PrData;
}): Promise<boolean> {
  try {
    const { data } = await args.octokit.rest.pulls.get({
      owner: args.owner,
      repo: args.repo,
      pull_number: args.pr.number,
    });
    if (data.state !== "open") return false;
    if (data.head.sha !== args.pr.headSha) return false;
    return true;
  } catch {
    // lenient — don't abort on API hiccups
    return true;
  }
}

/**
 * Throws the friendly clean-abort error when the PR has moved on since
 * dispatch. Wraps `isPullRequestStillDispatchable` so the abort message
 * lives in one place and is invoked from the inner `catch` around the
 * `pull/N/head` fetch on every missing-ref failure.
 */
async function abortIfPullRequestMoved(args: {
  octokit: Octokit;
  owner: string;
  repo: string;
  pr: PrData;
}): Promise<void> {
  const stillValid = await isPullRequestStillDispatchable(args);
  if (stillValid) return;
  throw new Error(
    `PR #${args.pr.number} is no longer in the state it was at dispatch (likely closed, merged, or force-pushed between webhook fire and run start). aborting checkout — re-trigger the run if this PR is still active.`,
  );
}

/**
 * Shared helper to checkout a PR branch and configure fork remotes.
 * Assumes origin remote is already configured with authentication.
 * Updates toolState.issueNumber, toolState.checkoutSha, and toolState.pushUrl (for fork PRs).
 */
export async function checkoutPrBranch(
  pr: PrData,
  params: CheckoutPrBranchParams,
): Promise<{ hookWarning?: string | undefined }> {
  const { octokit, owner, name, gitToken, toolState, beforeSha } = params;
  const writer = writerOf({ octokit, repo: { owner, name } });
  log.info(`» checking out PR #${pr.number}...`);

  // SECURITY: PR ref names come from GitHub and are attacker-controlled on
  // forks (the PR author picks headRef freely, and baseRef could be a
  // maliciously-named branch on the target repo). reject leading-dash names
  // before they reach any git command — without this, a ref like
  // "-upload-pack=evil" fed into `git fetch origin <ref>` would be parsed as
  // a flag, not a refspec.
  rejectIfLeadingDash(pr.baseRef, "PR base ref");
  rejectIfLeadingDash(pr.headRef, "PR head ref");

  // self-hosted runners and cancelled jobs frequently leave stale .git/*.lock
  // files behind. without this sweep, the first fetch below aborts with
  // `Unable to create '.git/shallow.lock': File exists` (originally surfaced
  // by agents shelling out to `rm -f` here, issue #564). doing it server-side
  // is the only safe place — the tool description now explicitly forbids the
  // agent from removing lock files, because manual removal during an in-flight
  // fetch kills the running fetch and creates an inescapable retry loop
  // (issue #860).
  cleanupStaleGitLocks();

  const isFork = pr.headRepoFullName !== pr.baseRepoFullName;
  // where the PR's head is fetched from: the host's head ref (`pull/<n>/head` on GitHub,
  // `refs/merge-requests/<n>/head` on GitLab), or, on a host that has none (Azure Repos keeps only
  // `refs/pull/<n>/merge`), the source branch itself. A fork's source branch is not in this
  // repository, and fetching the fork has no reviewed path here, so that case is refused.
  if (!writer.capabilities.pullRequestHeadRef && isFork) {
    throw new Error(
      `Checking out pull request #${pr.number} from a fork is not supported on ${writer.host}: the host has no head ref for it.`,
    );
  }
  const headSource = (into?: string): string => {
    if (writer.capabilities.pullRequestHeadRef)
      return writer.fetchPullRequestRefspec(pr.number, into);
    const branch = `refs/heads/${pr.headRef}`;
    return into === undefined ? branch : `+${branch}:${into}`;
  };
  // from here the working tree holds a fork's code. It is read, never executed:
  // terraform init/validate/plan load the tree's provider plugins (see treeTrust.ts).
  if (isFork) {
    markTreeUntrusted(`pull request #${pr.number} comes from a fork (${pr.headRepoFullName})`);
    // an install planned on the trusted tree may still be running: no new command of it starts
    // now (the trust is re-checked before each one), and the one running ends before fork code
    // is checked out
    await settleDependencyInstallation(toolState);
    // a link the fork committed is written as a plain file holding its target, so no file
    // tool can follow it out of the checkout
    gitExec(["config", "--local", "core.symlinks", "false"]);
  }

  // from here the working tree is this PR's: its config, waivers, baseline and policy
  // are read from its base, never from what it wrote (see gateBaseRef.ts)
  recordCheckedOutPrBase(pr.baseRef);

  // always use pr-{number} as local branch name for consistency
  // this avoids naming conflicts and makes push config simpler
  const localBranch = `pr-${pr.number}`;

  const isShallow =
    gitExec(["rev-parse", "--is-shallow-repository"], {
      log: false,
    }).trim() === "true";

  toolState.checkoutSha = gitExec(["rev-parse", "HEAD"], {
    log: false,
  }).trim();
  const alreadyOnBranch = toolState.checkoutSha === pr.headSha;

  // a shallow clone (the actions/checkout default is one commit) is given each ref to the depth
  // its own compare asks for; an unscoped fetch would send a branch's whole history. See
  // shallowFetch.ts.
  const sizing: FetchSizing | undefined = isShallow
    ? await sizeShallowFetches({
        octokit,
        owner,
        repo: name,
        baseRef: pr.baseRef,
        headSha: pr.headSha,
        beforeSha,
      })
    : undefined;

  // fetch base branch so origin/<base> exists for diff operations.
  // wrap with deepen-retry: on shallow clones, repos with deep PR ancestry can't reach the
  // baseRef tip in a single round trip, surfacing as `Could not read <sha>` / `remote did
  // not send all necessary objects` (issue #656).
  log.debug(`» fetching base branch (${pr.baseRef})...`);
  await $gitFetchWithDeepen(
    ["--no-tags", ...depthArgs(isShallow, sizing?.baseDepth), "origin", pr.baseRef],
    { token: gitToken },
    `base branch ${pr.baseRef}`,
  );

  // alreadyOnBranch only matches for repeated checkout_pr calls for the same PR in one session
  // (without the tip moving), or if an external setup already checked out the PR head.
  // normal PR-triggered runs won't match here — actions/checkout lands on a synthesized
  // merge commit whose SHA differs from pr.headSha.
  //
  // so the fetch+checkout block below will almost always execute, and the fetched HEAD
  // might differ from pr.headSha. toolState.checkoutSha is set after to capture the actual SHA.
  // a partial clone (--filter=blob:none) fetches a blob it lacks with a bare `git fetch` that
  // holds none of the credentials $git hands out, so the blobs a checkout will write are
  // fetched first, with them (see partialClone.ts)
  const partial = isPartialClone();

  if (!alreadyOnBranch) {
    if (partial) {
      await prefetchBlobs({
        ranges: [{ from: "HEAD", to: `origin/${pr.baseRef}`, bothSides: false }],
        gitToken,
      });
    }
    // checkout base branch first to avoid "refusing to fetch into current branch" error
    // -B creates or resets the branch to match origin/baseBranch
    gitExec(["checkout", "-B", pr.baseRef, `origin/${pr.baseRef}`], {
      log: false,
    });

    // fetch PR branch using pull/{n}/head refspec (works for both fork and same-repo PRs).
    // two transient classes wrap this fetch:
    //   - shallow-unreachable (`Could not read <sha>` etc.) — handled by the
    //     inner `$gitFetchWithDeepen` deepen-retry (one shot, see issue #656)
    //   - pull/N/head webhook race (`couldn't find remote ref pull/N/head`) —
    //     handled by the outer retry below (see issue #591)
    log.debug(`» fetching PR #${pr.number} (${localBranch})...`);
    await retry(
      async () => {
        try {
          await $gitFetchWithDeepen(
            [
              "--no-tags",
              ...depthArgs(isShallow, sizing?.headDepth),
              "origin",
              headSource(localBranch),
            ],
            { token: gitToken },
            `PR #${pr.number}`,
          );
        } catch (e) {
          // on the webhook race, check whether the PR still matches what we
          // dispatched on. if it's been closed/merged or the head SHA moved,
          // no amount of retrying will populate the expected ref — surface a
          // clean abort error instead of burning the full retry budget.
          const msg = errorMessage(e);
          if (PULL_REF_MISSING_PATTERN.test(msg)) {
            await abortIfPullRequestMoved({ octokit, owner, repo: name, pr });
          }
          throw e;
        }
      },
      {
        delaysMs: PULL_REF_RETRY_DELAYS_MS,
        label: `pull/${pr.number}/head fetch`,
        shouldRetry: (e) => PULL_REF_MISSING_PATTERN.test(errorMessage(e)),
      },
    );

    if (partial) {
      await prefetchBlobs({
        ranges: [{ from: "HEAD", to: localBranch, bothSides: false }],
        gitToken,
      });
    }

    // checkout the branch
    gitExec(["checkout", localBranch], { log: false });
    log.debug(`» checked out PR #${pr.number}`);
    // make sure toolState.checkoutSha is set to the actual checked-out SHA (which might be different from pr.headSha)
    toolState.checkoutSha = gitExec(["rev-parse", "HEAD"], {
      log: false,
    }).trim();
  } else {
    // HEAD is already the PR's head, but it may be detached or on a branch of another name, and
    // the push config and the tool's result name pr-<n>: make that branch here
    gitExec(["checkout", "-B", localBranch], { log: false });
  }

  const beforeShaReachable = beforeSha
    ? await ensureBeforeShaReachable({
        sha: beforeSha,
        octokit,
        owner,
        repo: name,
        gitToken,
        isShallow,
        depth: sizing?.beforeDepth,
        isFork,
      })
    : false;

  // every PR version's merge base with the base branch must be reachable, or `origin/<base>..HEAD`
  // and the incremental diff's `git merge-base` see a history cut short. The fetches above were
  // sized from the compare API, so this normally finds them reached. Two things can leave one
  // out, each with its own repair, and a deepen of everything is the last resort:
  //   - a fetch to a shallower depth than an earlier one moves the cut in the history the two
  //     share (the head's fetch after the base branch's, then the old head's after both), so a
  //     merge base the base branch's depth had reached is lost: fetching the base branch again
  //     to its own depth restores it, and nearly everything is already local to send;
  //   - a head that moved between the compare and the fetch, or a compare that failed.
  // computed after checkout so it checks the SHA actually checked out.
  if (isShallow) {
    // the compare named the merge base of the commits it was asked about; a head that moved
    // since is a different question
    const { head, before } = sizing ?? {};
    const headExpected = head && head.sha === toolState.checkoutSha ? head.mergeBase : undefined;
    const beforeExpected = before && before.sha === beforeSha ? before.mergeBase : undefined;
    const reached = () =>
      mergeBaseReached(pr.baseRef, toolState.checkoutSha ?? "", headExpected) &&
      (!beforeSha ||
        !beforeShaReachable ||
        mergeBaseReached(pr.baseRef, beforeSha, beforeExpected));
    if (!reached() && sizing?.baseDepth !== undefined) {
      log.debug(
        `» merge base not reached, fetching ${pr.baseRef} to depth ${sizing.baseDepth} again...`,
      );
      await $gitFetchWithDeepen(
        ["--no-tags", `--depth=${sizing.baseDepth}`, "origin", pr.baseRef],
        { token: gitToken },
        `base branch ${pr.baseRef}`,
      );
    }
    if (!reached()) {
      log.debug(
        `» merge base not reached by the sized fetches, deepening by ${FALLBACK_DEEPEN}...`,
      );
      // the refs are named: since git 2.54 a relative deepen only deepens the history of what
      // the fetch itself asks for, no longer every shallow commit the server can reach, so a
      // bare `origin` deepens `origin/<base>` and leaves the PR's own tip where it was
      await $git(
        "fetch",
        [`--deepen=${FALLBACK_DEEPEN}`, "--no-tags", "origin", pr.baseRef, headSource()],
        { token: gitToken },
      );
    }
  }

  // the range-diff of the incremental review reads both sides of each version's change
  if (partial) {
    await prefetchBlobs({
      ranges: [
        changeRange(pr.baseRef, toolState.checkoutSha),
        ...(beforeSha && beforeShaReachable ? [changeRange(pr.baseRef, beforeSha)] : []),
      ],
      gitToken,
    });
  }

  // configure push remote for this branch
  // NOTE: This always runs regardless of alreadyOnBranch, because setupGit doesn't configure
  // fork remotes. This ensures fork PRs can push even when checkout_pr is called after setupGit.
  if (isFork) {
    const remoteName = `pr-${pr.number}`;
    // SECURITY: fork URL without token - auth is injected via GIT_ASKPASS in $git()
    const forkUrl = writer.pushUrl(pr.headRepoFullName);

    // add fork as a named remote (suppress logging to avoid "error: remote already exists" spam)
    try {
      gitExec(["remote", "add", remoteName, forkUrl], { log: false });
      log.debug(`» added remote '${remoteName}' for fork ${pr.headRepoFullName}`);
    } catch {
      // remote already exists, update its URL
      gitExec(["remote", "set-url", remoteName, forkUrl], { log: false });
      log.debug(`» updated remote '${remoteName}' for fork ${pr.headRepoFullName}`);
    }

    // url.*.pushInsteadOf matches by URL prefix rather than remote name, so a
    // runner-wide rewrite reaches a remote we just created. pin this one the
    // same way configureRepoGit pins origin.
    gitExec(["config", "--local", "--replace-all", `remote.${remoteName}.pushurl`, forkUrl], {
      log: false,
    });

    // set branch push config so `git push` knows where to push
    gitExec(["config", `branch.${localBranch}.pushRemote`, remoteName], {
      log: false,
    });
    // set merge ref so git knows the remote branch name (may differ from local)
    gitExec(["config", `branch.${localBranch}.merge`, `refs/heads/${pr.headRef}`], { log: false });
    log.debug(`» configured branch '${localBranch}' to push to '${remoteName}/${pr.headRef}'`);

    // warn if maintainer can't modify (push will likely fail)
    if (!pr.maintainerCanModify) {
      log.warning(
        `» fork PR has maintainer_can_modify=false - push operations will fail. ` +
          `ask the PR author to enable "Allow edits from maintainers" or the fork may be owned by an organization.`,
      );
    }
  } else {
    // for same-repo PRs, push to origin
    gitExec(["config", `branch.${localBranch}.pushRemote`, "origin"], {
      log: false,
    });
    gitExec(["config", `branch.${localBranch}.merge`, `refs/heads/${pr.headRef}`], { log: false });
  }

  // update toolState
  toolState.issueNumber = pr.number;
  if (isFork) {
    toolState.pushUrl = writer.pushUrl(pr.headRepoFullName);
  }

  // store push destination so push_branch can use it directly
  // git config is the primary mechanism, but toolState serves as a reliable fallback
  // in case git config reads fail in certain environments
  toolState.pushDest = {
    remoteName: isFork ? `pr-${pr.number}` : "origin",
    remoteBranch: pr.headRef,
    localBranch,
  };

  // execute post-checkout lifecycle hook. soft-fail: surface the warning
  // to the agent via the tool response instead of throwing, so a flaky or
  // slightly-broken hook doesn't block checkout entirely.
  const postCheckoutHook = await executeLifecycleHook({
    event: "post-checkout",
    script: params.postCheckoutScript,
    shell: params.shell,
    normalizeWorkingTreeAfter: true,
  });
  return { hookWarning: postCheckoutHook.warning };
}

/**
 * dedupes concurrent `checkout_pr` calls for the same PR. agents (notably
 * Sonnet/Claude) occasionally emit duplicate parallel tool_use blocks for the
 * same args in one turn; without this, both invocations race
 * `checkoutPrBranch` against the same `.git/shallow.lock` and one fails with
 * `File exists` (issue #642). cleared in `finally` so subsequent same-PR
 * calls re-do the work normally.
 */
const inFlightCheckouts = new Map<number, Promise<CheckoutPrResult>>();

type InitialHead = NonNullable<CheckoutToolContext["toolState"]["initialHead"]>;

function headsEqual(a: InitialHead, b: InitialHead): boolean {
  if (a.kind === "branch" && b.kind === "branch") return a.name === b.name;
  if (a.kind === "detached" && b.kind === "detached") return a.sha === b.sha;
  return false;
}

function describeHead(h: InitialHead): string {
  if (h.kind === "branch") return `branch \`${h.name}\``;
  return `detached HEAD \`${h.sha}\``;
}

export function CheckoutPrTool(ctx: CheckoutToolContext) {
  const runCheckout = async (pull_number: number): Promise<CheckoutPrResult> => {
    const prResponse = await ctx.octokit.rest.pulls.get({
      owner: ctx.repo.owner,
      repo: ctx.repo.name,
      pull_number,
    });

    const headRepo = prResponse.data.head.repo;
    if (!headRepo) {
      throw new Error(`PR #${pull_number} source repository was deleted`);
    }

    // the title, body and commit subjects returned below are the PR author's text:
    // mark the run exactly as get_pull_request does, so a review run that starts here
    // cannot write outward after reading an outsider's PR
    await noteReadRoot(
      ctx,
      {
        login: prResponse.data.user?.login,
        association: prResponse.data.author_association,
        type: prResponse.data.user?.type,
      },
      `pull request #${pull_number}`,
      { number: pull_number, body: prResponse.data.body },
    );

    // another repository's head is its owner's text, whoever opened the pull request
    if (headRepo.full_name !== prResponse.data.base.repo.full_name) {
      await noteReadFrom(ctx, {}, `the fork head of pull request #${pull_number}`);
    }

    const pr: PrData = {
      number: pull_number,
      headSha: prResponse.data.head.sha,
      headRef: prResponse.data.head.ref,
      headRepoFullName: headRepo.full_name,
      baseRef: prResponse.data.base.ref,
      baseRepoFullName: prResponse.data.base.repo.full_name,
      maintainerCanModify: prResponse.data.maintainer_can_modify,
    };

    const checkoutResult = await checkoutPrBranch(pr, {
      octokit: ctx.octokit,
      owner: ctx.repo.owner,
      name: ctx.repo.name,
      gitToken: ctx.gitToken,
      toolState: ctx.toolState,
      shell: ctx.payload.shell,
      postCheckoutScript: ctx.postCheckoutScript,
      beforeSha: ctx.toolState.beforeSha,
    });

    const tempDir = getTempDir("checkout_pr");

    const headShort = ctx.toolState.checkoutSha!.slice(0, 7);

    // compute incremental diff if we have a beforeSha to compare against
    let incrementalDiffPath: string | undefined;
    if (ctx.toolState.beforeSha && ctx.toolState.checkoutSha) {
      const beforeShort = ctx.toolState.beforeSha.slice(0, 7);
      const incremental = await computeIncrementalDiff({
        baseBranch: pr.baseRef,
        beforeSha: ctx.toolState.beforeSha,
        headSha: ctx.toolState.checkoutSha,
      });
      if (incremental) {
        incrementalDiffPath = writeToolOutputFile(
          tempDir,
          `pr-${pull_number}-${beforeShort}-${headShort}-incremental.diff`,
          incremental,
        );
        log.info(
          `» incremental diff computed (${incremental.length} bytes) → ${incrementalDiffPath}`,
        );
      }
    }

    // fetch PR files and format with line numbers
    const formatResult = await fetchAndFormatPrDiff(ctx, pull_number);
    const diffPreview = formatResult.content.split("\n").slice(0, 100).join("\n");
    log.debug(`formatted diff preview (first 100 lines):\n${diffPreview}`);
    const diffPath = writeToolOutputFile(
      tempDir,
      `pr-${pull_number}-${headShort}.diff`,
      formatResult.content,
    );
    log.debug(`wrote diff to ${diffPath} (${formatResult.content.length} bytes)`);
    ctx.toolState.diffCoverage = createDiffCoverageState({
      diffPath,
      totalLines: countLines({ content: formatResult.content }),
      toc: formatResult.toc,
      content: formatResult.content,
      previous: ctx.toolState.diffCoverage,
    });
    log.debug(
      `» diff coverage initialized: diffPath=${diffPath}, totalLines=${ctx.toolState.diffCoverage.totalLines}, tocEntries=${ctx.toolState.diffCoverage.tocEntries.length}`,
    );

    // supplemental change-impact leads: where the PR's changed HCL declarations
    // are referenced elsewhere in the checked-out head. best-effort — any
    // failure degrades to "no artifact" and must never fail the checkout.
    // Opt out with ARKWARDEN_DISABLE_CHANGE_IMPACT=1.
    let impactPath: string | undefined;
    if (actionEnv.ARKWARDEN_DISABLE_CHANGE_IMPACT === "1") {
      log.debug("» change impact disabled by ARKWARDEN_DISABLE_CHANGE_IMPACT");
    } else {
      try {
        const impact = createChangeImpactArtifact({
          files: formatResult.files,
          tmpdir: tempDir,
          pullNumber: pull_number,
          baseSha: prResponse.data.base.sha,
          headSha: ctx.toolState.checkoutSha ?? headShort,
        });
        if (impact) {
          impactPath = impact.path;
          log.info(
            `» change impact: ${impact.atomCount} declaration(s), ${impact.referenceCount} reference(s), ${impact.bytes} bytes → ${impact.path}`,
          );
        }
      } catch (err) {
        log.warning(`» change impact skipped: ${errorMessage(err)}`);
      }
    }

    // cache commentable-lines snapshot so review-time validation matches what
    // GitHub will anchor to (commit_id=checkoutSha), even if the PR is updated
    // between checkout and review.
    const cached = new Map<string, ReturnType<typeof commentableLinesForFile>>();
    for (const file of formatResult.files) {
      cached.set(file.filename, commentableLinesForFile(file.patch));
    }
    ctx.toolState.commentableLinesByFile = cached;
    ctx.toolState.commentableLinesPullNumber = pull_number;
    recordCheckedOutPull(ctx, pull_number);
    ctx.toolState.commentableLinesCheckoutSha = ctx.toolState.checkoutSha;

    const incrementalInstructions = incrementalDiffPath
      ? ` IMPORTANT: incrementalDiffPath contains ONLY the changes since the last reviewed version ` +
        `(computed via range-diff). you MUST read incrementalDiffPath FIRST to understand what changed, ` +
        `then use diffPath for full PR context. do NOT skip the incremental diff.`
      : "";

    const impactInstructions = impactPath
      ? ` impactPath is a supplemental, explicitly-incomplete list of pre-existing references to the ` +
        `HCL declarations this PR changed (var/resource/data/module/output blast radius). read the ` +
        `authoritative diffPath TOC and raw lines FIRST; only then use impactPath as reference leads. ` +
        `it never establishes review coverage, and an empty/absent artifact is not evidence of no wider impact.`
      : "";

    // commit metadata relative to the PR base (e.g. main). use origin/<base>
    // because the local base ref may not exist after a shallow fetch. cap
    // the log so a PR with thousands of commits doesn't blow up the tool
    // response. if the base ref can't be resolved (e.g. shallow fetch that
    // didn't pull down origin/<base>), degrade gracefully rather than
    // failing the whole checkout_pr call over metadata.
    const COMMIT_LOG_MAX = 200;
    const baseRange = `origin/${pr.baseRef}..HEAD`;
    let commitCount = 0;
    let commitLog = "";
    let commitLogUnavailable = false;
    try {
      commitCount = parseInt(
        gitExec(["rev-list", "--count", baseRange], { log: false }).trim() || "0",
        10,
      );
      commitLog = gitExec(["log", "--oneline", `--max-count=${COMMIT_LOG_MAX}`, baseRange], {
        log: false,
      });
    } catch (err) {
      commitLogUnavailable = true;
      log.debug(`» unable to compute commit metadata for ${baseRange}: ${errorMessage(err)}`);
    }
    const commitLogTruncated = commitCount > COMMIT_LOG_MAX;

    const hookWarningInstructions = checkoutResult.hookWarning
      ? ` HOOK WARNING: the post-checkout lifecycle hook reported a non-fatal failure (see hookWarning). ` +
        `decide whether to retry based on the guidance in that field before proceeding.`
      : "";

    const commitLogInstructions = commitLogUnavailable
      ? ` NOTE: commit metadata is partial (base ref unreachable, likely a shallow fetch). ` +
        `commitCount/commitLog may be 0/empty or incomplete; treat them as "unknown" rather than "no commits", ` +
        `and use \`git log\` directly if you need the full history.`
      : commitLogTruncated
        ? ` NOTE: commitLog was capped at ${COMMIT_LOG_MAX} entries out of ${commitCount} commits; ` +
          `use \`git log\` directly if you need the full history.`
        : "";

    return {
      success: true,
      number: prResponse.data.number,
      // LLM01. Title and body are author-written free text — on a fork PR the
      // most natural injection surface of all, and strictly more attacker-
      // shaped than the commit subjects fenced below. Neutralised/fenced the
      // same way: the short title loses structure, the long body keeps its
      // line structure inside a fence.
      title: neutralizeMarkup(prResponse.data.title),
      body: prResponse.data.body ? fenceUntrusted("PR body", prResponse.data.body) : null,
      base: pr.baseRef,
      localBranch: `pr-${pull_number}`,
      remoteBranch: `refs/heads/${pr.headRef}`,
      isFork: pr.headRepoFullName !== pr.baseRepoFullName,
      maintainerCanModify: pr.maintainerCanModify,
      url: prResponse.data.html_url,
      headRepo: pr.headRepoFullName,
      diffPath,
      incrementalDiffPath,
      impactPath,
      toc: formatResult.toc,
      commitCount,
      // LLM01. Commit subjects are author-written free text — on a fork PR,
      // up to 200 lines of it, and a commit message is a natural place to
      // address the reviewer. Fenced rather than neutralised because the log is
      // read as a whole and its line structure carries the meaning.
      commitLog: commitLog ? fenceUntrusted("PR commit subjects", commitLog) : commitLog,
      commitLogTruncated,
      commitLogUnavailable,
      hookWarning: checkoutResult.hookWarning,
      instructions:
        `the diff file at diffPath contains a table of contents (TOC) at the top listing every changed file with its line range. ` +
        `use the TOC line ranges as your checklist and read specific files from the diff instead of reading the entire file. ` +
        `for example, if the TOC says "src/foo.ts → lines 5-42", read lines 5-42 from diffPath to see that file's changes. ` +
        `review files selectively based on relevance rather than reading everything sequentially. ` +
        `to inspect the PR's changed files, use diffPath — do NOT run \`git diff\` to re-derive what's already in diffPath. the formatted diff with line numbers is authoritative. ` +
        `if you ever do need a branch-vs-base diff via the git tool, use \`git diff --merge-base <base>\` (single call, includes uncommitted edits) or three-dot \`git diff <base>...HEAD\` (committed-only). bare \`<base>\` and two-dot \`<base>..HEAD\` are symmetric and pull in the inverse of every commit landed on \`<base>\` since the branch forked — the git tool will reject those forms when the divergence is detected. \`$(...)\` subshells are NOT expanded by the git tool. ` +
        `\`git log\` and \`git diff --stat\` are fine for commit-range overview, and \`git diff\` / \`git diff --cached\` are fine for inspecting *your own* uncommitted changes — but PR review content MUST come from diffPath. ` +
        `before your review is submitted, a one-time coverage pre-flight may error listing unread TOC regions. ` +
        `retry the same create_pull_request_review call to proceed — optionally after reading the listed ranges. the pre-flight will not block again this session. ` +
        `the local branch is 'localBranch' (pr-{number}), not the remote branch name. ` +
        `when pushing, omit branchName to use the current branch. do not use remoteBranch as a local branch name.` +
        incrementalInstructions +
        impactInstructions +
        hookWarningInstructions +
        commitLogInstructions,
    } satisfies CheckoutPrResult;
  };

  return tool({
    mutates: true,
    // exempt: its only GitHub write is a temporary arkwarden/tmp/<sha> ref the engine names and deletes again to fetch an unreachable commit of this repository; no text the run read reaches it.
    reach: "github-exempt",
    name: "checkout_pr",
    timeoutMs: 600_000,
    description:
      "Checkout a pull request branch locally. This fetches the PR branch and sets up push configuration for fork PRs. " +
      "Returns diffPath pointing to the formatted diff file. " +
      "Example: `checkout_pr({ pull_number: 1234 })`. " +
      "Large repos can take several minutes — wait for the call to finish; do not treat a slow response as failure. " +
      "If you see `MCP error -32001: Request timed out`, that is a client-side abort while the server's `git fetch` is still running in the background; retry the SAME call (it will share the in-flight result) and DO NOT touch `.git/*.lock` files — removing them kills the still-running fetch and creates an inescapable retry loop. " +
      "Stale lock files from prior crashed runs are swept automatically by the tool itself before each fetch; you do not need to remove them by hand.",
    parameters: CheckoutPr,
    execute: execute(async ({ pull_number }) => {
      const inFlight = inFlightCheckouts.get(pull_number);
      if (inFlight) {
        log.info(`» checkout_pr({pull_number:${pull_number}}) already in flight — sharing result`);
        return inFlight;
      }

      // unconditional refusal: any dirty working tree blocks checkout_pr, even
      // when HEAD is already on pr-N. no stashing, no live-HEAD escape hatch.
      // shared-cwd subagents made "carry edits along" semantics dangerous
      // (zed-industries/cloud, 2026-05-18) — forcing commit/discard before
      // any PR-context op eliminates the entire carry-forward failure class.
      const dirty = gitExec(["status", "--porcelain"], { log: false }).trim();
      if (dirty) {
        throw new Error(
          `cannot checkout PR #${pull_number} while the working tree has uncommitted changes. ` +
            `commit (then push if needed), or discard with \`git restore --staged --worktree .\` / \`git clean -fd\` before retrying. ` +
            `this refusal is unconditional — even re-checking-out the PR you're already on is refused, ` +
            `because shared-working-tree subagents make carry-forward edits unsafe. dirty paths:\n${dirty}`,
        );
      }

      // initial-branch invariant: the only sanctioned HEAD positions for a
      // checkout_pr call are (a) the run-entry HEAD captured by setupGit, or
      // (b) `pr-${pull_number}` for idempotent same-PR re-checkout (e.g.
      // re-fetch after the PR head moved). anything else means a subagent
      // silently parked HEAD on another PR, which is the zed-industries/cloud
      // (2026-05-18) cross-PR clobber shape. uses the same live probe (not
      // toolState.issueNumber, poisonable per the PR #796 review) and
      // discriminates branch vs detached so detached-entry runs don't get a
      // trivial "any future detached state matches" carve-out.
      const initialHead = ctx.toolState.initialHead;
      if (initialHead) {
        const currentHead = captureInitialHead(process.cwd());
        const targetBranch = `pr-${pull_number}`;
        const onTarget = currentHead.kind === "branch" && currentHead.name === targetBranch;
        const onInitial = headsEqual(currentHead, initialHead);
        if (!onTarget && !onInitial) {
          const recoverCmd =
            initialHead.kind === "branch"
              ? `git checkout ${initialHead.name}`
              : `git checkout ${initialHead.sha}`;
          throw new Error(
            `cannot checkout PR #${pull_number} from ${describeHead(currentHead)}. ` +
              `the only sanctioned HEAD positions for checkout_pr are the run-entry HEAD ` +
              `(${describeHead(initialHead)}) or the target PR's branch (\`${targetBranch}\`, idempotent re-checkout). ` +
              `recover with \`${recoverCmd}\` first — if that would carry uncommitted ` +
              `work along, commit or discard it (\`git restore --staged --worktree .\` / \`git clean -fd\`) before switching. ` +
              `routing around this via the \`git\` tool's \`checkout\`/\`switch\` subcommands is not sanctioned: ` +
              `this guard exists to prevent the shared-working-tree cross-PR clobber pattern from the ` +
              `zed-industries/cloud (2026-05-18) incident.`,
          );
        }
      }

      const promise = runCheckout(pull_number);
      inFlightCheckouts.set(pull_number, promise);
      try {
        return await promise;
      } finally {
        inFlightCheckouts.delete(pull_number);
      }
    }),
  });
}
