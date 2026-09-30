import type { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderCommentMarker } from "#app/mcp/reviewMarkers";
import { runApplyCommand } from "#app/phases/applySuggestions";
import type { PrCommentRunContext } from "#app/utils/github/prCommentEvent";

const HEAD = "a".repeat(40);
const COMMENT: PrCommentRunContext = {
  number: 39,
  commentId: 555,
  body: "@infraweaver apply",
  author: "dev",
  association: "MEMBER",
};
const FILE =
  'terraform {\r\n  required_providers {\r\n    aws = {\r\n      source  = "hashicorp/aws"\r\n      version = ">= 4.0"\r\n    }\r\n  }\r\n}\r\n';
const proven = renderCommentMarker({ kind: "finding", key: "k", proven: true });

function github(over: { role?: string; fork?: boolean; updateRef?: () => Promise<unknown> } = {}) {
  const calls = {
    createTree: vi.fn(async (_: unknown) => ({ data: { sha: "tree2" } })),
    createCommit: vi.fn(async (_: unknown) => ({ data: { sha: "c0ffee".padEnd(40, "0") } })),
    updateRef: vi.fn(over.updateRef ?? (async (_: unknown) => ({}))),
    reply: vi.fn(async (_: unknown) => ({})),
    comment: vi.fn(async (_: unknown) => ({})),
    react: vi.fn(async (_: unknown) => ({})),
    graphql: vi.fn(async (query: string, _vars?: unknown) =>
      query.includes("resolveReviewThread")
        ? {}
        : {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "T1",
                      isResolved: false,
                      comments: {
                        nodes: [
                          {
                            databaseId: 11,
                            body: `x ${proven}`,
                            author: { login: "github-actions[bot]", __typename: "Bot" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
    ),
  };
  const octokit = {
    graphql: calls.graphql,
    paginate: vi.fn(async () => [
      {
        id: 11,
        path: "versions.tf",
        body: `⚠️ pin\n\n\`\`\`suggestion\n      version = "~> 5.40"\n\`\`\`\n\n${proven}`,
        user: { login: "github-actions[bot]", type: "Bot" },
        original_commit_id: HEAD,
        side: "RIGHT",
        original_line: 5,
        original_start_line: null,
      },
    ]),
    rest: {
      repos: {
        getCollaboratorPermissionLevel: vi.fn(async () => ({
          data: { permission: "write", role_name: over.role ?? "write" },
        })),
        getContent: vi.fn(async () => ({
          data: { type: "file", content: Buffer.from(FILE).toString("base64") },
        })),
      },
      pulls: {
        get: vi.fn(async () => ({
          data: {
            state: "open",
            head: {
              sha: HEAD,
              ref: "pr/provider",
              repo: { full_name: over.fork ? "fork/r" : "o/r" },
            },
            base: { repo: { full_name: "o/r" } },
          },
        })),
        listReviewComments: vi.fn(),
        createReplyForReviewComment: calls.reply,
      },
      git: {
        getCommit: vi.fn(async () => ({ data: { tree: { sha: "tree1" } } })),
        getTree: vi.fn(async () => ({
          data: { tree: [{ path: "versions.tf", type: "blob", mode: "100644" }] },
        })),
        createTree: calls.createTree,
        createCommit: calls.createCommit,
        updateRef: calls.updateRef,
      },
      issues: { createComment: calls.comment },
      reactions: { createForIssueComment: calls.react },
    },
  } as unknown as Octokit;
  return { octokit, calls };
}

const run = (octokit: Octokit) => runApplyCommand({ octokit, owner: "o", name: "r" }, COMMENT);
const said = (calls: ReturnType<typeof github>["calls"]) =>
  (calls.comment.mock.calls[0]?.[0] as { body: string } | undefined)?.body ?? "";

describe("runApplyCommand", () => {
  beforeEach(() => vi.clearAllMocks());

  it("commits the proven fix in one commit on the head, closes its thread and reports", async () => {
    const { octokit, calls } = github();
    const outcome = await run(octokit);
    expect(outcome).toMatchObject({ kind: "applied", resolved: 1 });
    const tree = calls.createTree.mock.calls[0]?.[0] as {
      base_tree: string;
      tree: { path: string; mode: string; content: string }[];
    };
    expect(tree.base_tree).toBe("tree1");
    expect(tree.tree[0]?.content).toBe(FILE.replace('">= 4.0"', '"~> 5.40"'));
    expect(calls.createCommit.mock.calls[0]?.[0]).toMatchObject({ parents: [HEAD] });
    expect(calls.updateRef.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ ref: "heads/pr/provider", force: false }),
    );
    expect(calls.reply.mock.calls[0]?.[0]).toMatchObject({ comment_id: 11 });
    expect(calls.graphql).toHaveBeenCalledWith(expect.stringContaining("resolveReviewThread"), {
      threadId: "T1",
    });
    expect(said(calls)).toContain("Committed 1 proven fix in c0ffee0 and resolved its thread");
    expect(calls.react.mock.calls[0]?.[0]).toMatchObject({ comment_id: 555, content: "rocket" });
  });

  it("refuses a commenter who cannot push, and writes nothing", async () => {
    const { octokit, calls } = github({ role: "triage" });
    expect(await run(octokit)).toMatchObject({ kind: "refused" });
    expect(calls.createCommit).not.toHaveBeenCalled();
    expect(said(calls)).toContain("@dev cannot push to this repository");
    expect(calls.react.mock.calls[0]?.[0]).toMatchObject({ content: "confused" });
  });

  it("refuses a fork, whose branch is not this repository's to write", async () => {
    const { octokit, calls } = github({ fork: true });
    expect(await run(octokit)).toMatchObject({ kind: "refused" });
    expect(calls.createCommit).not.toHaveBeenCalled();
    expect(said(calls)).toContain("fork");
  });

  it("leaves the branch alone when it moved since the review", async () => {
    const { octokit, calls } = github({
      updateRef: async () => {
        throw Object.assign(new Error("Update is not a fast forward"), { status: 422 });
      },
    });
    expect(await run(octokit)).toEqual({ kind: "moved" });
    expect(calls.reply).not.toHaveBeenCalled();
    expect(said(calls)).toContain("the branch moved");
  });

  it("fails the run, and says so, when the API breaks", async () => {
    const { octokit, calls } = github({
      updateRef: async () => {
        throw Object.assign(new Error("boom"), { status: 500 });
      },
    });
    expect(await run(octokit)).toEqual({ kind: "failed", reason: "boom" });
    expect(said(calls)).toContain("Nothing on the branch changed");
  });
});
