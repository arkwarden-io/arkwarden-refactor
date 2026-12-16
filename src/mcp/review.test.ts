import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Unwrap the ToolResult envelope so the CreatePullRequestReviewTool tests can
// assert on the raw object the tool returns (and see thrown errors as
// rejections instead of encoded error text).
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});
// `resolveRepoRoot` caches its first answer for the process, so the suites that
// stage a reviewed checkout under GITHUB_WORKSPACE would see whichever one ran
// first (and was since deleted). Read the variable on every call instead.
vi.mock("@arkwarden/sandbox/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/runner")>();
  return {
    ...actual,
    resolveRepoRoot: () => process.env.GITHUB_WORKSPACE || actual.resolveRepoRoot(),
  };
});

import {
  adoptLandedReview,
  buildCommentableMap,
  type CommentableLines,
  CreatePullRequestReviewTool,
  clearStrandedPendingReview,
  createReviewWithStrandedRecovery,
  type DroppedComment,
  duplicateReviewDecision,
  formatDroppedCommentsNote,
  isAmbiguousSubmitFailure,
  isDegenerateReviewBody,
  isTransientReviewError,
  MAX_DROPPED_COMMENT_LINES,
  type ReviewCommentInput,
  reviewSkipDecision,
  validateInlineComments,
} from "#app/mcp/review";
import { commentableLinesForFile } from "#app/mcp/reviewAnchor";
import { findingKeysIn, renderCommentMarker } from "#app/mcp/reviewMarkers";
import type { ToolContext } from "#app/mcp/server";
import { ARKWARDEN_DIVIDER } from "#app/utils/github/buildArkwardenFooter";

describe("commentableLinesForFile", () => {
  it("returns empty sets for missing patches (binary or no changes)", () => {
    const result = commentableLinesForFile(undefined);
    expect(result.LEFT.size).toBe(0);
    expect(result.RIGHT.size).toBe(0);
  });

  it("collects added lines on RIGHT, removed lines on LEFT, context on both", () => {
    const patch = ["@@ -10,3 +10,4 @@", " ctx1", "-old", "+new", "+new2", " ctx2"].join("\n");
    const { LEFT, RIGHT } = commentableLinesForFile(patch);
    expect([...LEFT].sort((a, b) => a - b)).toEqual([10, 11, 12]);
    expect([...RIGHT].sort((a, b) => a - b)).toEqual([10, 11, 12, 13]);
  });

  it("handles multiple hunks", () => {
    const patch = ["@@ -1,2 +1,2 @@", " a", "-b", "+B", "@@ -20,1 +20,2 @@", " x", "+y"].join("\n");
    const { LEFT, RIGHT } = commentableLinesForFile(patch);
    expect(RIGHT.has(2)).toBe(true); // +B
    expect(RIGHT.has(21)).toBe(true); // +y
    expect(LEFT.has(2)).toBe(true); // -b
    expect(LEFT.has(20)).toBe(true); // context x
    expect(RIGHT.has(20)).toBe(true); // context x
  });

  it("ignores the 'no newline at end of file' marker", () => {
    const patch = ["@@ -1,1 +1,1 @@", "-old", "\\ No newline at end of file", "+new"].join("\n");
    const { LEFT, RIGHT } = commentableLinesForFile(patch);
    expect(LEFT.has(1)).toBe(true);
    expect(RIGHT.has(1)).toBe(true);
    expect(LEFT.size).toBe(1);
    expect(RIGHT.size).toBe(1);
  });

  it("parses hunk headers without explicit counts", () => {
    // single-line hunks can omit ",<count>"
    const patch = ["@@ -5 +5 @@", "-old", "+new"].join("\n");
    const { LEFT, RIGHT } = commentableLinesForFile(patch);
    expect(LEFT.has(5)).toBe(true);
    expect(RIGHT.has(5)).toBe(true);
  });
});

function buildMap(entries: Array<[string, string]>): Map<string, CommentableLines> {
  const map = new Map<string, CommentableLines>();
  for (const [file, patch] of entries) {
    map.set(file, commentableLinesForFile(patch));
  }
  return map;
}

describe("validateInlineComments", () => {
  const patch = ["@@ -10,2 +10,3 @@", " ctx", "-old", "+new", "+new2"].join("\n");
  const diffMap = buildMap([["src/foo.ts", patch]]);

  const base = (overrides: Partial<ReviewCommentInput>): ReviewCommentInput => ({
    path: "src/foo.ts",
    line: 11,
    side: "RIGHT",
    body: "LGTM",
    ...overrides,
  });

  it("keeps comments anchored to added lines on RIGHT", () => {
    const result = validateInlineComments([base({ line: 12 })], diffMap);
    expect(result.valid).toHaveLength(1);
    expect(result.dropped).toHaveLength(0);
  });

  it("keeps comments anchored to removed lines on LEFT", () => {
    const result = validateInlineComments([base({ line: 11, side: "LEFT" })], diffMap);
    expect(result.valid).toHaveLength(1);
    expect(result.dropped).toHaveLength(0);
  });

  it("drops comments on files not in the diff", () => {
    const result = validateInlineComments([base({ path: "other/bar.ts" })], diffMap);
    expect(result.valid).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.reason).toContain("file not in PR diff");
  });

  it("distinguishes binary/no-patch files from files with hunks", () => {
    // file present in the PR but with no patch data (binary file).
    const binaryMap = buildMap([
      ["src/foo.ts", patch],
      ["assets/logo.png", undefined as unknown as string],
    ]);
    const result = validateInlineComments([base({ path: "assets/logo.png", line: 1 })], binaryMap);
    expect(result.valid).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.reason).toContain("no textual diff");
    expect(result.dropped[0]!.reason).not.toContain("not inside a diff hunk");
  });

  it("drops comments on lines outside diff hunks", () => {
    const result = validateInlineComments([base({ line: 500 })], diffMap);
    expect(result.valid).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.reason).toContain("line 500");
    expect(result.dropped[0]!.reason).toContain("RIGHT");
  });

  it("drops comments whose side mismatches the hunk (added line on LEFT)", () => {
    // line 12 is "+new" — only in RIGHT. Asking for it on LEFT should drop.
    const result = validateInlineComments([base({ line: 12, side: "LEFT" })], diffMap);
    expect(result.valid).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
  });

  it("drops multi-line comments where start_line is out of range", () => {
    const result = validateInlineComments([base({ line: 12, start_line: 3 })], diffMap);
    expect(result.valid).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.reason).toContain("start_line 3");
  });

  it("keeps multi-line comments fully inside a hunk", () => {
    const result = validateInlineComments([base({ line: 12, start_line: 11 })], diffMap);
    expect(result.valid).toHaveLength(1);
    expect(result.dropped).toHaveLength(0);
  });

  it("drops inverted ranges (start_line > line) with a precise reason", () => {
    // both 11 and 12 anchor in the hunk, but GitHub 422s with "invalid line
    // numbers" when start_line > line. dropping locally avoids the opaque
    // remote failure and tells the agent exactly what to fix.
    const result = validateInlineComments([base({ line: 11, start_line: 12 })], diffMap);
    expect(result.valid).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0]!.reason).toMatch(/start_line 12 is after line 11/);
    expect(result.dropped[0]!.reason).toMatch(/start_line <= line/);
  });

  it("partitions a batch — valid and invalid comments survive independently", () => {
    const result = validateInlineComments(
      [base({ line: 12 }), base({ line: 9999 }), base({ path: "missing.ts" })],
      diffMap,
    );
    expect(result.valid).toHaveLength(1);
    expect(result.dropped).toHaveLength(2);
  });

  it("defaults side to RIGHT when omitted", () => {
    const result = validateInlineComments([{ path: "src/foo.ts", line: 12, body: "" }], diffMap);
    expect(result.valid).toHaveLength(1);
  });
});

describe("formatDroppedCommentsNote", () => {
  it("renders single-line dropped entries with `path:line`", () => {
    const dropped: DroppedComment[] = [
      {
        path: "src/foo.ts",
        line: 42,
        side: "RIGHT",
        reason: "line 42 (RIGHT) is not inside a diff hunk",
      },
    ];
    const note = formatDroppedCommentsNote(dropped);
    expect(note).toContain("**Note:** 1 inline comment(s) dropped");
    expect(note).toContain("`src/foo.ts:42` (RIGHT)");
    expect(note).toContain("line 42 (RIGHT) is not inside a diff hunk");
  });

  it("keeps a dropped scanner finding's first line and marker, so a later approval is held for it", () => {
    const key = "trivy|AVD-AWS-0088|main.tf|aws_s3_bucket.logs";
    const result = validateInlineComments(
      [
        {
          path: "src/foo.ts",
          line: 500,
          side: "RIGHT",
          body: `🚨 bucket is not encrypted\n\n${renderCommentMarker({ kind: "finding", key, proven: false })}`,
        },
      ],
      buildMap([["src/foo.ts", ["@@ -10,2 +10,3 @@", " ctx", "-old", "+new", "+new2"].join("\n")]]),
    );
    const note = formatDroppedCommentsNote(result.dropped);
    expect(note).toContain("bucket is not encrypted");
    expect(findingKeysIn(note)).toEqual([key]);
  });

  it("renders multi-line dropped entries with `path:start-end`", () => {
    const dropped: DroppedComment[] = [
      {
        path: "src/bar.ts",
        line: 20,
        startLine: 15,
        side: "LEFT",
        reason: "start_line 15 (LEFT) is not inside a diff hunk",
      },
    ];
    const note = formatDroppedCommentsNote(dropped);
    expect(note).toContain("`src/bar.ts:15-20` (LEFT)");
  });

  it("falls back to single-line format when startLine equals line", () => {
    const dropped: DroppedComment[] = [
      {
        path: "src/baz.ts",
        line: 7,
        startLine: 7,
        side: "RIGHT",
        reason: "file not in PR diff",
      },
    ];
    const note = formatDroppedCommentsNote(dropped);
    expect(note).toContain("`src/baz.ts:7` (RIGHT)");
    expect(note).not.toContain("7-7");
  });

  it("caps detail lines and reports the remainder so body stays under GitHub's size limit", () => {
    const overflow = MAX_DROPPED_COMMENT_LINES + 7;
    const dropped: DroppedComment[] = Array.from({ length: overflow }, (_, i) => ({
      path: `src/file${i}.ts`,
      line: i + 1,
      side: "RIGHT" as const,
      reason: "file not in PR diff",
    }));
    const note = formatDroppedCommentsNote(dropped);
    expect(note).toContain(`**Note:** ${overflow} inline comment(s) dropped`);
    // still reports the full count in the header
    expect(note).toContain(`${overflow} inline comment(s)`);
    // first entry shown, last entry elided
    expect(note).toContain("`src/file0.ts:1` (RIGHT)");
    expect(note).not.toContain(`src/file${overflow - 1}.ts`);
    expect(note).toContain("…and 7 more dropped comment(s) not shown");
  });

  it("does not add a truncation line when drops fit under the cap", () => {
    const dropped: DroppedComment[] = Array.from({ length: MAX_DROPPED_COMMENT_LINES }, (_, i) => ({
      path: `src/f${i}.ts`,
      line: i + 1,
      side: "RIGHT" as const,
      reason: "file not in PR diff",
    }));
    const note = formatDroppedCommentsNote(dropped);
    expect(note).not.toContain("more dropped comment(s) not shown");
  });
});

