/**
 * Every tool that writes to GitHub refuses once the run has read outsider text.
 *
 * The guard is applied by `addTools` from each tool's declared `reach`, so these
 * tests start from the registry (the tools a run is actually served) rather than
 * from a list of names: a new write tool has to declare how far it reaches (the
 * `tool()` type requires it), and lands in one of the sets below or fails here.
 */
import { tmpdir } from "node:os";
import type { FastMCP } from "fastmcp";
import { describe, expect, it, vi } from "vitest";
import { recordCheckedOutPull } from "#app/mcp/scope";
import { buildOrchestratorTools, type ToolContext } from "#app/mcp/server";
import { type ArkwardenTool, addTools, guardOutwardWrite } from "#app/mcp/shared";
import { markRunStartedByOutsider } from "#app/scan/index";
import { initToolState } from "#app/toolState";

const REASON =
  "this run read an issue comment written by @mallory (none), who has no write access to the repository";

/** what the registry must classify, spelled out so a change here is a reviewed decision. */
const EXPECTED_REACH = {
  // refused after outsider text was read
  github: [
    "add_labels",
    "close_pull_request",
    "create_issue",
    "create_issue_comment",
    "create_pull_request",
    "edit_issue_comment",
    "update_pull_request_body",
    "upload_file",
    "upsert_remediation_dashboard",
  ],
  // GitHub writes that stay allowed: the run's own output channel, or an engine mechanism
  "github-exempt": [
    "checkout_pr",
    "create_pull_request_review",
    "reply_to_review_comment",
    "report_progress",
    "resolve_review_thread",
  ],
  // push-side tools: they refuse themselves through assertRemoteWriteAllowed
  git: ["delete_branch", "push_branch", "push_tags"],
  // checkout, run state or run files only
  local: [
    "kill_background",
    "select_mode",
    "set_output",
    "start_dependency_installation",
    "terraform_emit_cost",
    "terraform_fold_for_each",
    "terraform_module_docs",
  ],
};

function makeCtx(untrusted?: string): ToolContext {
  const toolState = initToolState({ progressComment: undefined });
  if (untrusted !== undefined) toolState.untrustedTextReason = untrusted;
  return {
    agentId: "claude",
    repo: { owner: "octo", name: "repo", fullName: "octo/repo", data: { default_branch: "main" } },
    payload: {
      event: { trigger: "unknown" },
      shell: "restricted",
      push: "enabled",
      model: "anthropic/claude-opus-4",
    },
    octokit: {},
    githubInstallationToken: "ghs_installation",
    gitToken: "ghs_git",
    apiToken: "api_jwt",
    modes: [],
    postCheckoutScript: null,
    prepushScript: null,
    prApproveEnabled: false,
    modeInstructions: {},
    toolState,
    runId: undefined,
    mcpServerUrl: "",
    mcpServerToken: "",
    tmpdir: tmpdir(),
    oss: false,
    plan: "none",
    resolvedModel: "anthropic/claude-opus-4",
  } as unknown as ToolContext;
}

/** the widest registry: standalone trigger, restricted shell, an output schema. */
function registry(ctx: ToolContext): ArkwardenTool[] {
  return buildOrchestratorTools(ctx, { type: "object", properties: { v: { type: "string" } } });
}

/** the tools as a run is served them, i.e. after `addTools` has wrapped them. */
function served(ctx: ToolContext): Map<string, ArkwardenTool> {
  const added = new Map<string, ArkwardenTool>();
  const server = { addTool: (t: ArkwardenTool) => added.set(t.name, t) } as unknown as FastMCP;
  addTools(ctx, server, registry(ctx));
  return added;
}

type Result = { content: { text: string }[]; isError?: boolean };
const call = (t: ArkwardenTool, args: unknown) =>
  (t.execute as (a: unknown, c: unknown) => Promise<Result>)(args, { reportProgress: vi.fn() });

