import { errorMessage } from "@arkwarden/core/errors";
import type { GitHubWriteToolContext, GitToolContext } from "#app/mcp/capabilityContext";
import { assertRemoteWriteAllowed } from "#app/mcp/git";
import { isGuardedMode } from "#app/mcp/guardrails/paths";
import { recordPrRefusal } from "#app/mcp/guardrails/prRefusal";
import { isEngineBranch } from "#app/mcp/staleFix";
import { pushedHeadKey } from "#app/toolState";
import { log } from "#app/utils/cli";

const ORIGIN_PREFIX = "origin ";

/**
 * Take down a branch this run pushed that no pull request carries.
 *
 * `push_branch` and `create_pull_request` are two tool calls. A run that stops between them (a
 * `max_run_cost_usd`, `max_run_tokens` or `max_llm_calls` stop; a model that gave up; a refused PR)
 * leaves `remediate/<id>` on the remote with no PR. The next run for that group then meets a
 * branch it did not push: its push is rejected as non-fast-forward, and it is told to merge a
 * branch whose work was never presented, or (in the branch-per-change modes) to improvise another
 * name. At the end of the run the engine deletes such a branch, so the next run starts clean.
 *
 * It is a deletion on the remote, so it holds to the rules of `delete_branch` and then some:
 *  - the run may delete branches at all: `push: enabled`, and the same write gate the tool applies
 *    (a chosen committing mode, no text read from an outsider, an engine-named branch the run
 *    pushed). Otherwise the orphan is only reported, with how to remove it;
 *  - the branch did not exist before this run: git said "[new branch]" for its first push
 *    (`createdRemoteBranches`). A branch this run only UPDATED, or whose prior state is unknown,
 *    may be somebody's and is never deleted;
 *  - a guarded mode, not the default branch, no PR of this run has it as its head, no open PR has
 *    it as its head, and it still points at the commit this run pushed.
 *
 * Best-effort: each branch on its own, failures logged and never thrown (the run is ending).
 * Returns the branches deleted.
 */
export async function deleteOrphanedBranches(
  ctx: GitHubWriteToolContext & GitToolContext,
): Promise<string[]> {
  if (!isGuardedMode(ctx)) return [];
  const pushed = ctx.toolState.pushedHeads;
  if (!pushed || pushed.size === 0) return [];
  const withPr = new Set(
    [...(ctx.toolState.createdPullRequestHeads?.values() ?? [])].map((h) => h.headRef),
  );
  const defaultBranch = ctx.repo.data?.default_branch;
  const { owner, name: repo } = ctx.repo;
  const deleted: string[] = [];
  for (const [key, sha] of pushed) {
    if (!key.startsWith(ORIGIN_PREFIX)) continue; // a push to a fork is not origin's branch
    const branch = key.slice(ORIGIN_PREFIX.length);
    if (!isEngineBranch(branch) || branch === defaultBranch || withPr.has(branch)) continue;
    try {
      const open = await ctx.octokit.rest.pulls.list({
        owner,
        repo,
        state: "open",
        head: `${owner}:${branch}`,
        per_page: 1,
      });
      if (open.data.length > 0) continue;
      const ref = await ctx.octokit.rest.git.getRef({ owner, repo, ref: `heads/${branch}` });
      if (ref.data.object.sha !== sha) {
        const moved =
          "somebody pushed to it after this run did, so it is not this run's to delete.";
        log.warning(
          `» '${branch}' was pushed by this run and has no pull request, and was left in place: ${moved} ` +
            `Check what it holds before removing it (\`git push origin --delete ${branch}\`).`,
        );
        recordPrRefusal(ctx, {
          what: `Branch \`${branch}\` was pushed and has no pull request`,
          detail: "The run stopped after pushing the branch and before opening its pull request.",
          fix: `Check what the branch holds, then delete it (\`git push origin --delete ${branch}\`): ${moved}`,
        });
        continue;
      }

      // from here the branch is an orphan this run pushed. Whether it may be deleted is
      // delete_branch's question, answered by the same rules.
      const refusal = deletionRefusal(ctx, branch, key);
      if (refusal) {
        log.warning(
          `» '${branch}' was pushed by this run and has no pull request, and was left in place: ${refusal} ` +
            `Delete it by hand before the next run (\`git push origin --delete ${branch}\`).`,
        );
        recordPrRefusal(ctx, {
          what: `Branch \`${branch}\` was pushed and has no pull request`,
          detail: "The run stopped after pushing the branch and before opening its pull request.",
          fix: `Delete the branch before the next run (\`git push origin --delete ${branch}\`): ${refusal}`,
        });
        continue;
      }
      await ctx.octokit.rest.git.deleteRef({ owner, repo, ref: `heads/${branch}` });
      deleted.push(branch);
      log.info(`» deleted '${branch}': this run created it and opened no pull request from it`);
      recordPrRefusal(ctx, {
        what: `No pull request was opened from \`${branch}\``,
        detail: "The run stopped after pushing the branch and before opening its pull request.",
        fix: "Nothing: the branch was deleted so the next run starts clean. Raise the run limit it hit, if it hit one.",
      });
    } catch (error) {
      log.warning(
        `» could not remove '${branch}', pushed by this run with no pull request (${errorMessage(error)}); delete it by hand before the next run.`,
      );
    }
  }
  return deleted;
}

/** why this orphan may not be deleted by the run, or undefined when it may */
function deletionRefusal(
  ctx: GitHubWriteToolContext & GitToolContext,
  branch: string,
  key: string,
): string | undefined {
  if (ctx.payload.push !== "enabled") {
    return "deleting a branch needs `push: enabled`, as the delete_branch tool does.";
  }
  if (!ctx.toolState.createdRemoteBranches?.has(key)) {
    return "this run did not create it (it may have existed before, or git did not say), so it is not this run's to delete.";
  }
  try {
    assertRemoteWriteAllowed(ctx, "delete_branch", {
      kind: "branch",
      name: branch,
      pushedByRun: ctx.toolState.pushedHeads?.has(pushedHeadKey(branch)) ?? false,
    });
  } catch (error) {
    return errorMessage(error);
  }
  return undefined;
}