describe("reviewSkipDecision", () => {
  // GitHub 422s `event: "COMMENT"` reviews with no body + no comments
  // ("{\"message\":\"Unprocessable Entity\",\"errors\":[\"\"]}"). verified
  // empirically against repos/arkwarden/preview-546-run-issues-fixes/pulls/1
  // with and without commit_id set. the skip function must return a decision
  // for every shape that lands on that API call.

  it("skips with 'no-issues' when !approved + empty body + no comments", () => {
    const decision = reviewSkipDecision({
      approved: false,
      body: "",
      hasComments: false,
      prApproveEnabled: true,
    });
    expect(decision?.kind).toBe("no-issues");
    expect(decision?.reason).toContain("neither `body` nor `comments`");
  });

  it("treats null body the same as empty string", () => {
    const decision = reviewSkipDecision({
      approved: false,
      body: null,
      hasComments: false,
      prApproveEnabled: true,
    });
    expect(decision?.kind).toBe("no-issues");
  });

  it("treats undefined body the same as empty string", () => {
    const decision = reviewSkipDecision({
      approved: false,
      body: undefined,
      hasComments: false,
      prApproveEnabled: true,
    });
    expect(decision?.kind).toBe("no-issues");
  });

  it("skips with 'empty-downgraded-approve' when approved + !prApproveEnabled + empty", () => {
    // this is the F3 regression case — agent requests APPROVE, runtime
    // downgrades to COMMENT (prApproveEnabled off), and the empty COMMENT
    // 422s at GitHub. before this fix, the tool returned a stranded-success
    // shape that didn't map to any persisted review.
    const decision = reviewSkipDecision({
      approved: true,
      body: "",
      hasComments: false,
      prApproveEnabled: false,
    });
    expect(decision?.kind).toBe("empty-downgraded-approve");
    expect(decision?.reason).toContain("prApproveEnabled is disabled");
  });

  it("does NOT skip legitimate bare APPROVE (approved + prApproveEnabled + empty)", () => {
    // GitHub accepts empty APPROVE reviews — the stamp itself is the content.
    // skipping here would silently drop agents' real approvals.
    const decision = reviewSkipDecision({
      approved: true,
      body: "",
      hasComments: false,
      prApproveEnabled: true,
    });
    expect(decision).toBeNull();
  });

  it("does NOT skip when body is present (no-issues path)", () => {
    const decision = reviewSkipDecision({
      approved: false,
      body: "found some issues",
      hasComments: false,
      prApproveEnabled: true,
    });
    expect(decision).toBeNull();
  });

  it("does NOT skip when body is present (downgrade path)", () => {
    // approved+!prApproveEnabled with a body becomes a real COMMENT review
    // (downgrade + body). GitHub accepts those; don't skip.
    const decision = reviewSkipDecision({
      approved: true,
      body: "> ℹ️ nits follow",
      hasComments: false,
      prApproveEnabled: false,
    });
    expect(decision).toBeNull();
  });

  it("does NOT skip when comments are present (no-issues path)", () => {
    const decision = reviewSkipDecision({
      approved: false,
      body: "",
      hasComments: true,
      prApproveEnabled: true,
    });
    expect(decision).toBeNull();
  });

  it("does NOT skip when comments are present (downgrade path)", () => {
    const decision = reviewSkipDecision({
      approved: true,
      body: "",
      hasComments: true,
      prApproveEnabled: false,
    });
    expect(decision).toBeNull();
  });

  it("skips with 'empty-request-changes' when request_changes + empty body + no comments", () => {
    // a blocking verdict with nothing to say tells the author nothing, and
    // (once downgraded to COMMENT) is the empty-COMMENT shape GitHub 422s.
    const decision = reviewSkipDecision({
      approved: false,
      requestChanges: true,
      body: "",
      hasComments: false,
      prApproveEnabled: true,
    });
    expect(decision?.kind).toBe("empty-request-changes");
    expect(decision?.reason).toContain("what must change");
  });

  it("does NOT skip request_changes when a body is present", () => {
    const decision = reviewSkipDecision({
      approved: false,
      requestChanges: true,
      body: "this must be fixed before merge",
      hasComments: false,
      prApproveEnabled: true,
    });
    expect(decision).toBeNull();
  });

  it("does NOT skip request_changes when inline comments are present", () => {
    const decision = reviewSkipDecision({
      approved: false,
      requestChanges: true,
      body: "",
      hasComments: true,
      prApproveEnabled: false,
    });
    expect(decision).toBeNull();
  });
});

describe("duplicateReviewDecision", () => {
  // regression: colinhacks/zod#5897 had two reviews submitted from the same
  // workflow run 8 seconds apart — a substantive review followed by an empty
  // "No new issues found." follow-up. the agent re-classified the first
  // review's non-blocking observations as "no actionable issues" and
  // submitted the canonical body per src/modes/. this guard makes the second
  // call a no-op without burning a GitHub API call or polluting the PR.

  it("allows the first submission when no prior review exists", () => {
    const decision = duplicateReviewDecision({
      existing: undefined,
      currentCheckoutSha: "sha1",
    });
    expect(decision).toBeNull();
  });

  it("blocks a second submission when checkoutSha matches the prior reviewedSha", () => {
    // exact reproduction of the zod#5897 shape: same session, same checked-out
    // SHA, second create_pull_request_review call.
    const decision = duplicateReviewDecision({
      existing: { id: 100, reviewedSha: "sha1" },
      currentCheckoutSha: "sha1",
    });
    expect(decision?.kind).toBe("already-submitted");
    expect(decision?.reviewId).toBe(100);
    expect(decision?.reason).toContain("already submitted");
    expect(decision?.reason).toContain("checkout_pr");
  });

  it("allows a follow-up when checkoutSha advanced past the prior reviewedSha", () => {
    // after new commits are pushed mid-review, the agent re-runs checkout_pr,
    // which advances toolState.checkoutSha to the new HEAD — leaving
    // checkoutSha != reviewedSha. that is a real follow-up review and must go
    // through (an un-refreshed re-submit keeps checkoutSha == reviewedSha and is
    // blocked by the "matches prior reviewedSha" case above).
    const decision = duplicateReviewDecision({
      existing: { id: 100, reviewedSha: "sha-old" },
      currentCheckoutSha: "sha-new",
    });
    expect(decision).toBeNull();
  });

  it("blocks when checkoutSha is missing — cannot prove the SHA moved", () => {
    // if the agent never called checkout_pr, we have no anchor to compare
    // against. assume duplicate rather than letting a second review through
    // — the prior review still satisfies the agent's intent.
    const decision = duplicateReviewDecision({
      existing: { id: 100, reviewedSha: "sha1" },
      currentCheckoutSha: undefined,
    });
    expect(decision?.kind).toBe("already-submitted");
  });

  it("blocks when prior reviewedSha is missing — cannot prove the SHA moved", () => {
    // belt-and-suspenders: if for any reason the prior review didn't capture
    // a reviewedSha, treat the second call as a duplicate to be safe.
    const decision = duplicateReviewDecision({
      existing: { id: 100, reviewedSha: undefined },
      currentCheckoutSha: "sha1",
    });
    expect(decision?.kind).toBe("already-submitted");
  });
});

// --- network-boundary helpers (fake octokit) --------------------------------

function octokitErr(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

const TRANSIENT_422 = () => octokitErr(422, "An internal error occurred, please try again.");

/** an empty outstanding-threads GraphQL page — the approval gate sees 0
 *  ArkWarden threads and lets an approval through. Tests exercising the gate
 *  override `octokit.graphql`. */
const noOutstandingThreadsPage = () => ({
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [],
      },
    },
  },
});

/** a run bound to pull request #5: the one a binding verdict can land on */
const BOUND_TO_5 = { event: { trigger: "unknown", issue_number: 5 } };

/** a pull request from this repository by its owner: the only kind a binding verdict may land on
 *  without a permission lookup (a member or collaborator needs one to confirm write access) */
function trustedPr(sha: string, over: Record<string, unknown> = {}) {
  return {
    data: {
      head: { sha, repo: { full_name: "octo/repo" } },
      base: { repo: { full_name: "octo/repo" } },
      author_association: "OWNER",
      user: { login: "alice" },
      ...over,
    },
  };
}

function makeCtx(over: Record<string, unknown> = {}): ToolContext {
  const { octokit: octokitOver, ...rest } = over;
  const octokitIn = (octokitOver ?? {}) as { rest?: { pulls?: Record<string, unknown> } };
  // a test that does not care which pull request it is on gets a trusted one
  const octokitWithPr =
    octokitIn.rest?.pulls && !octokitIn.rest.pulls.get
      ? {
          ...octokitIn,
          rest: {
            ...octokitIn.rest,
            pulls: {
              ...octokitIn.rest.pulls,
              get: vi.fn().mockResolvedValue(trustedPr("a".repeat(40))),
            },
          },
        }
      : octokitIn;
  // a private repository's run unless the test says otherwise: the review names its findings.
  // Set on the test's own object, which some tests read back.
  const toolState = (rest.toolState ?? {}) as Record<string, unknown>;
  if (!("findingDetails" in toolState)) toolState.findingDetails = "all";
  rest.toolState = toolState;
  return {
    agentId: "claude",
    repo: { owner: "octo", name: "repo" },
    prApproveEnabled: true,
    payload: {},
    octokit: {
      // default so the approval gate's paginated thread query resolves in every
      // execute test; a test can override graphql to make the gate see findings.
      graphql: vi.fn(async () => noOutstandingThreadsPage()),
      ...octokitWithPr,
    },
    ...rest,
  } as unknown as ToolContext;
}

describe("isTransientReviewError", () => {
  it("matches only GitHub's generic 422 'internal error' body", () => {
    expect(isTransientReviewError(TRANSIENT_422())).toBe(true);
  });

  it("rejects a 422 that cites a specific cause", () => {
    expect(isTransientReviewError(octokitErr(422, "Validation Failed: invalid line"))).toBe(false);
  });

  it("rejects other statuses and non-error values", () => {
    expect(
      isTransientReviewError(octokitErr(500, "An internal error occurred, please try again.")),
    ).toBe(false);
    expect(isTransientReviewError(new Error("plain"))).toBe(false);
    expect(isTransientReviewError(null)).toBe(false);
    expect(isTransientReviewError("string")).toBe(false);
  });
});

