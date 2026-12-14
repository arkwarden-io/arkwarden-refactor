import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SelectModeTool } from "#app/mcp/selectMode";
import type { ToolContext } from "#app/mcp/server";
import type { Mode } from "#app/modes";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { apiFetch } from "#app/utils/cloud/apiFetch";
import { releaseCloudCredential, withholdFromCloud } from "#app/utils/cloud/withheldCredentials";

vi.mock("#app/utils/cloud/apiFetch", () => ({
  apiFetch: vi.fn(),
}));

const apiFetchMock = vi.mocked(apiFetch);

type ToolResultShape = { content: [{ type: "text"; text: string }]; isError?: boolean };

async function runTool(t: { execute?: unknown }, params: unknown): Promise<ToolResultShape> {
  const exec = t.execute as (p: unknown, c: unknown) => Promise<ToolResultShape>;
  return exec(params, {});
}

const MODES: Mode[] = [
  { name: "Build", description: "implement changes", prompt: "BUILD-PROMPT" },
  { name: "Plan", description: "plan work", prompt: "PLAN-PROMPT" },
  { name: "Review", description: "review a PR", prompt: "REVIEW-PROMPT" },
  { name: "IncrementalReview", description: "review the delta", prompt: "INCR-PROMPT" },
  { name: "TerraformCodeReview", description: "review IaC", prompt: "TFREVIEW-PROMPT" },
  { name: "Fix", description: "fix CI", prompt: undefined },
  { name: "Assess", description: "assess IaC", prompt: "ASSESS-PROMPT" },
];

function makeCtx(overrides?: {
  toolState?: Partial<ToolState>;
  modeInstructions?: Record<string, string>;
  issueNumber?: number;
  githubInstallationToken?: string;
  trigger?: string;
  triggerer?: string | undefined;
}): { ctx: ToolContext; toolState: ToolState } {
  const toolState = { ...overrides?.toolState } as ToolState;
  const ctx = {
    agentId: "claude",
    repo: { owner: "octo", name: "repo" },
    // a person's comment by default: every mode is open to it
    payload: {
      event: {
        trigger: overrides?.trigger ?? "issue_comment_created",
        issue_number: overrides?.issueNumber,
      },
      triggerer: overrides && "triggerer" in overrides ? overrides.triggerer : "octocat",
    },
    modes: MODES,
    modeInstructions: overrides?.modeInstructions ?? {},
    toolState,
    githubInstallationToken: overrides?.githubInstallationToken ?? "ghs_token",
  } as unknown as ToolContext;
  return { ctx, toolState };
}

function planCommentResponse(
  body: { commentId: number; body: string } | { error: string },
  ok = true,
) {
  return { ok, json: async () => body } as unknown as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  apiFetchMock.mockResolvedValue(planCommentResponse({ error: "not found" }, false));
});

