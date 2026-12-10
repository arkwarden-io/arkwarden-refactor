/**
 * `postReviewCleanup` — the safety net that runs after the agent exits.
 *
 * Two things here are load-bearing and were previously unverified:
 *
 *  1. ORDERING. `reportReviewNodeId` must run BEFORE the HEAD check. It marks
 *     this run "done", which is what stops webhook dedup from suppressing new
 *     pushes; checking HEAD first would race a push landing in between and drop
 *     it on the floor. The module's own header calls this out — this suite is
 *     what makes it true rather than aspirational.
 *
 *  2. BEST-EFFORT. This runs after the outcome is already decided, on both the
 *     success and timeout paths. Anything that throws out of here turns a
 *     finished run into a failed one, so every call is individually swallowed.
 *     The unhappy-path tests below are the ones that matter: they assert that a
 *     dead token or a deleted PR degrades to "no follow-up" rather than to a
 *     failed run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportReviewNodeId } from "#app/mcp/review";
import type { ToolContext } from "#app/mcp/server";
import { postReviewCleanup } from "#app/utils/github/reviewCleanup";

vi.mock("#app/mcp/review", () => ({ reportReviewNodeId: vi.fn(async () => {}) }));

const calls: string[] = [];

const REVIEWED_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MOVED_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

type PrData = {
  head?: { sha?: string; ref?: string };
  state?: string;
  draft?: boolean;
  title?: string;
  base?: { repo?: { default_branch?: string } };
};

function makePr(overrides: PrData = {}) {
  return {
    data: {
      head: { sha: MOVED_SHA, ref: "feature/x" },
      state: "open",
      draft: false,
      title: "Add logging module",
      base: { repo: { default_branch: "main" } },
      ...overrides,
    },
  };
}

type DispatchArgs = {
  owner: string;
  repo: string;
  workflow_id: string;
  ref: string;
  inputs: { prompt: string };
};

const pullsGet = vi.fn(async (_args: { owner: string; repo: string; pull_number: number }) => {
  calls.push("pulls.get");
  return makePr();
});
const createWorkflowDispatch = vi.fn(async (_args: DispatchArgs) => {
  calls.push("createWorkflowDispatch");
});

function makeCtx(
  opts: {
    review?: { id: number; nodeId: string; reviewedSha: string | undefined } | undefined;
    issueNumber?: number | undefined;
    authorPermission?: string | undefined;
    untrustedTextReason?: string | undefined;
  } = {},
) {
  // Explicit `in` checks, not destructuring defaults: `{ issueNumber: undefined }`
  // is the case under test, and a default would silently substitute 42 for it.
  const review =
    "review" in opts ? opts.review : { id: 1, nodeId: "PRR_node", reviewedSha: REVIEWED_SHA };
  const issueNumber = "issueNumber" in opts ? opts.issueNumber : 42;
  const { authorPermission } = opts;
  return {
    toolState: {
      review,
      ...(opts.untrustedTextReason ? { untrustedTextReason: opts.untrustedTextReason } : {}),
    },
    repo: { owner: "acme", name: "infra" },
    octokit: { rest: { pulls: { get: pullsGet }, actions: { createWorkflowDispatch } } },
    payload: {
      version: "0.9.0",
      model: "anthropic/claude-sonnet",
      event: { issue_number: issueNumber, ...(authorPermission ? { authorPermission } : {}) },
    },
  } as unknown as ToolContext;
}

/** The parsed dispatch payload from the single expected dispatch call. */
function dispatchedPayload() {
  const call = createWorkflowDispatch.mock.calls[0]?.[0] as
    | { inputs: { prompt: string } }
    | undefined;
  if (!call) throw new Error("expected a workflow dispatch");
  return JSON.parse(call.inputs.prompt);
}

beforeEach(() => {
  vi.mocked(reportReviewNodeId).mockImplementation(async () => {
    calls.push("reportReviewNodeId");
  });
  pullsGet.mockImplementation(async () => {
    calls.push("pulls.get");
    return makePr();
  });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  calls.length = 0;
});

describe("postReviewCleanup — nothing to do", () => {
  it("is a no-op when the run submitted no review", async () => {
    await postReviewCleanup(makeCtx({ review: undefined }));
    expect(reportReviewNodeId).not.toHaveBeenCalled();
    expect(pullsGet).not.toHaveBeenCalled();
  });

  it("clears the review so a second call cannot double-dispatch", async () => {
    // Both the success and timeout paths can reach this; re-running it must not
    // re-report the review or fire a second follow-up run.
    const ctx = makeCtx();
    await postReviewCleanup(ctx);
    expect(reportReviewNodeId).toHaveBeenCalledTimes(1);
    await postReviewCleanup(ctx);
    expect(reportReviewNodeId).toHaveBeenCalledTimes(1);
    expect(createWorkflowDispatch).toHaveBeenCalledTimes(1);
  });
});

