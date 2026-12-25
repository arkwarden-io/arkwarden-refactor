/**
 * `handleAgentResult` — the function that decides whether a run SUCCEEDED.
 *
 * The agent's exit code is not the answer on its own. A run where the agent
 * exits 0 but never lands a GitHub write is a run where the user asked a
 * question and got nothing, so this function salvages the answer it has and, if
 * even that fails, reports the REAL cause rather than a generic message.
 *
 * The unhappy paths are the point here: every failure branch is a case where
 * something has already gone wrong, and the risk is masking it (returning
 * "no progress reported" when the truth is a 401 on the write) or throwing out
 * of a cleanup path and losing the outcome entirely.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DispatchRecorder } from "#app/agents/dispatchMetrics";
import type { AgentResult } from "#app/agents/shared";
import { reportProgress } from "#app/mcp/comment";
import type { ToolContext } from "#app/mcp/server";
import type { ToolState } from "#app/toolState";
import { reportErrorToComment } from "#app/utils/github/errorReport";
import { handleAgentResult } from "#app/utils/run/run";

vi.mock("#app/mcp/comment", () => ({ reportProgress: vi.fn(async () => {}) }));
vi.mock("#app/utils/github/errorReport", () => ({ reportErrorToComment: vi.fn(async () => {}) }));

/** Call order across the mocked collaborators, for the ordering assertions. */
const calls: string[] = [];

function makeToolState(overrides: Partial<ToolState> = {}): ToolState {
  return {
    prepushFailureCount: 0,
    backgroundProcesses: new Map(),
    progressComment: undefined,
    hadProgressComment: false,
    usageEntries: [],
    dispatchMetrics: new DispatchRecorder(),
    ...overrides,
  } as ToolState;
}

function makeCtx(result: Partial<AgentResult>, state: Partial<ToolState> = {}, silent?: boolean) {
  const toolState = makeToolState(state);
  return {
    result: { success: true, ...result } as AgentResult,
    toolContext: { toolState } as unknown as ToolContext,
    silent,
  };
}

/** A tracker stub that records the order of its lifecycle calls. */
function makeTracker(collapsible = "") {
  return {
    cancel: vi.fn(() => calls.push("tracker.cancel")),
    settled: vi.fn(async () => {
      calls.push("tracker.settled");
    }),
    renderCollapsible: vi.fn(() => collapsible),
  };
}

/** The state shape that ARMS the salvage branch: the agent exited cleanly, a
 *  progress comment exists, and nothing was ever written to it. */
const NEEDS_SALVAGE: Partial<ToolState> = {
  hadProgressComment: true,
  wasUpdated: false,
  selectedMode: "Remediate",
};

afterEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
});

describe("handleAgentResult — the agent failed", () => {
  it("passes the agent's own error through", async () => {
    const out = await handleAgentResult(
      makeCtx({ success: false, error: "quota exhausted", output: "partial" }),
    );
    expect(out).toEqual({ success: false, error: "quota exhausted", output: "partial" });
  });

  it("substitutes a message when the agent failed without saying why", async () => {
    // An empty `error` would otherwise surface as a blank CI failure.
    const out = await handleAgentResult(makeCtx({ success: false, error: "", output: "" }));
    expect(out.success).toBe(false);
    expect(out.error).toBe("Agent execution failed");
  });

  it("does not try to salvage or post anything on the failure path", async () => {
    // Rendering for this branch belongs to finalizeSuccessRun, which runs
    // immediately before — posting here would double-post.
    await handleAgentResult(makeCtx({ success: false, error: "boom" }, NEEDS_SALVAGE));
    expect(reportProgress).not.toHaveBeenCalled();
    expect(reportErrorToComment).not.toHaveBeenCalled();
  });
});

describe("handleAgentResult — the agent succeeded and wrote", () => {
  it("succeeds when a write landed", async () => {
    const out = await handleAgentResult(
      makeCtx({ output: "done" }, { hadProgressComment: true, wasUpdated: true }),
    );
    expect(out).toEqual({ success: true, output: "done" });
    expect(reportProgress).not.toHaveBeenCalled();
  });

  it("succeeds when there was no progress comment to write to", async () => {
    const out = await handleAgentResult(makeCtx({ output: "done" }, { hadProgressComment: false }));
    expect(out.success).toBe(true);
  });

  it("normalises a missing output to an empty string", async () => {
    const out = await handleAgentResult(makeCtx({ output: undefined }));
    expect(out.output).toBe("");
  });

  // Load-bearing: IncrementalReview's non-substantive path exits cleanly
  // WITHOUT submitting a review, so nothing flips wasUpdated. Treating that as
  // "never reported progress" would fail every clean re-review.
  for (const mode of ["Review", "IncrementalReview", "TerraformCodeReview"]) {
    it(`treats a silent exit in ${mode} as success, not as a missing write`, async () => {
      const out = await handleAgentResult(
        makeCtx(
          { output: "nothing substantive to review" },
          { ...NEEDS_SALVAGE, selectedMode: mode },
        ),
      );
      expect(out.success).toBe(true);
      expect(reportProgress).not.toHaveBeenCalled();
    });
  }

  it("treats a silent exit in a pinned review that never called select_mode as success", async () => {
    const { selectedMode: _, ...pinnedOnly } = NEEDS_SALVAGE;
    const ctx = makeCtx({ output: "nothing to review" }, pinnedOnly);
    ctx.toolContext = { ...ctx.toolContext, payload: { mode: "IncrementalReview" } } as ToolContext;
    expect((await handleAgentResult(ctx)).success).toBe(true);
    expect(reportProgress).not.toHaveBeenCalled();
  });

  it("does not salvage on a silent trigger (there is no one waiting on a comment)", async () => {
    const out = await handleAgentResult(makeCtx({ output: "x" }, NEEDS_SALVAGE, true));
    expect(out.success).toBe(true);
    expect(reportProgress).not.toHaveBeenCalled();
  });
});