describe("clearStrandedPendingReview", () => {
  const params = (originalErr: unknown) => ({
    owner: "octo",
    repo: "repo",
    pull_number: 7,
    originalErr,
  });

  it("rethrows the original error when it is not a pending-review 422", async () => {
    const original = octokitErr(500, "server exploded");
    await expect(clearStrandedPendingReview(makeCtx(), params(original))).rejects.toBe(original);

    const wrong422 = octokitErr(422, "Validation Failed");
    await expect(clearStrandedPendingReview(makeCtx(), params(wrong422))).rejects.toBe(wrong422);
  });

  it("deletes the leftover PENDING review and resolves", async () => {
    const deletePendingReview = vi.fn().mockResolvedValue({});
    const ctx = makeCtx({
      octokit: {
        paginate: vi.fn().mockResolvedValue([
          { id: 1, state: "COMMENTED" },
          {
            id: 9,
            state: "PENDING",
            body: `${ARKWARDEN_DIVIDER}\n<!-- ARKWARDEN_REVIEW_SUBMISSION:ab -->`,
          },
        ]),
        rest: { pulls: { listReviews: vi.fn(), deletePendingReview } },
      },
    });

    const original = octokitErr(422, "User can only have one pending review per pull request");
    await expect(clearStrandedPendingReview(ctx, params(original))).resolves.toBeUndefined();
    expect(deletePendingReview).toHaveBeenCalledWith(
      expect.objectContaining({ pull_number: 7, review_id: 9 }),
    );
  });

  it("leaves a pending draft the engine did not write, and surfaces the original error", async () => {
    // github-actions[bot] is shared by every workflow that uses the job token: another workflow's
    // staged review is not ours to delete
    const deletePendingReview = vi.fn();
    const ctx = makeCtx({
      octokit: {
        paginate: vi.fn().mockResolvedValue([{ id: 9, state: "PENDING", body: "lint results" }]),
        rest: { pulls: { listReviews: vi.fn(), deletePendingReview } },
      },
    });
    const original = octokitErr(422, "already has a pending review");
    await expect(clearStrandedPendingReview(ctx, params(original))).rejects.toBe(original);
    expect(deletePendingReview).not.toHaveBeenCalled();
  });

  it("rethrows the original when no PENDING leftover exists", async () => {
    const ctx = makeCtx({
      octokit: {
        paginate: vi.fn().mockResolvedValue([{ id: 1, state: "COMMENTED" }]),
        rest: { pulls: { listReviews: vi.fn(), deletePendingReview: vi.fn() } },
      },
    });
    const original = octokitErr(422, "already has a pending review");
    await expect(clearStrandedPendingReview(ctx, params(original))).rejects.toBe(original);
  });

  it("surfaces the original 422 when listReviews itself fails", async () => {
    const ctx = makeCtx({
      octokit: {
        paginate: vi.fn().mockRejectedValue(octokitErr(502, "bad gateway")),
        rest: { pulls: { listReviews: vi.fn(), deletePendingReview: vi.fn() } },
      },
    });
    const original = octokitErr(422, "already has a pending review");
    await expect(clearStrandedPendingReview(ctx, params(original))).rejects.toBe(original);
  });

  it("swallows a 404/422 from the delete but rethrows anything else", async () => {
    const mk = (deleteErr: Error) =>
      makeCtx({
        octokit: {
          paginate: vi
            .fn()
            .mockResolvedValue([{ id: 9, state: "PENDING", body: ARKWARDEN_DIVIDER }]),
          rest: {
            pulls: {
              listReviews: vi.fn(),
              deletePendingReview: vi.fn().mockRejectedValue(deleteErr),
            },
          },
        },
      });
    const original = octokitErr(422, "already has a pending review");

    await expect(
      clearStrandedPendingReview(mk(octokitErr(404, "gone")), params(original)),
    ).resolves.toBeUndefined();
    await expect(
      clearStrandedPendingReview(mk(octokitErr(422, "already submitted")), params(original)),
    ).resolves.toBeUndefined();

    const hardErr = octokitErr(500, "delete exploded");
    await expect(clearStrandedPendingReview(mk(hardErr), params(original))).rejects.toBe(hardErr);
  });
});

describe("createReviewWithStrandedRecovery", () => {
  const params = {
    owner: "octo",
    repo: "repo",
    pull_number: 7,
    event: "COMMENT",
  } as Parameters<typeof createReviewWithStrandedRecovery>[1];

  it("passes a first-try success straight through", async () => {
    const response = { data: { id: 1 } };
    const createReview = vi.fn().mockResolvedValue(response);
    const ctx = makeCtx({ octokit: { rest: { pulls: { createReview } } } });

    await expect(createReviewWithStrandedRecovery(ctx, params)).resolves.toBe(response);
    expect(createReview).toHaveBeenCalledTimes(1);
  });

  it("clears a stranded pending draft and retries once", async () => {
    const response = { data: { id: 2 } };
    const createReview = vi
      .fn()
      .mockRejectedValueOnce(octokitErr(422, "user already has a pending review"))
      .mockResolvedValueOnce(response);
    const deletePendingReview = vi.fn().mockResolvedValue({});
    const ctx = makeCtx({
      octokit: {
        paginate: vi.fn().mockResolvedValue([{ id: 9, state: "PENDING", body: ARKWARDEN_DIVIDER }]),
        rest: {
          pulls: { createReview, listReviews: vi.fn(), deletePendingReview },
        },
      },
    });

    await expect(createReviewWithStrandedRecovery(ctx, params)).resolves.toBe(response);
    expect(createReview).toHaveBeenCalledTimes(2);
    expect(deletePendingReview).toHaveBeenCalledTimes(1);
  });
});

describe("buildCommentableMap", () => {
  it("reuses the checkout snapshot when PR number and sha both match", async () => {
    const cached = buildMap([["src/foo.ts", "@@ -1 +1 @@\n+x"]]);
    const paginate = vi.fn();
    const ctx = makeCtx({
      octokit: { paginate, rest: { pulls: { listFiles: vi.fn() } } },
      toolState: {
        commentableLinesByFile: cached,
        commentableLinesPullNumber: 5,
        commentableLinesCheckoutSha: "sha1",
        checkoutSha: "sha1",
      },
    });

    await expect(buildCommentableMap(ctx, 5)).resolves.toBe(cached);
    expect(paginate).not.toHaveBeenCalled();
  });

  it("refetches when the cache was built for a different sha", async () => {
    const cached = buildMap([["stale.ts", "@@ -1 +1 @@\n+x"]]);
    const paginate = vi.fn().mockResolvedValue([
      { filename: "src/foo.ts", patch: "@@ -1 +1,2 @@\n+a\n+b" },
      { filename: "assets/logo.png" }, // no patch — binary
    ]);
    const ctx = makeCtx({
      octokit: { paginate, rest: { pulls: { listFiles: vi.fn() } } },
      toolState: {
        commentableLinesByFile: cached,
        commentableLinesPullNumber: 5,
        commentableLinesCheckoutSha: "old-sha",
        checkoutSha: "new-sha",
      },
    });

    const map = await buildCommentableMap(ctx, 5);
    expect(map).not.toBe(cached);
    expect(map.get("src/foo.ts")?.RIGHT.has(2)).toBe(true);
    expect(map.get("assets/logo.png")?.RIGHT.size).toBe(0);
  });
});

