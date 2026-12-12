import { reportReviewNodeId } from "#app/mcp/review";
import type { ToolContext } from "#app/mcp/server";
import { log } from "#app/utils/cli";

/**
 * post-agent review lifecycle: runs after the agent exits (success or timeout).
 *
 * marks this run's review as submitted so push webhooks stop being suppressed by
 * dedup. commits pushed while the run was in flight are reviewed by the next
 * `pull_request` synchronize run; the agent itself handles HEAD movement inline
 * (create_pull_request_review tells it to pull and review the delta).
 */
export async function postReviewCleanup(ctx: ToolContext): Promise<void> {
  const review = ctx.toolState.review;
  if (!review) return;
  delete ctx.toolState.review;

  try {
    await reportReviewNodeId(ctx, { nodeId: review.nodeId });
  } catch (error) {
    log.warning(`» could not mark the review as submitted: ${error}`);
  }
}