describe("write-tool classification", () => {
  it("every mutating tool declares how far it reaches, and no read-only tool does", () => {
    for (const t of registry(makeCtx())) {
      if (t.mutates) expect(t.reach, `${t.name} is mutating but declares no reach`).toBeDefined();
      else expect(t.reach, `${t.name} declares a reach but is not mutating`).toBeUndefined();
    }
  });

  it("matches the reviewed classification exactly", () => {
    const actual: Record<string, string[]> = {
      github: [],
      "github-exempt": [],
      git: [],
      local: [],
    };
    for (const t of registry(makeCtx())) if (t.reach) actual[t.reach]?.push(t.name);
    for (const names of Object.values(actual)) names.sort();
    expect(actual).toEqual(EXPECTED_REACH);
  });
});

describe("guardOutwardWrite through the served registry", () => {
  it.each(EXPECTED_REACH.github)("%s refuses after outsider text was read", async (name) => {
    const t = served(makeCtx(REASON)).get(name);
    expect(t, `${name} is not registered`).toBeDefined();
    const result = await call(t as ArkwardenTool, {});
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain(`${name} blocked: ${REASON}`);
    expect(text).toContain("report_progress still reports the outcome");
  });

  it("is judged at call time: a tool served before the read refuses after it", async () => {
    const ctx = makeCtx();
    const t = served(ctx).get("add_labels") as ArkwardenTool;
    ctx.toolState.untrustedTextReason = REASON;
    expect((await call(t, { issue_number: 1, labels: ["needs-human"] })).isError).toBe(true);
  });

  it.each([...EXPECTED_REACH["github-exempt"], ...EXPECTED_REACH.git, ...EXPECTED_REACH.local])(
    "%s is not wrapped by the outward-write guard",
    (name) => {
      const ctx = makeCtx(REASON);
      const original = registry(ctx).find((t) => t.name === name) as ArkwardenTool;
      expect(guardOutwardWrite(ctx.toolState, original)).toBe(original);
    },
  );
});

describe("guardOutwardWrite before any outsider text was read", () => {
  it("hands the call to the tool unchanged", async () => {
    const inner = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
    const t = {
      name: "x",
      mutates: true,
      reach: "github",
      execute: inner,
    } as unknown as ArkwardenTool;
    const guarded = guardOutwardWrite(initToolState({ progressComment: undefined }), t);
    expect(await call(guarded, { a: 1 })).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(inner).toHaveBeenCalledOnce();
  });

  it("add_labels still writes", async () => {
    const addLabels = vi.fn(async () => ({ data: [{ name: "bug" }] }));
    const ctx = makeCtx();
    (ctx as unknown as { octokit: unknown }).octokit = { rest: { issues: { addLabels } } };
    const result = await call(served(ctx).get("add_labels") as ArkwardenTool, {
      issue_number: 3,
      labels: ["needs-human"],
    });
    expect(result.isError).toBeUndefined();
    expect(addLabels).toHaveBeenCalledOnce();
  });

  it("close_pull_request still writes", async () => {
    const update = vi.fn(async () => ({ data: { number: 7, state: "closed", html_url: "u" } }));
    const get = vi.fn(async () => ({
      data: { head: { ref: "remediate/abc", repo: { id: 1 } }, base: { repo: { id: 1 } } },
    }));
    const ctx = makeCtx();
    ctx.toolState.selectedMode = "RefreshRemediation" as never;
    (ctx as unknown as { octokit: unknown }).octokit = { rest: { pulls: { update, get } } };
    const result = await call(served(ctx).get("close_pull_request") as ArkwardenTool, {
      pull_number: 7,
    });
    expect(result.isError).toBeUndefined();
    expect(update).toHaveBeenCalledOnce();
  });

  it("update_pull_request_body still writes", async () => {
    const update = vi.fn(async () => ({ data: { number: 7, html_url: "u" } }));
    const get = vi.fn(async () => ({ data: { head: { ref: "remediate/abc" }, body: "old" } }));
    const ctx = makeCtx();
    (ctx as unknown as { octokit: unknown }).octokit = { rest: { pulls: { update, get } } };
    const result = await call(served(ctx).get("update_pull_request_body") as ArkwardenTool, {
      pull_number: 7,
      body: "new",
    });
    expect(result.isError).toBeUndefined();
    expect(update).toHaveBeenCalledOnce();
  });

  it("create_issue_comment still writes", async () => {
    const createComment = vi.fn(async () => ({ data: { id: 5, html_url: "u", node_id: "n" } }));
    const ctx = makeCtx();
    (ctx as unknown as { octokit: unknown }).octokit = { rest: { issues: { createComment } } };
    const result = await call(served(ctx).get("create_issue_comment") as ArkwardenTool, {
      issueNumber: 2,
      body: "hello",
    });
    expect(result.isError).toBeUndefined();
    expect(createComment).toHaveBeenCalledOnce();
  });
});

