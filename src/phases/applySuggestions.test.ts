import type { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PushPermission } from "#app/external";
import { renderCommentMarker } from "#app/mcp/reviewMarkers";
import { runApplyCommand } from "#app/phases/applySuggestions";
import { log } from "#app/utils/cli";
import type { PrCommentRunContext } from "#app/utils/github/prCommentEvent";

const HEAD = "a".repeat(40);
const COMMENT: PrCommentRunContext = {
  number: 39,
  commentId: 555,
  body: "@arkwarden apply",
  author: "dev",
  association: "MEMBER",
};
const FILE =
  'terraform {\r\n  required_providers {\r\n    aws = {\r\n      source  = "hashicorp/aws"\r\n      version = ">= 4.0"\r\n    }\r\n  }\r\n}\r\n';
const proven = renderCommentMarker({ kind: "finding", key: "k", proven: true });
const BOT = { login: "github-actions[bot]", type: "Bot" };
const TAIL =
  "The review runs again on the new commit. With the default `GITHUB_TOKEN`, GitHub may hold that run for approval (Actions tab) or not start it at all — then approve it, or push any change.";
const NOTHING =
  "No proven suggestion is waiting to be applied on this pull request's current commit.";

const DEFAULT_BRANCH_REFUSAL =
  "this pull request's branch is the default branch, which `@arkwarden apply` writes only under `push: enabled` — use **Commit suggestion** on each proven suggestion instead (it commits as you; a protected branch may refuse it)";

const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
const info = vi.spyOn(log, "info").mockImplementation(() => {});

/** A proven root suggestion on the PR head; `text` undefined means no suggestion block. */
const suggestion = (id: number, line: number, text: string | undefined, path = "versions.tf") => ({
  id,
  path,
  body:
    text === undefined
      ? `⚠️ pin\n\n${proven}`
      : `⚠️ pin\n\n\`\`\`suggestion\n${text}\n\`\`\`\n\n${proven}`,
  user: BOT,
  original_commit_id: HEAD,
  side: "RIGHT",
  original_line: line,
  original_start_line: null,
});

/** An open engine thread rooted at comment `id`; no `threadId` mimics a node without one. */
const thread = (id: number, threadId?: string) => ({
  ...(threadId ? { id: threadId } : {}),
  isResolved: false,
  comments: {
    nodes: [
      {
        databaseId: id,
        body: `x ${proven}`,
        author: { login: "github-actions[bot]", __typename: "Bot" },
      },
    ],
  },
});

const fileData = (text: string) => ({
  type: "file",
  content: Buffer.from(text).toString("base64"),
});

function github(
  over: {
    role?: string;
    fork?: boolean;
    updateRef?: () => Promise<unknown>;
    permission?: () => Promise<unknown>;
    pr?: Record<string, unknown>;
    comments?: unknown[];
    /** the pull request's files; by default the path of every comment, as modified */
    files?: { filename: string; status: string }[];
    threads?: unknown[];
    content?: unknown;
    tree?: unknown[];
    reply?: () => Promise<unknown>;
    resolve?: () => Promise<unknown>;
    comment?: () => Promise<unknown>;
  } = {},
) {
  const calls = {
    getPermission: vi.fn(
      over.permission ??
        (async (_: unknown) => ({
          data: { permission: "write", role_name: over.role ?? "write" },
        })),
    ),
    getPr: vi.fn(async (_: unknown) => ({
      data: {
        state: "open",
        head: {
          sha: HEAD,
          ref: "pr/provider",
          repo: { full_name: over.fork ? "fork/r" : "o/r" },
        },
        base: { repo: { full_name: "o/r", default_branch: "main" } },
        ...over.pr,
      },
    })),
    paginate: vi.fn(async (route: unknown, _params: unknown) => {
      const comments = over.comments ?? [suggestion(11, 5, '      version = "~> 5.40"')];
      if (route === listFiles) {
        return (
          over.files ??
          [...new Set((comments as { path: string }[]).map((c) => c.path))].map((filename) => ({
            filename,
            status: "modified",
          }))
        );
      }
      return comments;
    }),
    getContent: vi.fn(async (_: unknown) => ({ data: over.content ?? fileData(FILE) })),
    getBlob: vi.fn(async (_: unknown) => ({
      data: { content: Buffer.from(FILE).toString("base64") },
    })),
    getCommit: vi.fn(async (_: unknown) => ({ data: { tree: { sha: "tree1" } } })),
    getTree: vi.fn(async (_: unknown) => ({
      data: { tree: over.tree ?? [{ path: "versions.tf", type: "blob", mode: "100644" }] },
    })),
    createTree: vi.fn(async (_: unknown) => ({ data: { sha: "tree2" } })),
    createCommit: vi.fn(async (_: unknown) => ({ data: { sha: "c0ffee".padEnd(40, "0") } })),
    updateRef: vi.fn(over.updateRef ?? (async (_: unknown) => ({}))),
    reply: vi.fn(over.reply ?? (async (_: unknown) => ({}))),
    comment: vi.fn(over.comment ?? (async (_: unknown) => ({}))),
    react: vi.fn(async (_: unknown) => ({})),
    graphql: vi.fn(async (query: string, _vars?: unknown) =>
      query.includes("resolveReviewThread")
        ? (over.resolve ?? (async () => ({})))()
        : {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: over.threads ?? [thread(11, "T1")],
                },
              },
            },
          },
    ),
  };
  const listReviewComments = vi.fn();
  const listFiles = vi.fn();
  const octokit = {
    graphql: calls.graphql,
    paginate: calls.paginate,
    rest: {
      repos: {
        getCollaboratorPermissionLevel: calls.getPermission,
        getContent: calls.getContent,
      },
      pulls: {
        get: calls.getPr,
        listReviewComments,
        listFiles,
        createReplyForReviewComment: calls.reply,
      },
      git: {
        getBlob: calls.getBlob,
        getCommit: calls.getCommit,
        getTree: calls.getTree,
        createTree: calls.createTree,
        createCommit: calls.createCommit,
        updateRef: calls.updateRef,
      },
      issues: { createComment: calls.comment },
      reactions: { createForIssueComment: calls.react },
    },
  } as unknown as Octokit;
  return { octokit, calls, listReviewComments };
}