describe("CreatePullRequestReviewTool", () => {
  const FULL_SHA = "a".repeat(40);
  const patch = ["@@ -10,2 +10,3 @@", " ctx", "-old", "+new", "+new2"].join("\n");

  type RawResult = Record<string, unknown>;
  function runTool(
    toolDef: { execute: unknown },
    params: Record<string, unknown>,
  ): Promise<RawResult> {
    const fn = toolDef.execute as (p: Record<string, unknown>) => Promise<RawResult>;
    return fn(params);
  }

  /** toolState pre-seeded with a commentable-lines snapshot for PR 5 @ sha1. */
  const snapshotState = (over: Record<string, unknown> = {}) => ({
    commentableLinesByFile: buildMap([["src/foo.ts", patch]]),
    commentableLinesPullNumber: 5,
    commentableLinesCheckoutSha: "sha1",
    checkoutSha: "sha1",
    ...over,
  });

  const reviewResponse = (id: number) => ({
    data: {
      id,
      node_id: `node-${id}`,
      html_url: `https://github.test/review/${id}`,
      state: "COMMENTED",
      user: { login: "arkwarden[bot]" },
      submitted_at: "2026-06-10T00:00:00Z",
    },
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("short-circuits a duplicate submission in the same session", async () => {
    const createReview = vi.fn();
    const ctx = makeCtx({
      toolState: {
        review: { id: 100, reviewedSha: "sha1" },
        checkoutSha: "sha1",
      },
      octokit: { rest: { pulls: { createReview } } },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      body: "> ℹ️ second call — one more nit inline.",
    });

    expect(result).toMatchObject({
      success: true,
      skipped: true,
      reviewId: 100,
    });
    expect(createReview).not.toHaveBeenCalled();
    expect(ctx.toolState.issueNumber).toBe(5);
  });

  it("skips an empty non-approve review before any GitHub call", async () => {
    const ctx = makeCtx({ octokit: {} });
    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
    });
    expect(result).toMatchObject({ success: true, skipped: true });
    expect(result.reason).toMatch(/neither `body` nor `comments`/);
  });

  it("blocks an approval while an unresolved ArkWarden review thread remains open", async () => {
    // graphql reports one unresolved arkwarden-authored root thread → the gate
    // must reject the approval before any createReview call.
    const createReview = vi.fn();
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isResolved: false,
                comments: {
                  nodes: [{ author: { login: "arkwarden[bot]", __typename: "Bot" } }],
                },
              },
            ],
          },
        },
      },
    }));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { graphql, rest: { pulls: { createReview } } },
    });

    await expect(
      runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        approved: true,
      }),
    ).rejects.toThrow(/cannot approve: 1 unresolved ArkWarden review thread/);
    expect(createReview).not.toHaveBeenCalled();
  });

  it("refuses an approval when the PR head moved after the review was anchored", async () => {
    // the head is read before the slow scans and again just before submitting; a
    // push in between must not earn the bot's approval for unreviewed commits
    const createReview = vi.fn().mockResolvedValue(reviewResponse(71));
    const get = vi
      .fn()
      .mockResolvedValueOnce(trustedPr("sha1"))
      .mockResolvedValue(trustedPr("sha2"));
    const ctx = makeCtx({
      payload: BOUND_TO_5,
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview, get } } },
    });

    await expect(
      runTool(CreatePullRequestReviewTool(ctx), { pull_number: 5, approved: true }),
    ).rejects.toThrow(/cannot approve: the PR head is now sha2, not sha1/);
    expect(createReview).not.toHaveBeenCalled();
  });

  it("approves when the head is still the commit the review covers", async () => {
    const createReview = vi.fn().mockResolvedValue(reviewResponse(72));
    const ctx = makeCtx({
      payload: BOUND_TO_5,
      toolState: snapshotState(),
      octokit: {
        rest: {
          pulls: {
            createReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      approved: true,
    });

    expect(result).toMatchObject({ success: true, reviewId: 72 });
    expect(createReview).toHaveBeenCalledWith(expect.objectContaining({ event: "APPROVE" }));
  });

  it("allows an approval once all ArkWarden threads are resolved (gate passes)", async () => {
    // default makeCtx graphql returns no outstanding threads.
    const createReview = vi.fn().mockResolvedValue(reviewResponse(70));
    const ctx = makeCtx({
      payload: BOUND_TO_5,
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview } } },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      approved: true,
    });
    expect(result).toMatchObject({ success: true, reviewId: 70 });
    expect(createReview).toHaveBeenCalledWith(expect.objectContaining({ event: "APPROVE" }));
  });

  it("stops report_progress from posting after the review when no progress comment existed", async () => {
    // a run that never created a progress comment left it undefined, so a final
    // report_progress posted a second, summary comment beside the review.
    const createReview = vi.fn().mockResolvedValue(reviewResponse(73));
    const ctx = makeCtx({
      payload: BOUND_TO_5,
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview } } },
    });

    await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      approved: true,
    });
    expect(ctx.toolState.progressComment).toBeNull();
  });

  it("rejects a review that is both approved and request_changes", async () => {
    const createReview = vi.fn();
    const ctx = makeCtx({ octokit: { rest: { pulls: { createReview } } } });
    await expect(
      runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        approved: true,
        request_changes: true,
      }),
    ).rejects.toThrow(/mutually exclusive/);
    expect(createReview).not.toHaveBeenCalled();
  });

  it("submits a REQUEST_CHANGES review when request_changes is set and approval is enabled", async () => {
    // body path: createReview (pending, no event) → submitReview (with event).
    const createReview = vi.fn().mockResolvedValue({ data: { id: 71 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(71));
    const ctx = makeCtx({
      payload: BOUND_TO_5,
      prApproveEnabled: true,
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview, submitReview } } },
    });

    // the Fix footer needs a backend to dispatch the run
    vi.stubEnv("API_URL", "https://api.arkwarden.io");
    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      request_changes: true,
      body: "this must be fixed before merge",
    }).finally(() => vi.stubEnv("API_URL", ""));
    expect(result).toMatchObject({ success: true, reviewId: 71 });
    const submitted = submitReview.mock.calls[0]?.[0] as {
      event: string;
      body: string;
    };
    expect(submitted.event).toBe("REQUEST_CHANGES");
    // a change request is actionable → the Fix footer affordance is present
    expect(submitted.body).toContain("Fix it ➔");
  });

  it("downgrades REQUEST_CHANGES to COMMENT when the approval capability is off", async () => {
    const createReview = vi.fn().mockResolvedValue({ data: { id: 72 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(72));
    const ctx = makeCtx({
      prApproveEnabled: false,
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview, submitReview } } },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      request_changes: true,
      body: "please address these before merge",
    });
    expect(result).toMatchObject({ success: true, reviewId: 72 });
    const submitted = submitReview.mock.calls[0]?.[0] as { event: string };
    expect(submitted.event).toBe("COMMENT");
  });

  it("skips a contentless request_changes before any GitHub call", async () => {
    const createReview = vi.fn();
    const ctx = makeCtx({ octokit: { rest: { pulls: { createReview } } } });
    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      request_changes: true,
    });
    expect(result).toMatchObject({ success: true, skipped: true });
    expect(result.reason).toMatch(/what must change/);
    expect(createReview).not.toHaveBeenCalled();
  });

  it("drops invalid comments and posts the dropped-comments note as the review body", async () => {
    const createReview = vi.fn().mockResolvedValue({ data: { id: 60 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(60));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview, submitReview } } },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      comments: [{ path: "not-in-diff.ts", line: 1, body: "x" }],
    });

    expect(result).toMatchObject({ success: true, reviewId: 60 });
    expect(result.droppedComments).toHaveLength(1);
    // the dropped set is surfaced in the posted body, and the invalid comment
    // never reaches GitHub.
    const submitted = submitReview.mock.calls[0]?.[0] as { body: string };
    expect(submitted.body).toContain("**Note:** 1 inline comment(s) dropped");
    expect(createReview.mock.calls[0]?.[0]).toMatchObject({ comments: [] });
  });

  describe("pre-post finding audit", () => {
    // the audit checks citations against the checkout, which `resolveRepoRoot`
    // finds through GITHUB_WORKSPACE — a 12-line src/foo.ts covers the patch.
    let workspace: string;
    beforeAll(() => {
      workspace = mkdtempSync(join(tmpdir(), "review-audit-"));
      mkdirSync(join(workspace, "src"));
      writeFileSync(
        join(workspace, "src/foo.ts"),
        Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
      );
      vi.stubEnv("GITHUB_WORKSPACE", workspace);
    });
    afterAll(() => {
      vi.unstubAllEnvs();
      rmSync(workspace, { recursive: true, force: true });
    });

    const coherent = {
      cited_code_exists: "pass",
      exposure_path: "pass",
      not_mitigated_elsewhere: "pass",
      config_reachable: "pass",
    };
    const audit = (over: Record<string, unknown> = {}) => ({
      coherence: coherent,
      exposure_path: "reachable from the VPC",
      impact: 2,
      likelihood: 2,
      exposure: "internal",
      ...over,
    });

    function setup() {
      const createReview = vi.fn().mockResolvedValue({ data: { id: 90 } });
      const submitReview = vi.fn().mockResolvedValue(reviewResponse(90));
      const ctx = makeCtx({
        payload: BOUND_TO_5,
        toolState: snapshotState(),
        octokit: { rest: { pulls: { createReview, submitReview } } },
      });
      return { ctx, createReview, submitReview };
    }

    it("nudges once for an unaudited 🚨 comment, then posts it as written", async () => {
      const { ctx, createReview } = setup();
      const params = {
        pull_number: 5,
        commit_id: FULL_SHA,
        body: "> [!IMPORTANT] one finding",
        comments: [{ path: "src/foo.ts", line: 11, body: "🚨 unverified claim" }],
      };
      await expect(runTool(CreatePullRequestReviewTool(ctx), params)).rejects.toThrow(
        /finding audit pre-flight: 1 🚨\/⚠️ or scanner-backed comment\(s\) carry no `audit`/,
      );
      expect(createReview).not.toHaveBeenCalled();

      await runTool(CreatePullRequestReviewTool(ctx), params);
      const posted = createReview.mock.calls[0]?.[0] as { comments: { body: string }[] };
      expect(posted.comments[0]?.body).toBe("🚨 unverified claim\n\n<!-- arkwarden:judgement -->");
    });

    it("recalibrates an audited finding and withholds an incoherent one into the body", async () => {
      const { ctx, createReview, submitReview } = setup();
      const result = await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        body: "> [!IMPORTANT] two findings",
        comments: [
          { path: "src/foo.ts", line: 11, body: "🚨 inflated", audit: audit() },
          {
            path: "src/foo.ts",
            line: 12,
            body: "🚨 already mitigated",
            audit: audit({ coherence: { ...coherent, not_mitigated_elsewhere: "fail" } }),
          },
        ],
      });

      const posted = createReview.mock.calls[0]?.[0] as { comments: { body: string }[] };
      // (2 + 2) × 0.8 = 3.2 → medium
      expect(posted.comments.map((c) => c.body)).toEqual([
        "⚠️ inflated\n\n<!-- arkwarden:judgement -->",
      ]);
      const submitted = submitReview.mock.calls[0]?.[0] as { body: string };
      expect(submitted.body).toContain("Withheld by the pre-post audit (1)");
      expect(submitted.body).toContain("`src/foo.ts:12`");
      expect(result.findingAudit).toMatchObject({
        withheld: [{ path: "src/foo.ts", line: 12 }],
        calibrated: [{ path: "src/foo.ts", line: 11, severity: "medium", claimed: "🚨" }],
      });
    });

    it("downgrades REQUEST_CHANGES when every finding backing it was withheld", async () => {
      const { ctx, submitReview } = setup();
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        request_changes: true,
        body: "> [!CAUTION] blocking",
        comments: [
          {
            path: "src/foo.ts",
            line: 11,
            body: "🚨 wrong",
            audit: audit({ coherence: { ...coherent, config_reachable: "fail" } }),
          },
        ],
      });
      const submitted = submitReview.mock.calls[0]?.[0] as { event: string };
      expect(submitted.event).toBe("COMMENT");
    });

    // a surviving nit is not a blocking finding: the gate would stay shut on
    // a 🚨 the audit withheld, with only an unrelated note left to show for it
    it("downgrades REQUEST_CHANGES when only non-blocking comments survive the audit", async () => {
      const { ctx, submitReview } = setup();
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        request_changes: true,
        body: "> [!CAUTION] blocking",
        comments: [
          {
            path: "src/foo.ts",
            line: 11,
            body: "🚨 wrong",
            audit: audit({ coherence: { ...coherent, config_reachable: "fail" } }),
          },
          { path: "src/foo.ts", line: 12, body: "nit: rename" },
        ],
      });
      const submitted = submitReview.mock.calls[0]?.[0] as { event: string };
      expect(submitted.event).toBe("COMMENT");
    });

    it("downgrades REQUEST_CHANGES when the audit recalibrates its only 🚨 to ℹ️", async () => {
      const { ctx, submitReview } = setup();
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        request_changes: true,
        body: "> [!CAUTION] blocking",
        comments: [
          {
            path: "src/foo.ts",
            line: 11,
            body: "🚨 inflated",
            audit: audit({ impact: 1, likelihood: 1 }),
          },
        ],
      });
      const submitted = submitReview.mock.calls[0]?.[0] as { event: string };
      expect(submitted.event).toBe("COMMENT");
    });

    it("keeps REQUEST_CHANGES when a blocking finding survives the audit", async () => {
      const { ctx, submitReview } = setup();
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        request_changes: true,
        body: "> [!CAUTION] blocking",
        comments: [
          { path: "src/foo.ts", line: 11, body: "🚨 real", audit: audit() },
          { path: "src/foo.ts", line: 12, body: "nit: rename" },
        ],
      });
      const submitted = submitReview.mock.calls[0]?.[0] as { event: string };
      expect(submitted.event).toBe("REQUEST_CHANGES");
    });

    it("leaves a REQUEST_CHANGES whose blocking finding is in the body alone", async () => {
      const { ctx, submitReview } = setup();
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        request_changes: true,
        body: "> [!CAUTION] the state backend is deleted",
        comments: [{ path: "src/foo.ts", line: 12, body: "nit: rename" }],
      });
      const submitted = submitReview.mock.calls[0]?.[0] as { event: string };
      expect(submitted.event).toBe("REQUEST_CHANGES");
    });
  });

  describe("diff coverage on the submission", () => {
    // The pre-flight nudges once and stands down, so without this a review that
    // read 40% of the diff and one that read all of it are indistinguishable.
    const coverageState = (covered: Array<{ startLine: number; endLine: number }>) => ({
      diffPath: "/tmp/pr.diff",
      totalLines: 10,
      tocEntries: [{ filename: "src/foo.ts", startLine: 1, endLine: 10 }],
      coveredRanges: covered,
      coveragePreflightRan: true,
    });

    it("reports what proportion of the diff was read, and which files were not", async () => {
      const createReview = vi.fn().mockResolvedValue(reviewResponse(80));
      const ctx = makeCtx({
        toolState: snapshotState({ diffCoverage: coverageState([{ startLine: 1, endLine: 5 }]) }),
        octokit: { rest: { pulls: { createReview } } },
      });
      const result = await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        comments: [{ path: "src/foo.ts", line: 11, body: "x" }],
      });
      expect(result.diffCoverage).toMatchObject({ readLines: 5, totalLines: 10, percent: 50 });
      const unread = (result.diffCoverage as { unreadFiles: { path: string }[] }).unreadFiles;
      expect(unread.map((f) => f.path)).toEqual(["src/foo.ts"]);
    });

    it("reports 100% when the whole diff was read", async () => {
      const createReview = vi.fn().mockResolvedValue(reviewResponse(81));
      const ctx = makeCtx({
        toolState: snapshotState({ diffCoverage: coverageState([{ startLine: 1, endLine: 10 }]) }),
        octokit: { rest: { pulls: { createReview } } },
      });
      const result = await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        comments: [{ path: "src/foo.ts", line: 11, body: "x" }],
      });
      expect(result.diffCoverage).toMatchObject({ percent: 100, unreadFiles: [] });
    });

    it("omits the field when the run tracked no diff", async () => {
      const createReview = vi.fn().mockResolvedValue(reviewResponse(82));
      const ctx = makeCtx({
        toolState: snapshotState(),
        octokit: { rest: { pulls: { createReview } } },
      });
      const result = await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        comments: [{ path: "src/foo.ts", line: 11, body: "x" }],
      });
      expect(result.diffCoverage).toBeUndefined();
    });

    // the contributor is owed findings, not our telemetry
    it("keeps the coverage number out of the posted review body", async () => {
      const createReview = vi.fn().mockResolvedValue({ data: { id: 83 } });
      const submitReview = vi.fn().mockResolvedValue(reviewResponse(83));
      const ctx = makeCtx({
        toolState: snapshotState({ diffCoverage: coverageState([{ startLine: 1, endLine: 5 }]) }),
        octokit: { rest: { pulls: { createReview, submitReview } } },
      });
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        body: "> ℹ️ One note on the new helper; the rest looks fine to me.",
        comments: [{ path: "src/foo.ts", line: 11, body: "x" }],
      });
      const posted = submitReview.mock.calls[0]?.[0] as { body: string };
      expect(posted.body).not.toMatch(/coverage/i);
      expect(posted.body).not.toContain("50%");
    });
  });

  // the recovery path for the most common anchor failure: the agent reports the
  // line it read in the file, not the line the diff numbers. without this the
  // finding is correct, well-described, and thrown away over arithmetic.
  describe("re-anchoring against the reviewed file", () => {
    // re-anchoring also requires the snippet to be unique in the whole file at
    // the reviewed commit, which `resolveRepoRoot` finds through GITHUB_WORKSPACE
    let workspace: string;
    const writeFoo = (extra: string[]) =>
      writeFileSync(
        join(workspace, "src/foo.ts"),
        [
          ...Array.from({ length: 9 }, (_, i) => `line ${i + 1}`),
          "ctx",
          "new",
          "new2",
          ...extra,
        ].join("\n"),
      );
    beforeAll(() => {
      workspace = mkdtempSync(join(tmpdir(), "review-anchor-"));
      mkdirSync(join(workspace, "src"));
      vi.stubEnv("GITHUB_WORKSPACE", workspace);
    });
    afterAll(() => {
      vi.unstubAllEnvs();
      rmSync(workspace, { recursive: true, force: true });
    });

    it("re-anchors a comment whose line misses the diff using existing_code", async () => {
      writeFoo([]);
      const createReview = vi.fn().mockResolvedValue(reviewResponse(61));
      const ctx = makeCtx({
        toolState: snapshotState(),
        octokit: { rest: { pulls: { createReview } } },
      });

      const result = await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        comments: [{ path: "src/foo.ts", line: 99, body: "x", existing_code: "new2" }],
      });

      expect(result.droppedComments).toBeUndefined();
      const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
      expect(sent.comments).toHaveLength(1);
      // "new2" is the added line at new-side 12
      expect(sent.comments[0]?.line).toBe(12);
    });

    it("drops rather than re-anchors a snippet the file repeats outside the diff", async () => {
      writeFoo(["other", "new2"]);
      const createReview = vi.fn().mockResolvedValue({ data: { id: 63 } });
      const submitReview = vi.fn().mockResolvedValue(reviewResponse(63));
      const ctx = makeCtx({
        toolState: snapshotState(),
        octokit: { rest: { pulls: { createReview, submitReview } } },
      });

      const result = await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        comments: [{ path: "src/foo.ts", line: 14, body: "x", existing_code: "new2" }],
      });

      expect(result.droppedComments).toHaveLength(1);
    });
  });

  it("still drops a missed anchor whose existing_code is not in the diff", async () => {
    const createReview = vi.fn().mockResolvedValue({ data: { id: 62 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(62));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview, submitReview } } },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      comments: [{ path: "src/foo.ts", line: 99, body: "x", existing_code: "nowhere" }],
    });

    expect(result.droppedComments).toHaveLength(1);
    expect(createReview.mock.calls[0]?.[0]).toMatchObject({ comments: [] });
  });

  it("withholds an inline comment that duplicates an open review thread", async () => {
    // one unresolved ArkWarden thread already anchored at src/foo.ts:11 RIGHT
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isResolved: false,
                isOutdated: false,
                path: "src/foo.ts",
                line: 11,
                startLine: null,
                diffSide: "RIGHT",
                comments: { nodes: [{ author: { login: "arkwarden[bot]", __typename: "Bot" } }] },
              },
            ],
          },
        },
      },
    }));
    const createReview = vi.fn().mockResolvedValue({ data: { id: 63 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(63));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        graphql,
        rest: {
          pulls: {
            createReview,
            submitReview,
            // the PR has not moved since checkout, so the open threads' line
            // numbers and these anchors are numbered against the same tree
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      // the caller names the head it reviewed — the commit_id path must dedup too
      commit_id: "sha1",
      body: "> ℹ️ One new issue on the latest commit; the rest was already raised.",
      comments: [
        { path: "src/foo.ts", line: 11, body: "restates the open thread" },
        { path: "src/foo.ts", line: 12, body: "genuinely new" },
      ],
    });

    expect(result).toMatchObject({ success: true, reviewId: 63 });
    expect(result.duplicateComments).toHaveLength(1);
    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
    expect(sent.comments.map((c) => c.line)).toEqual([12]);
    // withheld, never silently deleted
    const submitted = submitReview.mock.calls[0]?.[0] as { body: string };
    expect(submitted.body).toContain("1 inline comment(s) withheld as duplicates");
  });

  it("still posts the review when the open-threads query fails", async () => {
    // The approval gate treats this same failure as fatal and must; losing a
    // whole review to a transient 502 on the dedup read is the opposite trade.
    const graphql = vi.fn(async () => {
      throw Object.assign(new Error("Bad gateway"), { status: 502 });
    });
    const createReview = vi.fn().mockResolvedValue(reviewResponse(65));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        graphql,
        rest: {
          pulls: {
            createReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      comments: [{ path: "src/foo.ts", line: 11, body: "worth posting" }],
    });

    expect(result).toMatchObject({ success: true, reviewId: 65 });
    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
    expect(sent.comments.map((c) => c.line)).toEqual([11]);
    expect(result.duplicateComments).toBeUndefined();
    // the dedup read really was attempted — without a readable head the gate
    // stands down before querying, and this test would prove nothing
    expect(graphql).toHaveBeenCalled();
  });

  it("submits a no-new-findings review rather than posting the withheld list alone", async () => {
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isResolved: false,
                isOutdated: false,
                path: "src/foo.ts",
                line: 11,
                startLine: null,
                diffSide: "RIGHT",
                comments: { nodes: [{ author: { login: "arkwarden[bot]", __typename: "Bot" } }] },
              },
            ],
          },
        },
      },
    }));
    const createReview = vi.fn().mockResolvedValue({ data: { id: 63 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(63));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        graphql,
        rest: {
          pulls: {
            createReview,
            submitReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      comments: [{ path: "src/foo.ts", line: 11, body: "restates the open thread" }],
    });

    // It SUBMITS. Skipping would leave toolState.review unset, and the
    // unsubmitted-review gate would read that as "this Review produced
    // nothing" — nudging until the retry budget runs out, failing the run and
    // deleting the progress comment, so the PR ends up with nothing at all.
    expect(result).toMatchObject({ success: true, reviewId: 63 });
    expect(result.duplicateComments).toHaveLength(1);
    const posted = submitReview.mock.calls[0]?.[0] as { body: string };
    expect(posted.body).toContain("No new issues");
    expect(posted.body).toContain("already open on this PR");
    // and no inline comment is repeated
    expect(createReview.mock.calls[0]?.[0]).toMatchObject({ comments: [] });
  });

  it("stands dedup down when new commits landed since checkout", async () => {
    // an open thread's line is numbered against the PR's CURRENT head; these
    // comments are anchored at checkoutSha, so after a push the same number is
    // a different line and withholding would suppress a real finding
    // returns a page with one matching open thread: dedup WOULD withhold the
    // comment if it ran at all
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isResolved: false,
                isOutdated: false,
                path: "src/foo.ts",
                line: 11,
                startLine: null,
                diffSide: "RIGHT",
                comments: { nodes: [{ author: { login: "arkwarden[bot]", __typename: "Bot" } }] },
              },
            ],
          },
        },
      },
    }));
    const createReview = vi.fn().mockResolvedValue(reviewResponse(66));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        graphql,
        rest: {
          pulls: {
            createReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha-moved")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      comments: [{ path: "src/foo.ts", line: 11, body: "worth posting" }],
    });

    // the finding posts rather than being withheld against line numbers that no
    // longer mean the same thing
    expect(result.duplicateComments).toBeUndefined();
    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
    expect(sent.comments.map((c) => c.line)).toEqual([11]);
  });

  it("posts the most severe comments inline up to review_comment_limit and lists the rest in the body", async () => {
    const createReview = vi.fn().mockResolvedValue(reviewResponse(67));
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(67));
    const ctx = makeCtx({
      payload: { reviewCommentLimit: 2 },
      // the audit pre-flight has already nudged once, so the 🚨/⚠️ markers
      // reach the limit exactly as written
      toolState: snapshotState({ findingAuditNudged: true }),
      octokit: {
        rest: {
          pulls: {
            createReview,
            submitReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      body: "> ℹ️ three findings",
      comments: [
        { path: "src/foo.ts", line: 10, body: "ℹ️ a note on the context line" },
        { path: "src/foo.ts", line: 11, body: "🚨 the blocking one" },
        { path: "src/foo.ts", line: 12, body: "⚠️ the warning" },
      ],
    });

    // 🚨 and ⚠️ stay inline, in the order the reviewer wrote them
    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
    expect(sent.comments.map((c) => c.line)).toEqual([11, 12]);
    // the folded one is listed, not lost
    const bodies = JSON.stringify([createReview.mock.calls, submitReview.mock.calls]);
    expect(bodies).toContain("posts at most 2 inline comments");
    expect(bodies).toContain("src/foo.ts:10");
    expect(bodies).toContain("a note on the context line");
  });

  it("posts every comment when review_comment_limit is 0", async () => {
    const createReview = vi.fn().mockResolvedValue(reviewResponse(68));
    const ctx = makeCtx({
      payload: { reviewCommentLimit: 0 },
      toolState: snapshotState(),
      octokit: {
        rest: {
          pulls: {
            createReview,
            submitReview: vi.fn().mockResolvedValue(reviewResponse(68)),
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      body: "> ℹ️ three findings",
      comments: [
        { path: "src/foo.ts", line: 10, body: "ℹ️ one" },
        { path: "src/foo.ts", line: 11, body: "ℹ️ two" },
        { path: "src/foo.ts", line: 12, body: "ℹ️ three" },
      ],
    });

    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
    expect(sent.comments.map((c) => c.line)).toEqual([10, 11, 12]);
  });

  it("stands dedup down when the caller's commit_id is not the PR head", async () => {
    // the checkout is current, but the review is SUBMITTED at an older commit
    // (e.g. the event payload's head_sha from before a push), so its comments
    // are numbered against a different tree than the open threads
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isResolved: false,
                isOutdated: false,
                path: "src/foo.ts",
                line: 11,
                startLine: null,
                diffSide: "RIGHT",
                comments: { nodes: [{ author: { login: "arkwarden[bot]", __typename: "Bot" } }] },
              },
            ],
          },
        },
      },
    }));
    const createReview = vi.fn().mockResolvedValue(reviewResponse(67));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        graphql,
        rest: {
          pulls: {
            createReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      comments: [{ path: "src/foo.ts", line: 11, body: "worth posting" }],
    });

    expect(result.duplicateComments).toBeUndefined();
    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
    expect(sent.comments.map((c) => c.line)).toEqual([11]);
  });

  it("does not treat an outdated open thread as a duplicate anchor", async () => {
    // GitHub nulls `line` on an outdated thread — there is no span to compare,
    // and guessing would suppress a live finding.
    const graphql = vi.fn(async () => ({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isResolved: false,
                isOutdated: true,
                path: "src/foo.ts",
                line: null,
                startLine: null,
                diffSide: "RIGHT",
                comments: { nodes: [{ author: { login: "arkwarden[bot]", __typename: "Bot" } }] },
              },
            ],
          },
        },
      },
    }));
    const createReview = vi.fn().mockResolvedValue(reviewResponse(64));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        graphql,
        rest: {
          pulls: {
            createReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      comments: [{ path: "src/foo.ts", line: 11, body: "still worth posting" }],
    });

    expect(result.duplicateComments).toBeUndefined();
    expect(graphql).toHaveBeenCalled();
    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ line: number }> };
    expect(sent.comments.map((c) => c.line)).toEqual([11]);
  });

  // Redaction on the PUBLIC artifact. `redact.test.ts` proves the matcher works;
  // nothing proved this tool invokes it. A review body and its inline comments are
  // durable and world-readable, and both are agent output quoting a repo we do not
  // trust — the exact place a secret echoed out of hostile content lands.
  it("scrubs secrets from the review summary AND each inline comment (LLM02)", async () => {
    const TOKEN = "ghs_0123456789abcdefABCDEF";
    // The summary body and the inline comments travel on DIFFERENT API calls —
    // createReview carries the comments, submitReview carries the body — so each
    // needs its own redaction and each is asserted separately.
    const createReview = vi.fn().mockResolvedValue(reviewResponse(77));
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(77));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview, submitReview } } },
    });

    await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      event: "COMMENT",
      body: `overall: the token ${TOKEN} is committed`,
      comments: [{ path: "src/foo.ts", line: 12, body: `here: ${TOKEN}` }],
    });

    const summary = submitReview.mock.calls[0]?.[0] as { body: string };
    expect(summary.body).not.toContain(TOKEN);
    expect(summary.body).toContain("ghs_***");

    const inline = createReview.mock.calls[0]?.[0] as { comments: Array<{ body: string }> };
    expect(inline.comments[0]?.body).not.toContain(TOKEN);
    expect(inline.comments[0]?.body).toContain("ghs_***");
  });

  it("scrubs a secret smuggled inside a ```suggestion block", async () => {
    // The suggestion is appended to the comment body AFTER the agent's text, so a
    // redaction applied to the wrong half would miss it — and a suggestion is the
    // one part of a review a human can apply with a single click.
    const TOKEN = "ghs_0123456789abcdefABCDEF";
    const createReview = vi.fn().mockResolvedValue(reviewResponse(78));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview } } },
    });

    await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      comments: [{ path: "src/foo.ts", line: 12, suggestion: `token = "${TOKEN}"`, body: "fix" }],
    });

    const sent = createReview.mock.calls[0]?.[0] as { comments: Array<{ body: string }> };
    expect(sent.comments[0]?.body).not.toContain(TOKEN);
  });

  it("submits a comments-only review, rendering suggestions and multi-line ranges", async () => {
    const createReview = vi.fn().mockResolvedValue(reviewResponse(42));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview } } },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      comments: [
        {
          path: "src/foo.ts",
          line: 12,
          start_line: 11,
          suggestion: "  fixed();",
          body: "tidy",
        },
      ],
    });

    expect(result).toMatchObject({
      success: true,
      reviewId: 42,
      state: "COMMENTED",
    });
    expect(result.droppedComments).toBeUndefined();
    expect(ctx.toolState.review).toEqual({
      id: 42,
      nodeId: "node-42",
      reviewedSha: "sha1",
    });
    expect(ctx.toolState.wasUpdated).toBe(true);

    expect(createReview).toHaveBeenCalledTimes(1);
    const sent = createReview.mock.calls[0]?.[0] as {
      event: string;
      commit_id: string;
      comments: Array<Record<string, unknown>>;
    };
    expect(sent.event).toBe("COMMENT");
    expect(sent.commit_id).toBe(FULL_SHA);
    expect(sent.comments[0]).toMatchObject({
      path: "src/foo.ts",
      line: 12,
      start_line: 11,
      side: "RIGHT",
      start_side: "RIGHT",
    });
    expect(String(sent.comments[0]?.body)).toContain("tidy\n\n```suggestion\n  fixed();\n```");
  });

  it("submits a body review via pending+submit, appending the Fix-it footer", async () => {
    const createReview = vi.fn().mockResolvedValue({ data: { id: 7 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(7));
    const pulls = {
      createReview,
      submitReview,
      get: vi.fn().mockResolvedValue(trustedPr("sha1")),
    };
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls } },
    });

    // the Fix footer needs a backend to dispatch the run
    vi.stubEnv("API_URL", "https://api.arkwarden.io");
    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      body: "> ℹ️ Found two issues.",
    }).finally(() => vi.stubEnv("API_URL", ""));

    expect(result).toMatchObject({ success: true, reviewId: 7 });
    // pending draft created WITHOUT the event…
    expect(createReview.mock.calls[0]?.[0]).not.toHaveProperty("event");
    // …then submitted with it, body + footer affordance included.
    const submitted = submitReview.mock.calls[0]?.[0] as {
      event: string;
      body: string;
    };
    expect(submitted.event).toBe("COMMENT");
    expect(submitted.body).toContain("Found two issues.");
    expect(submitted.body).toContain("Fix it ➔");
  });

  it("downgrades APPROVE to COMMENT when prApproveEnabled is off (no Fix footer)", async () => {
    const createReview = vi.fn().mockResolvedValue({ data: { id: 8 } });
    const submitReview = vi.fn().mockResolvedValue(reviewResponse(8));
    const ctx = makeCtx({
      prApproveEnabled: false,
      toolState: snapshotState(),
      octokit: {
        rest: {
          pulls: {
            createReview,
            submitReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      body: "> ℹ️ nits follow",
      approved: true,
    });

    const submitted = submitReview.mock.calls[0]?.[0] as {
      event: string;
      body: string;
    };
    expect(submitted.event).toBe("COMMENT");
    // approving reviews suppress Fix buttons even after the downgrade.
    expect(submitted.body).not.toContain("Fix it ➔");
  });

  describe("binding verdicts are judged on the pull request itself", () => {
    const submit = async (
      pr: ReturnType<typeof trustedPr>,
      input: Record<string, unknown> = {},
      permission: () => Promise<unknown> = () => Promise.reject(new Error("no permission lookup")),
      state: Record<string, unknown> = {},
    ) => {
      const createReview = vi.fn().mockResolvedValue({ data: { id: 9 } });
      const submitReview = vi.fn().mockResolvedValue(reviewResponse(9));
      const ctx = makeCtx({
        payload: { event: { trigger: "unknown", issue_number: 5 } },
        toolState: snapshotState(state),
        octokit: {
          rest: {
            pulls: { createReview, submitReview, get: vi.fn().mockResolvedValue(pr) },
            repos: { getCollaboratorPermissionLevel: vi.fn(permission) },
          },
        },
      });
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        body: "> ℹ️ looks fine",
        ...input,
      });
      return (submitReview.mock.calls[0]?.[0] ?? createReview.mock.calls[0]?.[0]) as {
        event: string;
      };
    };

    it("approves a pull request from this repository by its owner", async () => {
      expect((await submit(trustedPr(FULL_SHA), { approved: true })).event).toBe("APPROVE");
      expect((await submit(trustedPr(FULL_SHA), { request_changes: true })).event).toBe(
        "REQUEST_CHANGES",
      );
    });

    it("posts a comment, not a verdict, once the run has read text from someone without write access", async () => {
      const state = { untrustedTextReason: "this run read a comment written by @mallory" };
      const none = () => Promise.reject(new Error("no permission lookup"));
      expect((await submit(trustedPr(FULL_SHA), { approved: true }, none, state)).event).toBe(
        "COMMENT",
      );
      expect(
        (await submit(trustedPr(FULL_SHA), { request_changes: true }, none, state)).event,
      ).toBe("COMMENT");
    });

    it("posts a comment, not an approval, when the Cloud policy did not reach the run", async () => {
      const state = { scanSession: { policyRules: null } };
      const none = () => Promise.reject(new Error("no permission lookup"));
      expect((await submit(trustedPr(FULL_SHA), { approved: true }, none, state)).event).toBe(
        "COMMENT",
      );
      // a blocking verdict stays: it can only hold a merge back
      expect(
        (await submit(trustedPr(FULL_SHA), { request_changes: true }, none, state)).event,
      ).toBe("REQUEST_CHANGES");
    });

    it("still approves when the policy rules were delivered", async () => {
      const state = { scanSession: { policyRules: [] } };
      const none = () => Promise.reject(new Error("no permission lookup"));
      expect((await submit(trustedPr(FULL_SHA), { approved: true }, none, state)).event).toBe(
        "APPROVE",
      );
    });

    it.each(["MEMBER", "COLLABORATOR"])(
      "lets a %s's pull request through once the API confirms write access",
      async (association) => {
        const pr = trustedPr(FULL_SHA, { author_association: association });
        for (const role of ["admin", "maintain", "write"]) {
          const permission = async () => ({ data: { role_name: role, permission: role } });
          expect((await submit(pr, { approved: true }, permission)).event).toBe("APPROVE");
        }
      },
    );

    it("reads a custom role by the base permission it builds on, as the apply and trigger checks do", async () => {
      const pr = trustedPr(FULL_SHA, { author_association: "COLLABORATOR" });
      const custom = (permission: string) => async () => ({
        data: { role_name: "release-manager", permission },
      });
      expect((await submit(pr, { approved: true }, custom("write"))).event).toBe("APPROVE");
      // an unknown base is not write access
      expect((await submit(pr, { approved: true }, custom("none"))).event).toBe("COMMENT");
    });

    it.each(["MEMBER", "COLLABORATOR"])(
      "posts a comment on a %s's pull request when the API says read or triage",
      async (association) => {
        const pr = trustedPr(FULL_SHA, { author_association: association });
        for (const role of ["read", "triage", "none"]) {
          const permission = async () => ({ data: { role_name: role, permission: role } });
          expect((await submit(pr, { approved: true }, permission)).event).toBe("COMMENT");
          expect((await submit(pr, { request_changes: true }, permission)).event).toBe("COMMENT");
        }
      },
    );

    it("posts a comment on a member's pull request when the permission cannot be read", async () => {
      const pr = trustedPr(FULL_SHA, { author_association: "MEMBER" });
      expect((await submit(pr, { approved: true })).event).toBe("COMMENT");
    });

    it("posts a comment instead on a pull request from a fork", async () => {
      const fork = trustedPr(FULL_SHA, {
        head: { sha: FULL_SHA, repo: { full_name: "mallory/repo" } },
      });
      expect((await submit(fork, { approved: true })).event).toBe("COMMENT");
      expect((await submit(fork, { request_changes: true })).event).toBe("COMMENT");
    });

    it("posts a comment instead when the fork's repository is gone", async () => {
      const gone = trustedPr(FULL_SHA, { head: { sha: FULL_SHA, repo: null } });
      expect((await submit(gone, { approved: true })).event).toBe("COMMENT");
    });

    it.each(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE", undefined])(
      "posts a comment instead on a pull request by author_association %s",
      async (association) => {
        const pr = trustedPr(FULL_SHA, { author_association: association });
        expect((await submit(pr, { approved: true })).event).toBe("COMMENT");
      },
    );

    it("posts a comment instead when the pull request cannot be read", async () => {
      const createReview = vi.fn().mockResolvedValue({ data: { id: 9 } });
      const submitReview = vi.fn().mockResolvedValue(reviewResponse(9));
      const ctx = makeCtx({
        toolState: snapshotState(),
        octokit: {
          rest: {
            pulls: {
              createReview,
              submitReview,
              get: vi.fn().mockRejectedValue(new Error("boom")),
            },
          },
        },
      });
      await runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        body: "> ℹ️ looks fine",
        approved: true,
      });
      expect((submitReview.mock.calls[0]?.[0] as { event: string } | undefined)?.event).toBe(
        "COMMENT",
      );
    });

    it("refuses a binding verdict on a pull request other than the one the run is bound to", async () => {
      const createReview = vi.fn();
      const ctx = makeCtx({
        payload: { event: { trigger: "unknown", issue_number: 5 } },
        toolState: { createdTargets: new Set([9]) },
        octokit: {
          rest: { pulls: { createReview, get: vi.fn().mockResolvedValue(trustedPr(FULL_SHA)) } },
        },
      });
      await expect(
        runTool(CreatePullRequestReviewTool(ctx), { pull_number: 9, body: "ok", approved: true }),
      ).rejects.toThrow(/bound to #5; refusing to submit a binding review/);
      expect(createReview).not.toHaveBeenCalled();
    });

    describe("in a run bound to no pull request (pull_request_target, a review event, a dispatch)", () => {
      const submitUnbound = async (
        createdTargets: number[],
        verdict: Record<string, unknown> = { approved: true },
      ) => {
        const createReview = vi.fn().mockResolvedValue({ data: { id: 9 } });
        const submitReview = vi.fn().mockResolvedValue(reviewResponse(9));
        const ctx = makeCtx({
          payload: { event: { trigger: "unknown" } },
          toolState: { ...snapshotState(), createdTargets: new Set(createdTargets) },
          octokit: {
            rest: {
              pulls: {
                createReview,
                submitReview,
                get: vi.fn().mockResolvedValue(trustedPr(FULL_SHA)),
              },
            },
          },
        });
        await runTool(CreatePullRequestReviewTool(ctx), {
          pull_number: 5,
          commit_id: FULL_SHA,
          body: "> ℹ️ looks fine",
          ...verdict,
        });
        return (submitReview.mock.calls[0]?.[0] ?? createReview.mock.calls[0]?.[0]) as {
          event: string;
        };
      };

      it("gives no binding verdict, even on a collaborator's pull request from this repository", async () => {
        expect((await submitUnbound([])).event).toBe("COMMENT");
        expect((await submitUnbound([], { request_changes: true })).event).toBe("COMMENT");
      });

      it("never gives a verdict on a pull request the run opened, whoever the token reads as", async () => {
        expect((await submitUnbound([5])).event).toBe("COMMENT");
      });
    });
  });

  it("cleans up the pending draft when the submit step fails", async () => {
    const createReview = vi.fn().mockResolvedValue({ data: { id: 7 } });
    const submitErr = octokitErr(500, "submit exploded");
    const submitReview = vi.fn().mockRejectedValue(submitErr);
    const deletePendingReview = vi.fn().mockResolvedValue({});
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        rest: {
          pulls: {
            createReview,
            submitReview,
            deletePendingReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha1")),
          },
        },
      },
    });

    await expect(
      runTool(CreatePullRequestReviewTool(ctx), { pull_number: 5, body: "> ℹ️ B" }),
    ).rejects.toBe(submitErr);
    expect(deletePendingReview).toHaveBeenCalledWith(expect.objectContaining({ review_id: 7 }));
  });

  it("reports new commits pushed mid-review WITHOUT advancing the checkout sha, and dedupes a re-submit that skips checkout_pr", async () => {
    const createReview = vi.fn().mockResolvedValue(reviewResponse(43));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: {
        rest: {
          pulls: {
            createReview,
            get: vi.fn().mockResolvedValue(trustedPr("sha2")),
          },
        },
      },
    });

    const result = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      comments: [{ path: "src/foo.ts", line: 12, body: "x" }],
    });

    expect(result).toMatchObject({ success: true, reviewId: 43 });
    expect(result.newCommits).toMatchObject({ from: "sha1", to: "sha2" });
    expect(ctx.toolState.beforeSha).toBe("sha1");
    // checkoutSha stays at the analyzed sha — only a real checkout_pr advances
    // it. this keeps reviewedSha === checkoutSha so an immediate re-submit that
    // skips checkout_pr can't post a second review against an un-refetched diff.
    expect(ctx.toolState.checkoutSha).toBe("sha1");
    // the review anchors to the sha the agent actually analyzed.
    expect(createReview.mock.calls[0]?.[0]).toMatchObject({
      commit_id: "sha1",
    });

    // re-submitting without calling checkout_pr first is deduped, not posted.
    const second = await runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      comments: [{ path: "src/foo.ts", line: 12, body: "x" }],
    });
    expect(second).toMatchObject({
      success: true,
      skipped: true,
      reviewId: 43,
    });
    expect(createReview).toHaveBeenCalledTimes(1);
  });

  it("enriches a non-transient 422 with the affected comments and GitHub's message", async () => {
    const createReview = vi.fn().mockRejectedValue(octokitErr(422, "Validation Failed: line"));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview } } },
    });

    await expect(
      runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        comments: [{ path: "src/foo.ts", line: 12, body: "x" }],
      }),
    ).rejects.toThrow(/Affected comments: src\/foo\.ts:12 \(RIGHT\).*Validation Failed: line/s);
  });

  it("records a submission that failed without a verdict, with the marker it carried", async () => {
    const createReview = vi.fn().mockRejectedValue(octokitErr(502, "Bad Gateway"));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview } } },
    });

    await expect(
      runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 5,
        commit_id: FULL_SHA,
        comments: [{ path: "src/foo.ts", line: 12, body: "x" }],
      }),
    ).rejects.toThrow();

    const failure = ctx.toolState.reviewSubmitFailure;
    expect(failure).toMatchObject({ pullNumber: 5, commitId: FULL_SHA, commentCount: 1 });
    // the no-body path still names itself, in a hidden body, with the engine's footer divider
    const sent = createReview.mock.calls[0]?.[0] as { body?: string };
    expect(sent.body).toContain(`ARKWARDEN_REVIEW_SUBMISSION:${failure?.nonce}`);
    expect(sent.body).toContain("ARKWARDEN_DIVIDER");
  });

  it("records a network failure with no status, but never a 4xx that was refused", async () => {
    for (const [err, recorded] of [
      [new Error("socket hang up"), true],
      [octokitErr(500, "Server Error"), true],
      [octokitErr(422, "Validation Failed: line"), false],
      [octokitErr(403, "Forbidden"), false],
      [octokitErr(404, "Not Found"), false],
    ] as const) {
      const createReview = vi.fn().mockRejectedValue(err);
      const ctx = makeCtx({
        toolState: snapshotState(),
        octokit: { rest: { pulls: { createReview } } },
      });
      await expect(
        runTool(CreatePullRequestReviewTool(ctx), {
          pull_number: 5,
          commit_id: FULL_SHA,
          comments: [{ path: "src/foo.ts", line: 12, body: "x" }],
        }),
      ).rejects.toThrow();
      expect(ctx.toolState.reviewSubmitFailure !== undefined).toBe(recorded);
    }
  });

  it("retries GitHub's transient 422 in-tool and surfaces dedicated guidance after exhaustion", async () => {
    vi.useFakeTimers();
    const createReview = vi.fn().mockImplementation(() => Promise.reject(TRANSIENT_422()));
    const ctx = makeCtx({
      toolState: snapshotState(),
      octokit: { rest: { pulls: { createReview } } },
    });

    const pending = runTool(CreatePullRequestReviewTool(ctx), {
      pull_number: 5,
      commit_id: FULL_SHA,
      comments: [{ path: "src/foo.ts", line: 12, body: "x" }],
    }).then(
      () => {
        throw new Error("expected the tool to throw");
      },
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await pending;

    expect(String(err)).toMatch(/transient 422 "internal error".*after 3 attempts/s);
    expect(String(err)).toMatch(/Do NOT modify or drop inline comments/);
    expect(createReview).toHaveBeenCalledTimes(3);
    // explicit headroom: this fake-timer test drives three jittered backoffs and,
    // under the full suite's parallel worker load, the orchestration can brush past
    // the 5s default real-time timeout even though the fake clock advances instantly.
  }, 30_000);

  it("nudges once about unread diff TOC regions, then lets the retry through", async () => {
    const createReview = vi.fn().mockResolvedValue(reviewResponse(50));
    const ctx = makeCtx({
      toolState: snapshotState({
        diffCoverage: {
          diffPath: "/tmp/pr.diff",
          totalLines: 10,
          tocEntries: [{ filename: "src/foo.ts", startLine: 1, endLine: 10 }],
          coveredRanges: [],
          coveragePreflightRan: false,
        },
      }),
      octokit: { rest: { pulls: { createReview } } },
    });
    const params = {
      pull_number: 5,
      commit_id: FULL_SHA,
      comments: [{ path: "src/foo.ts", line: 12, body: "x" }],
    };

    await expect(runTool(CreatePullRequestReviewTool(ctx), params)).rejects.toThrow(
      /diff coverage pre-flight.*src\/foo\.ts \(10 lines, 1-10\)/s,
    );
    // one-time nudge: the same call goes through on retry.
    const result = await runTool(CreatePullRequestReviewTool(ctx), params);
    expect(result).toMatchObject({ success: true, reviewId: 50 });
  });

  it("refuses to submit/approve a review on a PR outside the run's scope", async () => {
    const createReview = vi.fn();
    const ctx = makeCtx({
      payload: {
        event: { trigger: "pull_request_opened", is_pr: true, issue_number: 5 },
      },
      toolState: { createdTargets: new Set<number>() },
      octokit: { rest: { pulls: { createReview } } },
    });

    await expect(
      runTool(CreatePullRequestReviewTool(ctx), {
        pull_number: 6,
        approved: true,
        body: "> ✅ lgtm",
      }),
    ).rejects.toThrow(/scoped to #5; refusing to submit a review on #6/);
    // the guard fires before any GitHub call — no review is ever created.
    expect(createReview).not.toHaveBeenCalled();
  });
});