describe("a run started by text from somebody without write access", () => {
  const trigger = (association: string) => ({
    trigger: { eventName: "issue_comment", association, author: "mallory" },
  });

  it("is marked before any read tool runs, so every GitHub write refuses", async () => {
    const ctx = makeCtx();
    markRunStartedByOutsider(ctx.toolState, trigger("NONE"));
    expect(ctx.toolState.untrustedTextReason).toMatch(
      /started by text from someone without write access.*mallory/,
    );
    const tools = served(ctx);
    for (const name of [
      "add_labels",
      "create_issue_comment",
      "edit_issue_comment",
      "upload_file",
    ]) {
      const result = await call(tools.get(name) as ArkwardenTool, {});
      expect(result.isError, name).toBe(true);
      expect(result.content[0]?.text, name).toContain(`${name} blocked: this run was started by`);
    }
  });

  it("leaves a trusted author's run unmarked, so its writes still go through", async () => {
    const addLabels = vi.fn(async () => ({ data: [{ name: "bug" }] }));
    const ctx = makeCtx();
    (ctx as unknown as { octokit: unknown }).octokit = { rest: { issues: { addLabels } } };
    markRunStartedByOutsider(ctx.toolState, trigger("OWNER"));
    markRunStartedByOutsider(ctx.toolState, { trigger: { eventName: "workflow_dispatch" } });
    expect(ctx.toolState.untrustedTextReason).toBeUndefined();
    const result = await call(served(ctx).get("add_labels") as ArkwardenTool, {
      issue_number: 3,
      labels: ["needs-human"],
    });
    expect(result.isError).toBeUndefined();
    expect(addLabels).toHaveBeenCalledOnce();
  });

  it("keeps the reason an earlier read recorded", () => {
    const ctx = makeCtx(REASON);
    markRunStartedByOutsider(ctx.toolState, trigger("NONE"));
    expect(ctx.toolState.untrustedTextReason).toBe(REASON);
  });
});