describe("handleAgentResult — the agent succeeded but never wrote (salvage)", () => {
  it("posts the body a failed report_progress had already assembled, verbatim", async () => {
    const out = await handleAgentResult(
      makeCtx(
        { output: "raw assistant text" },
        { ...NEEDS_SALVAGE, lastProgressBody: "  assembled body  " },
      ),
    );
    expect(out).toEqual({ success: true, output: "raw assistant text" });
    expect(reportProgress).toHaveBeenCalledWith(expect.anything(), { body: "assembled body" });
  });

  it("falls back to the agent's final text plus the todo collapsible", async () => {
    const tracker = makeTracker("<details>todos</details>");
    await handleAgentResult(
      makeCtx({ output: "the answer" }, { ...NEEDS_SALVAGE, todoTracker: tracker as never }),
    );
    expect(reportProgress).toHaveBeenCalledWith(expect.anything(), {
      body: "the answer\n\n<details>todos</details>",
    });
    // In-progress todos are rendered as complete: the run is over, so leaving
    // them spinning would misreport the final state.
    expect(tracker.renderCollapsible).toHaveBeenCalledWith({ completeInProgress: true });
  });

  it("posts the bare output when there are no todos to append", async () => {
    await handleAgentResult(makeCtx({ output: "the answer" }, NEEDS_SALVAGE));
    expect(reportProgress).toHaveBeenCalledWith(expect.anything(), { body: "the answer" });
  });

  it("drains the todo tracker BEFORE posting, so a queued render cannot clobber the salvage", async () => {
    const tracker = makeTracker();
    vi.mocked(reportProgress).mockImplementationOnce(async () => {
      calls.push("reportProgress");
      return { body: "", action: "updated" as const };
    });
    await handleAgentResult(
      makeCtx({ output: "the answer" }, { ...NEEDS_SALVAGE, todoTracker: tracker as never }),
    );
    expect(calls).toEqual(["tracker.cancel", "tracker.settled", "reportProgress"]);
  });

  it("surfaces the WRITE failure, not the generic message, when the salvage post fails", async () => {
    // The whole point: a 401 on the write must not be reported as "the agent
    // didn't report progress" — that sends the user looking in the wrong place.
    vi.mocked(reportProgress).mockRejectedValueOnce(new Error("HTTP 401"));
    const out = await handleAgentResult(makeCtx({ output: "the answer" }, NEEDS_SALVAGE));
    expect(out.success).toBe(false);
    expect(out.error).toBe("failed to deliver agent result: HTTP 401");
    expect(out.output).toBe("the answer");
    expect(reportErrorToComment).toHaveBeenCalledWith(
      expect.objectContaining({
        error: "failed to deliver agent result: HTTP 401",
        title: "Error",
      }),
    );
  });

  it("stringifies a non-Error rejection rather than printing [object Object]", async () => {
    vi.mocked(reportProgress).mockRejectedValueOnce("socket hang up");
    const out = await handleAgentResult(makeCtx({ output: "the answer" }, NEEDS_SALVAGE));
    expect(out.error).toBe("failed to deliver agent result: socket hang up");
  });

  it("still returns the failure when even the error report cannot be posted", async () => {
    // Both writes are failing (the token is dead). Throwing here would lose the
    // run's outcome entirely, so the error report is best-effort.
    vi.mocked(reportProgress).mockRejectedValueOnce(new Error("HTTP 401"));
    vi.mocked(reportErrorToComment).mockRejectedValueOnce(new Error("HTTP 401"));
    const out = await handleAgentResult(makeCtx({ output: "the answer" }, NEEDS_SALVAGE));
    expect(out.success).toBe(false);
    expect(out.error).toContain("HTTP 401");
  });

  it("fails with the agent's own error when there is nothing at all to salvage", async () => {
    const out = await handleAgentResult(
      makeCtx({ output: "", error: "agent produced no output" }, NEEDS_SALVAGE),
    );
    expect(out.success).toBe(false);
    expect(out.error).toBe("agent produced no output");
    expect(reportProgress).not.toHaveBeenCalled();
    expect(reportErrorToComment).toHaveBeenCalledWith(
      expect.objectContaining({ error: "agent produced no output" }),
    );
  });

  it("falls back to a descriptive message when the agent gave neither output nor error", async () => {
    const out = await handleAgentResult(makeCtx({ output: "", error: "" }, NEEDS_SALVAGE));
    expect(out.error).toBe("agent completed without reporting progress");
  });

  it("does not throw when the nothing-to-salvage error report itself fails", async () => {
    vi.mocked(reportErrorToComment).mockRejectedValueOnce(new Error("HTTP 500"));
    const out = await handleAgentResult(makeCtx({ output: "" }, NEEDS_SALVAGE));
    expect(out.success).toBe(false);
    expect(out.error).toBe("agent completed without reporting progress");
  });

  it("treats whitespace-only output as nothing to salvage", async () => {
    const out = await handleAgentResult(makeCtx({ output: "   \n  " }, NEEDS_SALVAGE));
    expect(out.success).toBe(false);
    expect(reportProgress).not.toHaveBeenCalled();
  });
});