describe("isDegenerateReviewBody (upstream #1057)", () => {
  // every one of these was posted to a real public PR by a model probing the
  // tool after ~15 failed submissions. a review cannot be retracted.
  it.each([
    "test",
    "test body",
    "placeholder",
    "foo",
    "Simple review body",
    "test retry placeholder",
  ])("rejects the placeholder body %j", (body) => {
    expect(isDegenerateReviewBody(body)).toBe(true);
  });

  // a verdict marker is proof of a real review regardless of length.
  it.each([
    "> ✅ No new issues found.",
    "> ℹ️ Minor suggestions inline.",
    "> [!IMPORTANT]\n> Pin the provider version.",
    "> [!CAUTION]\n> This destroys state.",
  ])("accepts the marked body %j", (body) => {
    expect(isDegenerateReviewBody(body)).toBe(false);
  });

  // the floor is 20 because GPT emits this bare, with no marker — a higher
  // floor refuses real reviews.
  it("accepts an unmarked 20-char verdict", () => {
    expect(isDegenerateReviewBody("No new issues found.")).toBe(false);
  });

  // the placeholder-wording scan only runs on SHORT bodies, so a real review
  // about a test file is never at risk.
  it("accepts a long review that happens to discuss tests", () => {
    expect(
      isDegenerateReviewBody(
        "The new test for the aws_s3_bucket split does not assert the moved block, so a regression there would pass silently.",
      ),
    ).toBe(false);
  });
});