describe("review tools stay on the run's pull request once outsider text was read", () => {
  /** a standalone run (no triggering PR) that checked out PR 7 and read an outsider's text. */
  function markedStandaloneCtx(): ToolContext {
    const ctx = makeCtx(REASON);
    recordCheckedOutPull(ctx, 7);
    return ctx;
  }

  it("refuses a review, a reply and a thread on another pull request", async () => {
    const graphql = vi.fn(async () => ({ node: { pullRequest: { number: 9 } } }));
    const ctx = markedStandaloneCtx();
    (ctx as unknown as { octokit: unknown }).octokit = { graphql };
    const tools = served(ctx);
    const review = await call(tools.get("create_pull_request_review") as ArkwardenTool, {
      pull_number: 9,
      body: "looks fine",
    });
    const reply = await call(tools.get("reply_to_review_comment") as ArkwardenTool, {
      pull_number: 9,
      comment_id: 1,
      body: "done",
    });
    const thread = await call(tools.get("resolve_review_thread") as ArkwardenTool, {
      thread_id: "T_1",
    });
    for (const result of [review, reply, thread]) {
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("this run is scoped to #7; refusing to");
    }
    expect(graphql).toHaveBeenCalledOnce();
  });

  it("refuses to resolve a thread of its own pull request once outsider text was read", async () => {
    const graphql = vi.fn(async () => ({ node: { pullRequest: { number: 7 } } }));
    const ctx = markedStandaloneCtx();
    (ctx as unknown as { octokit: unknown }).octokit = { graphql };
    const result = await call(served(ctx).get("resolve_review_thread") as ArkwardenTool, {
      thread_id: "T_1",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(`resolve_review_thread blocked: ${REASON}`);
    // only the scope lookup ran, never the resolve mutation
    expect(graphql).toHaveBeenCalledOnce();
  });

  it("keeps the first checked-out pull request when the model checks out another", async () => {
    const graphql = vi.fn(async () => ({ node: { pullRequest: { number: 9 } } }));
    const ctx = markedStandaloneCtx();
    // a second checkout_pr, on a PR the model chose, records its pull number again
    recordCheckedOutPull(ctx, 9);
    (ctx as unknown as { octokit: unknown }).octokit = { graphql };
    const tools = served(ctx);
    const reply = await call(tools.get("reply_to_review_comment") as ArkwardenTool, {
      pull_number: 9,
      comment_id: 1,
      body: "done",
    });
    const thread = await call(tools.get("resolve_review_thread") as ArkwardenTool, {
      thread_id: "T_1",
    });
    for (const result of [reply, thread]) {
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("this run is scoped to #7; refusing to");
    }
  });

  it("refuses everything when the marked run has no pull request of its own", async () => {
    const ctx = makeCtx(REASON);
    const result = await call(served(ctx).get("reply_to_review_comment") as ArkwardenTool, {
      pull_number: 7,
      comment_id: 1,
      body: "done",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("scoped to no pull request or issue");
  });

  it("does not bind a standalone run that read no outsider text", async () => {
    const graphql = vi.fn(async () => ({
      resolveReviewThread: { thread: { id: "T_1", isResolved: true } },
    }));
    const ctx = makeCtx();
    (ctx as unknown as { octokit: unknown }).octokit = { graphql };
    const result = await call(served(ctx).get("resolve_review_thread") as ArkwardenTool, {
      thread_id: "T_1",
    });
    expect(result.isError).toBeUndefined();
    expect(graphql).toHaveBeenCalledOnce();
  });

  describe("resolve_review_thread on a run started by a pull-request comment", () => {
    function commentCtx(graphql: unknown): ToolContext {
      const ctx = makeCtx();
      (ctx.payload as { prComment?: unknown }).prComment = {
        number: 7,
        association: "OWNER",
        author: "wes",
      };
      (ctx as unknown as { octokit: unknown }).octokit = { graphql };
      return ctx;
    }
    const resolve = (ctx: ToolContext) =>
      call(served(ctx).get("resolve_review_thread") as ArkwardenTool, { thread_id: "T_1" });

    it("refuses a thread of another pull request", async () => {
      const graphql = vi.fn(async () => ({ node: { pullRequest: { number: 9 } } }));
      const result = await resolve(commentCtx(graphql));
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("this run is scoped to #7");
      expect(graphql).toHaveBeenCalledOnce();
    });

    it("refuses when the thread's pull request cannot be looked up", async () => {
      const graphql = vi.fn(async () => {
        throw new Error("502 bad gateway");
      });
      const result = await resolve(commentCtx(graphql));
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("could not tell which pull request");
      expect(graphql).toHaveBeenCalledOnce();
    });

    it("refuses a node that is not on a pull request", async () => {
      const graphql = vi.fn(async () => ({ node: null }));
      const result = await resolve(commentCtx(graphql));
      expect(result.isError).toBe(true);
      expect(graphql).toHaveBeenCalledOnce();
    });

    it("resolves a thread of the comment's own pull request", async () => {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce({ node: { pullRequest: { number: 7 } } })
        .mockResolvedValueOnce({
          resolveReviewThread: { thread: { id: "T_1", isResolved: true } },
        });
      const result = await resolve(commentCtx(graphql));
      expect(result.isError).toBeUndefined();
      expect(graphql).toHaveBeenCalledTimes(2);
    });
  });
});
