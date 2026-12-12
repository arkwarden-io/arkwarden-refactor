/**
 * `postReviewCleanup` — runs after the agent exits, on both the success and the
 * timeout paths. The outcome is already decided by then, so nothing may throw out
 * of it, and it starts no follow-up run: new commits are reviewed by the next
 * `pull_request` synchronize run.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportReviewNodeId } from "#app/mcp/review";
import type { ToolContext } from "#app/mcp/server";
import { postReviewCleanup } from "#app/utils/github/reviewCleanup";

vi.mock("#app/mcp/review", () => ({ reportReviewNodeId: vi.fn(async () => {}) }));

const createWorkflowDispatch = vi.fn();
const pullsGet = vi.fn();

const REVIEW = { id: 1, nodeId: "PRR_node", reviewedSha: "a".repeat(40) };

function makeCtx(review: typeof REVIEW | null = REVIEW) {
  return {
    toolState: review ? { review } : {},
    repo: { owner: "acme", name: "infra" },
    octokit: { rest: { pulls: { get: pullsGet }, actions: { createWorkflowDispatch } } },
    payload: { event: { issue_number: 42 } },
  } as unknown as ToolContext;
}

afterEach(() => vi.clearAllMocks());

describe("postReviewCleanup", () => {
  it("is a no-op when the run submitted no review", async () => {
    await postReviewCleanup(makeCtx(null));
    expect(reportReviewNodeId).not.toHaveBeenCalled();
  });

  it("marks the review submitted once, however often it is called", async () => {
    const ctx = makeCtx();
    await postReviewCleanup(ctx);
    await postReviewCleanup(ctx);
    expect(reportReviewNodeId).toHaveBeenCalledTimes(1);
    expect(reportReviewNodeId).toHaveBeenCalledWith(ctx, { nodeId: "PRR_node" });
  });

  it("dispatches no follow-up run, even when the reviewed commit is known", async () => {
    await postReviewCleanup(makeCtx());
    expect(pullsGet).not.toHaveBeenCalled();
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("swallows a marking failure", async () => {
    vi.mocked(reportReviewNodeId).mockRejectedValueOnce(new Error("GraphQL 502"));
    await expect(postReviewCleanup(makeCtx())).resolves.toBeUndefined();
  });
});