describe("isAmbiguousSubmitFailure", () => {
  it("is true for no status, a timeout and a 5xx, false for any other 4xx", () => {
    expect(isAmbiguousSubmitFailure(new Error("fetch failed"))).toBe(true);
    expect(isAmbiguousSubmitFailure(octokitErr(408, "Request Timeout"))).toBe(true);
    expect(isAmbiguousSubmitFailure(octokitErr(503, "Unavailable"))).toBe(true);
    expect(isAmbiguousSubmitFailure(octokitErr(422, "Validation Failed"))).toBe(false);
    expect(isAmbiguousSubmitFailure(octokitErr(401, "Bad credentials"))).toBe(false);
  });
});

describe("adoptLandedReview", () => {
  const nonce = "deadbeefcafe";
  const marker = `<!-- ARKWARDEN_REVIEW_SUBMISSION:${nonce} -->`;
  const body = `findings\n\n<!-- ARKWARDEN_DIVIDER_DO_NOT_REMOVE_PLZ -->\n<sup>x</sup>${marker}`;
  const review = (over: Record<string, unknown> = {}) => ({
    id: 77,
    node_id: "PRR_77",
    state: "COMMENTED",
    commit_id: "abc123",
    body,
    user: { login: "arkwarden[bot]", type: "Bot" },
    ...over,
  });
  const ctxWith = (
    reviews: unknown[] | Error,
    over: { toolState?: Record<string, unknown>; comments?: number } = {},
  ) => {
    const paginate = vi.fn(async (fn: unknown) => {
      if (fn === listCommentsForReview)
        return Array.from({ length: over.comments ?? 0 }, () => ({}));
      if (reviews instanceof Error) throw reviews;
      return reviews;
    });
    const listReviews = vi.fn();
    const listCommentsForReview = vi.fn();
    const ctx = makeCtx({
      toolState: {
        checkoutSha: "abc123",
        reviewSubmitFailure: { pullNumber: 5, commitId: "abc123", nonce, commentCount: 0 },
        ...over.toolState,
      },
      octokit: { paginate, rest: { pulls: { listReviews, listCommentsForReview } } },
    });
    return { ctx, paginate };
  };

  it("counts the review that carries this submission's marker", async () => {
    const { ctx } = ctxWith([review()]);
    await adoptLandedReview(ctx);
    expect(ctx.toolState.review).toEqual({ id: 77, nodeId: "PRR_77", reviewedSha: "abc123" });
    expect(ctx.toolState.reviewSubmitFailure).toBeUndefined();
  });

  it("does not count another review by the same bot, even on the same commit", async () => {
    const other = `findings\n\n<!-- ARKWARDEN_DIVIDER_DO_NOT_REMOVE_PLZ -->\n<!-- ARKWARDEN_REVIEW_SUBMISSION:0000 -->`;
    const { ctx } = ctxWith([
      review({ body: other }),
      review({ body: "an earlier review with no marker" }),
    ]);
    await adoptLandedReview(ctx);
    expect(ctx.toolState.review).toBeUndefined();
    expect(ctx.toolState.reviewSubmitFailure).toBeDefined();
  });

  it("does not count a marker pasted by someone else, a pending draft, a missing footer or another head", async () => {
    const { ctx } = ctxWith([
      review({ user: { login: "octocat", type: "User" } }),
      review({ user: { login: "dependabot[bot]", type: "Bot" } }),
      review({ state: "PENDING" }),
      review({ body: `no footer ${marker}` }),
      review({ commit_id: "def456" }),
    ]);
    await adoptLandedReview(ctx);
    expect(ctx.toolState.review).toBeUndefined();
  });

  it("requires the review to carry as many inline comments as were sent", async () => {
    const failure = { pullNumber: 5, commitId: "abc123", nonce, commentCount: 3 };
    const short = ctxWith([review()], { toolState: { reviewSubmitFailure: failure }, comments: 2 });
    await adoptLandedReview(short.ctx);
    expect(short.ctx.toolState.review).toBeUndefined();

    const whole = ctxWith([review()], {
      toolState: { reviewSubmitFailure: { ...failure } },
      comments: 3,
    });
    await adoptLandedReview(whole.ctx);
    expect(whole.ctx.toolState.review?.id).toBe(77);
  });

  it("does nothing, and lists nothing, when no submission failed or a review is already recorded", async () => {
    const none = ctxWith([review()], { toolState: { reviewSubmitFailure: undefined } });
    await adoptLandedReview(none.ctx);
    expect(none.paginate).not.toHaveBeenCalled();

    const recorded = ctxWith([review()], {
      toolState: { review: { id: 9, nodeId: "n", reviewedSha: undefined } },
    });
    await adoptLandedReview(recorded.ctx);
    expect(recorded.paginate).not.toHaveBeenCalled();
    expect(recorded.ctx.toolState.review?.id).toBe(9);
  });

  it("leaves the gate as it was when the listing fails", async () => {
    const { ctx } = ctxWith(new Error("503"));
    await adoptLandedReview(ctx);
    expect(ctx.toolState.review).toBeUndefined();
  });
});
