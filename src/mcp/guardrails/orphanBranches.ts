import { errorMessage } from "@arkwarden/core/errors";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { isGuardedMode } from "#app/mcp/guardrails/paths";
import { recordPrRefusal } from "#app/mcp/guardrails/prRefusal";
import { isEngineBranch } from "#app/mcp/staleFix";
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
 * Deleted only when ALL of these hold, so a branch somebody or something else owns is never touched:
 *  - a guarded mode, and the branch is of the engine's own naming (never the default branch);
 *  - this run pushed it to origin (`pushedHeads`), and no PR of this run has it as its head;
 *  - no open PR has it as its head (an earlier run's PR this run only updated);
 *  - the remote branch still points at the commit this run pushed (nobody pushed to it since).
 *
 * Best-effort: each branch on its own, failures logged and never thrown (the run is ending).
 * Returns the branches deleted.
 */
export async function deleteOrphanedBranches(ctx: GitHubWriteToolContext): Promise<string[]> {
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
      if (ref.data.object.sha !== sha) continue;
      await ctx.octokit.rest.git.deleteRef({ owner, repo, ref: `heads/${branch}` });
      deleted.push(branch);
      log.info(`» deleted '${branch}': this run pushed it but opened no pull request from it`);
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