describe("postReviewCleanup — ordering", () => {
  it("marks the review done BEFORE checking HEAD, so pushes stop being suppressed first", async () => {
    await postReviewCleanup(makeCtx());
    expect(calls.indexOf("reportReviewNodeId")).toBeLessThan(calls.indexOf("pulls.get"));
  });

  it("still checks HEAD when marking the review done failed", async () => {
    // A failed mark is bad (dedup stays armed) but it must not also cost us the
    // follow-up review of commits the agent never looked at.
    vi.mocked(reportReviewNodeId).mockRejectedValueOnce(new Error("GraphQL 502"));
    await postReviewCleanup(makeCtx());
    expect(pullsGet).toHaveBeenCalledTimes(1);
    expect(createWorkflowDispatch).toHaveBeenCalledTimes(1);
  });
});

describe("postReviewCleanup — when NOT to dispatch a follow-up", () => {
  it("skips when the run never recorded which commit it reviewed", async () => {
    await postReviewCleanup(makeCtx({ review: { id: 1, nodeId: "n", reviewedSha: undefined } }));
    expect(reportReviewNodeId).toHaveBeenCalledTimes(1);
    expect(pullsGet).not.toHaveBeenCalled();
  });

  it("skips when there is no PR number on the event", async () => {
    await postReviewCleanup(makeCtx({ issueNumber: undefined }));
    expect(pullsGet).not.toHaveBeenCalled();
  });

  it("skips when HEAD has not moved past the reviewed commit", async () => {
    pullsGet.mockImplementationOnce(async () => makePr({ head: { sha: REVIEWED_SHA, ref: "f" } }));
    await postReviewCleanup(makeCtx());
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("skips a closed PR", async () => {
    pullsGet.mockImplementationOnce(async () => makePr({ state: "closed" }));
    await postReviewCleanup(makeCtx());
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("skips a run that read text from someone without write access: the dispatch would drop that mark", async () => {
    await postReviewCleanup(makeCtx({ untrustedTextReason: "read a comment by @mallory" }));
    expect(pullsGet).not.toHaveBeenCalled();
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("skips a draft PR", async () => {
    pullsGet.mockImplementationOnce(async () => makePr({ draft: true }));
    await postReviewCleanup(makeCtx());
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });
});

describe("postReviewCleanup — the follow-up dispatch", () => {
  it("dispatches a silent incremental re-review of the new commits", async () => {
    vi.stubEnv(
      "GITHUB_WORKFLOW_REF",
      "acme/infra/.github/workflows/arkwarden.yaml@refs/heads/main",
    );
    await postReviewCleanup(makeCtx());

    expect(createWorkflowDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "acme",
        repo: "infra",
        // The currently-running workflow file, not a guess.
        workflow_id: "arkwarden.yaml",
        // workflow_dispatch only accepts a ref on the default branch.
        ref: "main",
      }),
    );

    const payload = dispatchedPayload();
    expect(payload.eventInstructions).toContain("IncrementalReview");
    expect(payload.event).toMatchObject({
      trigger: "pull_request_synchronize",
      issue_number: 42,
      is_pr: true,
      branch: "feature/x",
      // The delta to review starts at what we already reviewed.
      before_sha: REVIEWED_SHA,
      // Silent: this run is a safety net, not something to announce.
      silent: true,
    });
    // Version and model are carried so the follow-up runs the same engine.
    expect(payload.version).toBe("0.9.0");
    expect(payload.model).toBe("anthropic/claude-sonnet");
  });

  it("carries the author's permission through so the follow-up re-authorises identically", async () => {
    await postReviewCleanup(makeCtx({ authorPermission: "write" }));
    expect(dispatchedPayload().event.authorPermission).toBe("write");
  });

  it("omits authorPermission entirely when the original event had none", async () => {
    // Sending `undefined` would serialise the key away anyway, but an explicit
    // null/absent distinction matters to the receiving side's schema.
    await postReviewCleanup(makeCtx());
    expect("authorPermission" in dispatchedPayload().event).toBe(false);
  });

  it("falls back to the default workflow filename when the ref env is absent", async () => {
    vi.stubEnv("GITHUB_WORKFLOW_REF", "");
    await postReviewCleanup(makeCtx());
    expect(createWorkflowDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ workflow_id: "arkwarden.yml" }),
    );
  });

  it("falls back when the ref env is malformed", async () => {
    vi.stubEnv("GITHUB_WORKFLOW_REF", "nonsense-without-an-at-sign");
    await postReviewCleanup(makeCtx());
    expect(createWorkflowDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ workflow_id: "arkwarden.yml" }),
    );
  });
});

describe("postReviewCleanup — failures never escape", () => {
  it("swallows a PR lookup failure (deleted PR, dead token)", async () => {
    pullsGet.mockRejectedValueOnce(new Error("HTTP 404"));
    await expect(postReviewCleanup(makeCtx())).resolves.toBeUndefined();
    expect(createWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("swallows a dispatch failure (no workflow_dispatch trigger on the workflow)", async () => {
    createWorkflowDispatch.mockRejectedValueOnce(new Error("HTTP 422"));
    await expect(postReviewCleanup(makeCtx())).resolves.toBeUndefined();
  });

  it("swallows a marking failure even when everything else also fails", async () => {
    vi.mocked(reportReviewNodeId).mockRejectedValueOnce(new Error("GraphQL 502"));
    pullsGet.mockRejectedValueOnce(new Error("HTTP 500"));
    await expect(postReviewCleanup(makeCtx())).resolves.toBeUndefined();
  });
});