describe("SelectModeTool", () => {
  describe("the deprecated Assess mode", () => {
    // the fake context also trips an unrelated write-policy warning; count only the notice
    const deprecations = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.filter((c) => String(c[0]).includes("deprecated"));

    it("warns once, naming ArkWarden Scan, when a run pinned to Assess selects it", async () => {
      const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
      const { ctx, toolState } = makeCtx();
      (ctx.payload as { mode?: string }).mode = "Assess";

      const result = await runTool(SelectModeTool(ctx), { mode: "assess" });

      expect(toolState.selectedMode).toBe("Assess");
      expect(result.content[0].text).toContain("ASSESS-PROMPT");
      expect(deprecations(warning)).toHaveLength(1);
      expect(deprecations(warning)[0]?.[0]).toMatch(
        /deprecated.*ArkWarden Scan.*not be removed before/,
      );
    });

    it("warns when an unpinned run chooses Assess", async () => {
      const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
      const { ctx } = makeCtx({ trigger: "pull_request_opened" });

      await runTool(SelectModeTool(ctx), { mode: "Assess" });

      expect(deprecations(warning)).toHaveLength(1);
    });

    it("stays quiet for every other mode and when the selection is refused", async () => {
      const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
      const { ctx } = makeCtx();
      (ctx.payload as { mode?: string }).mode = "Plan";

      await runTool(SelectModeTool(ctx), { mode: "Assess" }); // refused: the run is pinned to Plan
      await runTool(SelectModeTool(ctx), { mode: "Plan" });

      expect(deprecations(warning)).toHaveLength(0);
    });
  });

  it("enforces a pinned mode — the tool server withheld the other modes' tools", async () => {
    const { ctx, toolState } = makeCtx();
    (ctx.payload as { mode?: string }).mode = "Plan";

    // the envelope is TOON-encoded, so inner quotes arrive escaped — assert on
    // the quote-free phrases, like the other refusal tests in this file.
    const refused = await runTool(SelectModeTool(ctx), { mode: "Build" });
    expect(refused.content[0].text).toContain("pinned to");
    expect(refused.content[0].text).toContain("cannot be selected");
    expect(refused.content[0].text).toContain("pinnedMode: Plan");
    expect(toolState.selectedMode).toBeUndefined();

    const accepted = await runTool(SelectModeTool(ctx), { mode: "plan" });
    expect(accepted.content[0].text).not.toContain("pinned to");
    expect(toolState.selectedMode).toBe("Plan");
  });

  // the committing modes outside the path, branch and tag guardrails (Build, Fix and the like)
  // are for a run the workflow pinned to them or a person asked for; an unpinned run that an
  // event started on its own may pick only the guarded or the read-only modes
  describe("an unpinned run nobody asked for in words", () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each([
      "pull_request_opened",
      "pull_request_synchronize",
      "check_suite_completed",
      "issues_opened",
      "issues_labeled",
    ])("drops the unguarded committing modes on %s", async (trigger) => {
      const { ctx, toolState } = makeCtx({ trigger });
      for (const mode of ["Build", "Fix"]) {
        const refused = await runTool(SelectModeTool(ctx), { mode });
        expect(refused.content[0].text).toContain("not available on this run");
        expect(refused.content[0].text).toContain(
          "Plan, Review, IncrementalReview, TerraformCodeReview",
        );
        expect(toolState.selectedMode).toBeUndefined();
      }
      await runTool(SelectModeTool(ctx), { mode: "Review" });
      expect(toolState.selectedMode).toBe("Review");
    });

    it("leaves them out of the list an unknown mode is answered with", async () => {
      const { ctx } = makeCtx({ trigger: "pull_request_opened" });
      const result = await runTool(SelectModeTool(ctx), { mode: "Nonsense" });
      expect(result.content[0].text).toContain(
        "available modes: Plan, Review, IncrementalReview, TerraformCodeReview",
      );
      expect(result.content[0].text).not.toMatch(/available modes:[^\n]*Build/);
    });

    it("drops them on a workflow's own event (schedule, push) and on a bot's comment", async () => {
      vi.stubEnv("GITHUB_EVENT_NAME", "schedule");
      const scheduled = makeCtx({ trigger: "unknown" });
      expect(
        (await runTool(SelectModeTool(scheduled.ctx), { mode: "Build" })).content[0].text,
      ).toContain("not available on this run");
      const bot = makeCtx({ trigger: "issue_comment_created", triggerer: "renovate[bot]" });
      expect((await runTool(SelectModeTool(bot.ctx), { mode: "Build" })).content[0].text).toContain(
        "not available on this run",
      );
    });

    it.each([
      "issue_comment_created",
      "pull_request_review_comment_created",
      "workflow_dispatch",
      "implement_plan",
    ])("keeps them for a person's command (%s)", async (trigger) => {
      const { ctx, toolState } = makeCtx({ trigger });
      await runTool(SelectModeTool(ctx), { mode: "Build" });
      expect(toolState.selectedMode).toBe("Build");
    });

    it("keeps them for a person who started the workflow by hand", async () => {
      vi.stubEnv("GITHUB_EVENT_NAME", "workflow_dispatch");
      const { ctx, toolState } = makeCtx({ trigger: "unknown" });
      await runTool(SelectModeTool(ctx), { mode: "Build" });
      expect(toolState.selectedMode).toBe("Build");
    });

    it("keeps a mode the workflow pinned", async () => {
      const { ctx, toolState } = makeCtx({ trigger: "pull_request_opened" });
      (ctx.payload as { mode?: string }).mode = "Fix";
      await runTool(SelectModeTool(ctx), { mode: "Fix" });
      expect(toolState.selectedMode).toBe("Fix");
    });
  });

  it("rejects a second selection once a mode is chosen", async () => {
    const { ctx } = makeCtx({ toolState: { selectedMode: "Build" } });
    const result = await runTool(SelectModeTool(ctx), { mode: "Review" });

    expect(result.content[0].text).toContain("mode already selected");
    expect(result.content[0].text).toContain("Build");
  });

  it("lists the available modes when the requested one is unknown", async () => {
    const { ctx, toolState } = makeCtx();
    const result = await runTool(SelectModeTool(ctx), { mode: "Nonsense" });

    expect(result.content[0].text).toContain("Nonsense");
    expect(result.content[0].text).toContain("not found. available modes:");
    expect(result.content[0].text).toContain(
      "Build, Plan, Review, IncrementalReview, TerraformCodeReview, Fix",
    );
    expect(toolState.selectedMode).toBeUndefined();
  });

  it("resolves the mode case-insensitively and records the selection", async () => {
    const { ctx, toolState } = makeCtx();
    const result = await runTool(SelectModeTool(ctx), { mode: "review" });

    expect(result.isError).toBeUndefined();
    expect(toolState.selectedMode).toBe("Review");
    expect(result.content[0].text).toContain("REVIEW-PROMPT");
  });

  it("joins the hardcoded prompt with the user's mode instructions", async () => {
    const { ctx } = makeCtx({ modeInstructions: { Build: "USER-BUILD-RULES" } });
    const result = await runTool(SelectModeTool(ctx), { mode: "Build" });

    expect(result.content[0].text).toContain("BUILD-PROMPT");
    expect(result.content[0].text).toContain("USER-BUILD-RULES");
  });

  it("Fix inherits Build's user instructions (no prompt of its own)", async () => {
    const { ctx } = makeCtx({ modeInstructions: { Build: "USER-BUILD-RULES" } });
    const result = await runTool(SelectModeTool(ctx), { mode: "Fix" });

    expect(result.content[0].text).toContain("modeName: Fix");
    expect(result.content[0].text).toContain("USER-BUILD-RULES");
    expect(result.content[0].text).not.toContain("BUILD-PROMPT");
  });

  it("IncrementalReview inherits Review's user instructions", async () => {
    const { ctx } = makeCtx({ modeInstructions: { Review: "USER-REVIEW-RULES" } });
    const result = await runTool(SelectModeTool(ctx), { mode: "IncrementalReview" });

    expect(result.content[0].text).toContain("INCR-PROMPT");
    expect(result.content[0].text).toContain("USER-REVIEW-RULES");
  });

  it("TerraformCodeReview inherits Review's user instructions (incl. the FP addendum)", async () => {
    const { ctx } = makeCtx({ modeInstructions: { Review: "USER-REVIEW-RULES" } });
    const result = await runTool(SelectModeTool(ctx), { mode: "TerraformCodeReview" });

    expect(result.content[0].text).toContain("TFREVIEW-PROMPT");
    expect(result.content[0].text).toContain("USER-REVIEW-RULES");
  });

  describe("Plan mode with an existing plan comment", () => {
    it("returns PlanEdit guidance plus the previous plan body", async () => {
      apiFetchMock.mockResolvedValue(planCommentResponse({ commentId: 88, body: "OLD-PLAN-BODY" }));
      const { ctx, toolState } = makeCtx();
      const result = await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });

      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/repo/octo/repo/issue/42/plan-comment",
          headers: { Authorization: "Bearer ghs_token" },
        }),
      );
      expect(toolState.existingPlanCommentId).toBe(88);
      expect(toolState.previousPlanBody).toBe("OLD-PLAN-BODY");
      expect(result.content[0].text).toContain("editing existing plan");
      expect(result.content[0].text).toContain("OLD-PLAN-BODY");
      expect(result.content[0].text).toContain("mcp__"); // claude-formatted tool refs
    });

    it("does not send a withheld GitHub token (job token or GH_TOKEN) to look up the plan comment", async () => {
      apiFetchMock.mockResolvedValue(planCommentResponse({ commentId: 88, body: "OLD-PLAN-BODY" }));
      withholdFromCloud("ghs_token");
      try {
        const { ctx, toolState } = makeCtx();
        const result = await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });

        expect(apiFetchMock).not.toHaveBeenCalled();
        expect(toolState.existingPlanCommentId).toBeUndefined();
        expect(result.content[0].text).toContain("PLAN-PROMPT");
      } finally {
        releaseCloudCredential("ghs_token");
      }
    });

    it("falls back to the event's issue number when none is passed", async () => {
      apiFetchMock.mockResolvedValue(planCommentResponse({ commentId: 9, body: "B" }));
      const { ctx } = makeCtx({ issueNumber: 7 });
      await runTool(SelectModeTool(ctx), { mode: "Plan" });

      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/api/repo/octo/repo/issue/7/plan-comment" }),
      );
    });

    it("reads the plan comment of the issue the run is scoped to, not one the agent names", async () => {
      apiFetchMock.mockResolvedValue(planCommentResponse({ commentId: 9, body: "B" }));
      const { ctx } = makeCtx({ issueNumber: 7 });
      await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/api/repo/octo/repo/issue/7/plan-comment" }),
      );
    });

    it("does not bind another issue's plan comment on a run that read outsider text", async () => {
      apiFetchMock.mockResolvedValue(planCommentResponse({ commentId: 9, body: "B" }));
      const { ctx, toolState } = makeCtx({ toolState: { untrustedTextReason: "outsider" } });
      await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });
      expect(apiFetchMock).not.toHaveBeenCalled();
      expect(toolState.existingPlanCommentId).toBeUndefined();
    });

    it("returns plain Plan guidance when the API has no plan comment", async () => {
      const { ctx, toolState } = makeCtx();
      const result = await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });

      expect(toolState.existingPlanCommentId).toBeUndefined();
      expect(result.content[0].text).toContain("PLAN-PROMPT");
      expect(result.content[0].text).not.toContain("editing existing plan");
    });

    it("ignores an OK response whose body is an error payload", async () => {
      apiFetchMock.mockResolvedValue(planCommentResponse({ error: "no plan yet" }, true));
      const { ctx, toolState } = makeCtx();
      const result = await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });

      expect(toolState.existingPlanCommentId).toBeUndefined();
      expect(result.content[0].text).toContain("PLAN-PROMPT");
    });

    it("treats an API error as no existing plan comment", async () => {
      apiFetchMock.mockRejectedValue(new Error("network down"));
      const { ctx } = makeCtx();
      const result = await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("PLAN-PROMPT");
    });

    it("skips the lookup without a GitHub installation token", async () => {
      const { ctx } = makeCtx({ githubInstallationToken: "" });
      const result = await runTool(SelectModeTool(ctx), { mode: "Plan", issue_number: 42 });

      expect(apiFetchMock).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain("PLAN-PROMPT");
    });

    it("skips the lookup when no issue number is available at all", async () => {
      const { ctx } = makeCtx();
      const result = await runTool(SelectModeTool(ctx), { mode: "Plan" });

      expect(apiFetchMock).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain("PLAN-PROMPT");
    });
  });

  describe("PR summary snapshot addendum", () => {
    it("appends the snapshot step for Review when a summary file is set", async () => {
      const { ctx } = makeCtx({ toolState: { summaryFilePath: "/tmp/summary.md" } });
      const result = await runTool(SelectModeTool(ctx), { mode: "Review" });

      expect(result.content[0].text).toContain("PR summary snapshot");
      expect(result.content[0].text).toContain("/tmp/summary.md");
      expect(result.content[0].text).toContain("REVIEW-PROMPT");
    });

    it("omits the addendum for Review without a summary file", async () => {
      const { ctx } = makeCtx();
      const result = await runTool(SelectModeTool(ctx), { mode: "Review" });

      expect(result.content[0].text).not.toContain("PR summary snapshot");
    });

    it("never appends the addendum for non-summary modes", async () => {
      const { ctx } = makeCtx({ toolState: { summaryFilePath: "/tmp/summary.md" } });
      const result = await runTool(SelectModeTool(ctx), { mode: "Build" });

      expect(result.content[0].text).not.toContain("PR summary snapshot");
    });
  });
});