type Calls = ReturnType<typeof github>["calls"];
type TreeArg = { base_tree: string; tree: { path: string; mode: string; content: string }[] };

const run = (octokit: Octokit, push?: PushPermission) =>
  runApplyCommand({ octokit, owner: "o", name: "r", push }, COMMENT);
const said = (calls: Calls) =>
  (calls.comment.mock.calls[0]?.[0] as { body: string } | undefined)?.body ?? "";
const treeOf = (calls: Calls) => calls.createTree.mock.calls[0]?.[0] as TreeArg;
const wroteNothing = (calls: Calls) => {
  expect(calls.createTree).not.toHaveBeenCalled();
  expect(calls.createCommit).not.toHaveBeenCalled();
  expect(calls.updateRef).not.toHaveBeenCalled();
};

describe("REF-57: runApplyCommand", () => {
  beforeEach(() => vi.clearAllMocks());

  it("commits the proven fix in one commit on the head, closes its thread and reports", async () => {
    const { octokit, calls, listReviewComments } = github();
    const outcome = await run(octokit);
    expect(outcome).toMatchObject({ kind: "applied", resolved: 1, skipped: [] });
    expect(calls.getPermission).toHaveBeenCalledWith({ owner: "o", repo: "r", username: "dev" });
    expect(calls.getPr).toHaveBeenCalledWith({ owner: "o", repo: "r", pull_number: 39 });
    expect(calls.paginate).toHaveBeenCalledWith(listReviewComments, {
      owner: "o",
      repo: "r",
      pull_number: 39,
      per_page: 100,
    });
    expect(calls.getCommit).toHaveBeenCalledWith({ owner: "o", repo: "r", commit_sha: HEAD });
    expect(calls.getTree).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      tree_sha: "tree1",
      recursive: "true",
    });
    expect(calls.getContent).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      path: "versions.tf",
      ref: HEAD,
    });
    const tree = treeOf(calls);
    expect(tree.base_tree).toBe("tree1");
    expect(tree.tree).toEqual([
      {
        path: "versions.tf",
        mode: "100644",
        type: "blob",
        content: FILE.replace('">= 4.0"', '"~> 5.40"'),
      },
    ]);
    expect(calls.createCommit.mock.calls[0]?.[0]).toMatchObject({
      tree: "tree2",
      parents: [HEAD],
      message:
        "Apply 1 proven review suggestion\n\n" +
        "Each was proved by ArkWarden's re-scan of aaaaaaa; requested by @dev in #39.",
    });
    expect(calls.updateRef.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ ref: "heads/pr/provider", force: false }),
    );
    expect(calls.reply).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      pull_number: 39,
      comment_id: 11,
      body: "✅ Applied in `c0ffee0`.",
    });
    expect(calls.graphql).toHaveBeenCalledWith(expect.stringContaining("resolveReviewThread"), {
      threadId: "T1",
    });
    expect(said(calls)).toBe(`Committed 1 proven fix in c0ffee0 and resolved its thread. ${TAIL}`);
    expect(calls.react.mock.calls[0]?.[0]).toMatchObject({ comment_id: 555, content: "rocket" });
    expect(info).toHaveBeenCalledWith("» apply: applied");
  });

  const headIs = (ref: string, defaultBranch: string | undefined) => ({
    head: { sha: HEAD, ref, repo: { full_name: "o/r" } },
    base: { repo: { full_name: "o/r", default_branch: defaultBranch } },
  });

  it.each([undefined, "restricted", "disabled"] as const)(
    "refuses, writing nothing, when the head is the default branch (push: %s)",
    async (push) => {
      const { octokit, calls } = github({ pr: headIs("main", "main") });
      expect(await run(octokit, push)).toEqual({
        kind: "refused",
        reason: DEFAULT_BRANCH_REFUSAL,
      });
      wroteNothing(calls);
      expect(said(calls)).toBe(`Not applied: ${DEFAULT_BRANCH_REFUSAL}.`);
    },
  );

  it("commits to the default branch under push: enabled", async () => {
    const { octokit, calls } = github({ pr: headIs("main", "main") });
    expect(await run(octokit, "enabled")).toMatchObject({ kind: "applied" });
    expect(calls.updateRef.mock.calls[0]?.[0]).toMatchObject({ ref: "heads/main" });
  });

  it("refuses, writing nothing, when the default branch is unknown", async () => {
    const { octokit, calls } = github({ pr: headIs("pr/provider", undefined) });
    expect(await run(octokit, "enabled")).toMatchObject({ kind: "refused" });
    wroteNothing(calls);
  });

  it("reads a file over 1 MB through the blob API, where the contents API answers empty", async () => {
    const { octokit, calls } = github({
      content: { type: "file", content: "", size: 2_000_000, sha: "blobsha" },
    });
    expect(await run(octokit)).toMatchObject({ kind: "applied" });
    expect(calls.getBlob).toHaveBeenCalledWith({ owner: "o", repo: "r", file_sha: "blobsha" });
    expect(treeOf(calls).tree[0]?.content).toBe(FILE.replace('">= 4.0"', '"~> 5.40"'));
  });

  it("pluralises a multi-fix commit and its reply", async () => {
    const { octokit, calls } = github({
      comments: [
        suggestion(11, 5, '      version = "~> 5.40"'),
        suggestion(12, 2, "  required_providers { # pinned"),
      ],
      threads: [thread(11, "T1"), thread(12, "T2")],
    });
    expect(await run(octokit)).toMatchObject({ kind: "applied", resolved: 2 });
    expect(calls.getContent).toHaveBeenCalledTimes(1);
    expect(treeOf(calls).tree[0]?.content).toBe(
      FILE.replace('">= 4.0"', '"~> 5.40"').replace(
        "required_providers {",
        "required_providers { # pinned",
      ),
    );
    expect(calls.createCommit.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringMatching(/^Apply 2 proven review suggestions\n\n/),
    });
    expect(said(calls)).toBe(
      `Committed 2 proven fixes in c0ffee0 and resolved their threads. ${TAIL}`,
    );
  });

  it("keeps an executable file's mode, and never writes a non-file mode", async () => {
    const modeOf = async (tree: unknown[]) => {
      const { octokit, calls } = github({ tree });
      expect(await run(octokit)).toMatchObject({ kind: "applied" });
      return treeOf(calls).tree[0]?.mode;
    };
    expect(await modeOf([{ path: "versions.tf", type: "blob", mode: "100755" }])).toBe("100755");
    // a symlink whose target the contents API resolved: the edit lands as a plain file
    expect(await modeOf([{ path: "versions.tf", type: "blob", mode: "120000" }])).toBe("100644");
    // only a blob's mode is carried over
    expect(await modeOf([{ path: "versions.tf", type: "tree", mode: "100755" }])).toBe("100644");
    expect(await modeOf([{ path: "other.tf", type: "blob", mode: "100755" }])).toBe("100644");
  });

  it("commits at most fifty fixes and lists the rest as not applied", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => i + 1);
    const big = `${lines.map((i) => `line ${i}`).join("\n")}\n`;
    const ids = lines.slice(0, 51);
    const { octokit, calls } = github({
      comments: ids.map((i) => suggestion(i, i, `fixed ${i}`, "main.tf")),
      threads: ids.map((i) => thread(i, `T${i}`)),
      content: fileData(big),
    });
    const outcome = await run(octokit);
    expect(outcome).toMatchObject({
      kind: "applied",
      resolved: 50,
      skipped: [
        {
          commentId: 51,
          path: "main.tf",
          reason: "more than 50 suggestions — apply again for the rest",
        },
      ],
    });
    expect(outcome.kind === "applied" && outcome.edits.length).toBe(50);
    expect(treeOf(calls).tree[0]?.content).toBe(
      `${lines.map((i) => (i <= 50 ? `fixed ${i}` : `line ${i}`)).join("\n")}\n`,
    );
    expect(calls.createCommit.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringMatching(/^Apply 50 proven review suggestions\n\n/),
    });
    expect(calls.reply).toHaveBeenCalledTimes(50);
    expect(said(calls)).toBe(
      `Committed 50 proven fixes in c0ffee0 and resolved their threads. ${TAIL}` +
        "\n\n<details><summary>Not applied (1)</summary>\n\n" +
        "- `main.tf` — more than 50 suggestions — apply again for the rest\n\n</details>",
    );
  });

  it("refuses a commenter who cannot push, and writes nothing", async () => {
    const { octokit, calls } = github({ role: "triage" });
    expect(await run(octokit)).toEqual({
      kind: "refused",
      reason: "@dev cannot push to this repository",
    });
    wroteNothing(calls);
    expect(said(calls)).toBe("Not applied: @dev cannot push to this repository.");
    expect(calls.react.mock.calls[0]?.[0]).toMatchObject({ content: "confused" });
  });

  it("lets a custom role that builds on write push, and refuses one whose base is unknown", async () => {
    const custom = (permission: string) => async () => ({
      data: { permission, role_name: "release-manager" },
    });
    const ok = github({ permission: custom("write") });
    expect((await run(ok.octokit)).kind).not.toBe("refused");
    const unknown = github({ permission: custom("") });
    expect(await run(unknown.octokit)).toEqual({
      kind: "refused",
      reason: "@dev cannot push to this repository",
    });
    wroteNothing(unknown.calls);
  });

  it("refuses when the permission lookup fails, before reading the pull request", async () => {
    const { octokit, calls } = github({
      permission: async () => {
        throw Object.assign(new Error("Not Found"), { status: 404 });
      },
    });
    expect(await run(octokit)).toEqual({
      kind: "refused",
      reason: "@dev cannot push to this repository",
    });
    expect(calls.getPr).not.toHaveBeenCalled();
    wroteNothing(calls);
  });

  it("refuses a closed pull request without reading its comments", async () => {
    const { octokit, calls } = github({ pr: { state: "closed" } });
    expect(await run(octokit)).toEqual({ kind: "refused", reason: "the pull request is not open" });
    expect(calls.paginate).not.toHaveBeenCalled();
    wroteNothing(calls);
    expect(said(calls)).toBe("Not applied: the pull request is not open.");
    expect(info).toHaveBeenCalledWith("» apply: refused");
  });

  it("refuses a fork, whose branch is not this repository's to write", async () => {
    const { octokit, calls } = github({ fork: true });
    expect(await run(octokit)).toMatchObject({ kind: "refused" });
    wroteNothing(calls);
    expect(said(calls)).toContain("fork");
  });

  it("refuses a pull request whose head repository was deleted", async () => {
    const { octokit, calls } = github({
      pr: { head: { sha: HEAD, ref: "pr/provider", repo: null } },
    });
    expect(await run(octokit)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("comes from a fork"),
    });
    wroteNothing(calls);
  });

  it("writes nothing when no open thread carries the proven suggestion", async () => {
    // a thread node without an id cannot be resolved, so it is not counted as open
    const { octokit, calls } = github({ threads: [thread(11)] });
    expect(await run(octokit)).toEqual({ kind: "nothing", skipped: [] });
    expect(calls.getCommit).not.toHaveBeenCalled();
    wroteNothing(calls);
    expect(said(calls)).toBe(NOTHING);
    expect(calls.react.mock.calls[0]?.[0]).toMatchObject({ content: "confused" });
  });

  it("lists each suggestion it could not apply", async () => {
    const { octokit, calls } = github({
      comments: [suggestion(11, 5, undefined), suggestion(12, 2, undefined, "main.tf")],
      threads: [thread(11, "T1"), thread(12, "T2")],
    });
    expect(await run(octokit)).toMatchObject({ kind: "nothing" });
    wroteNothing(calls);
    expect(said(calls)).toBe(
      `${NOTHING}\n\n<details><summary>Not applied (2)</summary>\n\n` +
        "- `versions.tf` — the comment carries no suggestion block\n" +
        "- `main.tf` — the comment carries no suggestion block\n\n</details>",
    );
  });

  it.each([
    [
      "a path that climbs out of the repository",
      "../outside/main.tf",
      "its path is not a plain path inside the repository",
    ],
    ["the git directory", ".git/config.tf", "its path is not a plain path inside the repository"],
    [
      "a file the pull request does not change",
      "other.tf",
      "this pull request does not change that file",
    ],
    ["a workflow file", ".github/workflows/ci.yml", "it is outside the paths this run may write"],
  ])("writes nothing for a suggestion on %s", async (_, path, reason) => {
    const files = [
      { filename: "versions.tf", status: "modified" },
      { filename: ".github/workflows/ci.yml", status: "modified" },
    ];
    const { octokit, calls } = github({
      comments: [suggestion(11, 5, '      version = "~> 5.40"', path)],
      files,
    });
    expect(await run(octokit)).toMatchObject({ kind: "nothing", skipped: [{ path, reason }] });
    wroteNothing(calls);
    expect(calls.getContent).not.toHaveBeenCalled();
  });

  it("honours protected_paths and allowed_paths from the run", async () => {
    const { octokit, calls } = github({
      comments: [suggestion(11, 5, '      version = "~> 5.40"', "prod/main.tf")],
    });
    const outcome = await runApplyCommand(
      { octokit, owner: "o", name: "r", protectedPaths: ["prod/**"] },
      COMMENT,
    );
    expect(outcome).toMatchObject({
      kind: "nothing",
      skipped: [{ reason: "it is a protected path" }],
    });
    wroteNothing(calls);
  });

  it("never writes fetched module code, even where the allow-list would admit it", async () => {
    const path = "envs/.terraform/modules/vpc/main.tf";
    const { octokit, calls } = github({
      comments: [suggestion(11, 5, '      version = "~> 5.40"', path)],
    });
    expect(await run(octokit)).toMatchObject({
      kind: "nothing",
      skipped: [{ reason: "it is a protected path" }],
    });
    wroteNothing(calls);
  });

  it("fails, writing nothing, when the pull request's file list cannot be read", async () => {
    const { octokit, calls } = github();
    const inner = calls.paginate.getMockImplementation();
    calls.paginate.mockImplementation(async (route: unknown, params: unknown) => {
      if (route === (octokit.rest.pulls as { listFiles: unknown }).listFiles) {
        throw new Error("boom");
      }
      return (await inner?.(route, params)) ?? [];
    });
    expect(await run(octokit)).toMatchObject({ kind: "failed", reason: "boom" });
    wroteNothing(calls);
  });

  it.each([
    ["a directory", [{ type: "file", content: "" }]],
    ["a symlink", { type: "symlink", content: Buffer.from(FILE).toString("base64") }],
    ["a file without content", { type: "file" }],
  ])("fails, writing nothing, when the path is %s at the head", async (_, content) => {
    const { octokit, calls } = github({ content });
    expect(await run(octokit)).toEqual({
      kind: "failed",
      reason: "versions.tf is not a file at aaaaaaa",
    });
    wroteNothing(calls);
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
    expect(warning).toHaveBeenCalledWith("» apply: failed — boom");
  });

  it("still commits when a reply or a thread resolution fails, and counts what resolved", async () => {
    const { octokit, calls } = github({
      reply: async () => {
        throw new Error("reply denied");
      },
      resolve: async () => {
        throw new Error("resolve denied");
      },
    });
    expect(await run(octokit)).toMatchObject({ kind: "applied", resolved: 0 });
    expect(calls.updateRef).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith("» apply: could not reply — reply denied");
    expect(warning).toHaveBeenCalledWith("» apply: could not resolve a thread — resolve denied");
    expect(said(calls)).toBe(
      `Committed 1 proven fix in c0ffee0; 0 of 1 threads could be resolved. ${TAIL}`,
    );
  });

  it("still reacts when the reply comment cannot be posted", async () => {
    const { octokit, calls } = github({
      comment: async () => {
        throw new Error("locked");
      },
    });
    expect(await run(octokit)).toMatchObject({ kind: "applied" });
    expect(warning).toHaveBeenCalledWith("» apply: could not reply — locked");
    expect(calls.react).toHaveBeenCalledTimes(1);
  });
});
