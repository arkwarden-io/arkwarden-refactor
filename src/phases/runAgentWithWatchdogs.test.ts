/**
 * Phase-4 tests — the agent run and the four bounds around it.
 *
 * Mostly the safety-net handshake, which is the part with real state: two flags
 * and four transitions, whose failure mode (a re-prompt landing on a dead MCP
 * server) is documented at the production site.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Agent, AgentRunContext } from "#app/agents/shared";
import type { ToolContext } from "#app/mcp/server";
import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { ResolvedInstructions } from "#app/utils/prompt/instructions";

vi.mock("#app/mcp/comment", () => ({ reportProgress: vi.fn(async () => {}) }));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("@arkwarden/ci/diffCoverage", () => ({
  recordDiffReadFromToolUse: vi.fn(() => false),
  recordDiffReadFromToolResult: vi.fn(() => false),
}));
vi.mock("@arkwarden/sandbox/exitHandler", () => ({ onExitSignal: vi.fn() }));
vi.mock("#app/utils/agent/codexHome", () => ({ ARKWARDEN_DATA_DIR: "/var/lib/arkwarden" }));
vi.mock("#app/utils/prompt/todoTracking", () => ({
  createTodoTracker: vi.fn(() => ({
    cancel: vi.fn(),
    update: vi.fn(),
    flush: vi.fn(async () => {}),
  })),
}));

vi.mock("#app/utils/run/jobDeadline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/utils/run/jobDeadline")>()),
  resolveJobDeadline: vi.fn(async () => undefined),
}));

import { reportProgress } from "#app/mcp/comment";
import { type RunTeardownHandles, runAgentWithWatchdogs } from "#app/phases/runAgentWithWatchdogs";
import { log } from "#app/utils/cli";
import { JOB_DEADLINE_RESERVE_MS, resolveJobDeadline } from "#app/utils/run/jobDeadline";

/** Captured from the agent stub so a test can drive the watchdog callbacks. */
let runCtx: AgentRunContext | undefined;

function makeAgent(run: (ctx: AgentRunContext) => Promise<unknown>): Agent {
  return {
    name: "opencode",
    install: vi.fn(async () => "/bin/opencode"),
    run: vi.fn(async (ctx: AgentRunContext) => {
      runCtx = ctx;
      return (await run(ctx)) as never;
    }),
  } as unknown as Agent;
}

function freshHandles(): RunTeardownHandles {
  return { activityTimeout: null, safetyNetTimer: undefined, todoTracker: undefined };
}

function makeParams(over: Record<string, unknown> = {}) {
  const toolState = { todoTracker: undefined, diffCoverage: undefined } as unknown as ToolState;
  const toolContext = { toolState } as unknown as ToolContext;
  return {
    agent: makeAgent(async () => ({ success: true })),
    payload: {
      maxRunTokens: undefined,
      maxRunCostUsd: undefined,
      timeout: undefined,
    } as unknown as ResolvedPayload,
    toolContext,
    toolState,
    instructions: { full: "", user: "", event: "" } as unknown as ResolvedInstructions,
    resolvedModel: "claude-opus-5",
    mcpServerUrl: "http://127.0.0.1:1234",
    mcpServerToken: "tok",
    tmpdir: "/tmp/iw",
    subagentDeniedTools: [],
    vertexCredentials: undefined,
    apiToken: "api",
    stopToolPlane: vi.fn(async () => {}),
    isProgressDisabled: () => false,
    handles: freshHandles(),
    ...over,
  } as Parameters<typeof runAgentWithWatchdogs>[0];
}

beforeEach(() => {
  runCtx = undefined;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("phase 4 — teardown handles", () => {
  it("publishes the activity timeout and todo tracker BEFORE the agent runs", async () => {
    const handles = freshHandles();
    let seenAtRunTime: { timeout: unknown; tracker: unknown } | undefined;
    const params = makeParams({
      handles,
      agent: makeAgent(async () => {
        seenAtRunTime = { timeout: handles.activityTimeout, tracker: handles.todoTracker };
        return { success: true };
      }),
    });

    await runAgentWithWatchdogs(params);

    // Reachable while the agent runs is what lets main()'s catch tear them down.
    expect(seenAtRunTime?.timeout).not.toBeNull();
    expect(seenAtRunTime?.tracker).toBeDefined();
  });

  it("leaves the handles populated when the agent rejects", async () => {
    const handles = freshHandles();
    const params = makeParams({
      handles,
      agent: makeAgent(async () => {
        throw new Error("agent exploded");
      }),
    });

    await expect(runAgentWithWatchdogs(params)).rejects.toThrow("agent exploded");
    // A return value cannot carry these out of a call that never returned.
    expect(handles.activityTimeout).not.toBeNull();
    expect(handles.todoTracker).toBeDefined();
    handles.activityTimeout?.stop();
  });
});

describe("phase 4 — inner-activity safety net", () => {
  it("arms the net WITHOUT tearing down the MCP server", async () => {
    const stopToolPlane = vi.fn(async () => {});
    const handles = freshHandles();
    const params = makeParams({
      handles,
      stopToolPlane,
      agent: makeAgent(async (ctx) => {
        ctx.onActivityTimeout?.();
        return { success: true };
      }),
    });

    await runAgentWithWatchdogs(params);

    // Deferred so a re-prompt still finds a live MCP server.
    expect(stopToolPlane).not.toHaveBeenCalled();
    expect(handles.safetyNetTimer).toBeDefined();
    expect(log.info).toHaveBeenCalledWith(
      "» inner activity timeout fired — starting 5min safety-net timer",
    );
    if (handles.safetyNetTimer) clearTimeout(handles.safetyNetTimer);
    handles.activityTimeout?.stop();
  });

  it("is idempotent — a second inner timeout does not re-arm", async () => {
    const handles = freshHandles();
    const params = makeParams({
      handles,
      agent: makeAgent(async (ctx) => {
        ctx.onActivityTimeout?.();
        const first = handles.safetyNetTimer;
        ctx.onActivityTimeout?.();
        expect(handles.safetyNetTimer).toBe(first);
        return { success: true };
      }),
    });

    await runAgentWithWatchdogs(params);
    if (handles.safetyNetTimer) clearTimeout(handles.safetyNetTimer);
    handles.activityTimeout?.stop();
  });

  it("stands the net down when a turn recovers, and re-arms on the next stall", async () => {
    const handles = freshHandles();
    const params = makeParams({
      handles,
      agent: makeAgent(async (ctx) => {
        ctx.onActivityTimeout?.();
        expect(handles.safetyNetTimer).toBeDefined();

        ctx.onTurnRecovered?.();
        // Cleared, not merely ignored — an armed net would force-exit a live run.
        expect(handles.safetyNetTimer).toBeUndefined();

        // The watchdog fires per turn, so re-arming must still work.
        ctx.onActivityTimeout?.();
        expect(handles.safetyNetTimer).toBeDefined();
        return { success: true };
      }),
    });

    await runAgentWithWatchdogs(params);
    expect(log.info).toHaveBeenCalledWith(
      "» inner activity safety net stood down — turn recovered",
    );
    if (handles.safetyNetTimer) clearTimeout(handles.safetyNetTimer);
    handles.activityTimeout?.stop();
  });

  it("does nothing on a recovery that was never preceded by a stall", async () => {
    const handles = freshHandles();
    const params = makeParams({
      handles,
      agent: makeAgent(async (ctx) => {
        ctx.onTurnRecovered?.();
        return { success: true };
      }),
    });

    await runAgentWithWatchdogs(params);
    expect(handles.safetyNetTimer).toBeUndefined();
    expect(log.info).not.toHaveBeenCalledWith(
      "» inner activity safety net stood down — turn recovered",
    );
    handles.activityTimeout?.stop();
  });
});

describe("phase 4 — progress callback", () => {
  it("suppresses tracker writes once main() disables progress", async () => {
    let disabled = false;
    const params = makeParams({ isProgressDisabled: () => disabled });
    await runAgentWithWatchdogs(params);

    const onUpdate = vi.mocked((await import("#app/utils/prompt/todoTracking")).createTodoTracker)
      .mock.calls[0]?.[0];
    expect(onUpdate).toBeDefined();

    await onUpdate?.("a body");
    expect(reportProgress).toHaveBeenCalledTimes(1);

    disabled = true;
    await onUpdate?.("another body");
    // Read live, not captured at construction — main() flips this in its catch.
    expect(reportProgress).toHaveBeenCalledTimes(1);
    params.handles.activityTimeout?.stop();
  });

  it("swallows a failing progress report rather than failing the run", async () => {
    vi.mocked(reportProgress).mockRejectedValueOnce(new Error("github 503"));
    const params = makeParams();
    await runAgentWithWatchdogs(params);

    const onUpdate = vi.mocked((await import("#app/utils/prompt/todoTracking")).createTodoTracker)
      .mock.calls[0]?.[0];
    await expect(onUpdate?.("a body")).resolves.toBeUndefined();
    params.handles.activityTimeout?.stop();
  });
});

describe("phase 4 — agent wiring", () => {
  it("denies the arkwarden data dir, plus the vertex secret dir when present", async () => {
    await runAgentWithWatchdogs(
      makeParams({ vertexCredentials: { secretDir: "/tmp/vertex" } }),
    ).then((r) => r);
    expect(runCtx?.secretDenyPaths).toEqual(["/var/lib/arkwarden", "/tmp/vertex"]);
  });

  it("denies only the arkwarden data dir when there are no vertex credentials", async () => {
    await runAgentWithWatchdogs(makeParams());
    expect(runCtx?.secretDenyPaths).toEqual(["/var/lib/arkwarden"]);
  });

  it("logs both quotas as disabled when the inputs are zero", async () => {
    await runAgentWithWatchdogs(
      makeParams({
        payload: {
          maxRunTokens: 0,
          maxRunCostUsd: 0,
          timeout: undefined,
        } as unknown as ResolvedPayload,
      }),
    );
    const lines = vi.mocked(log.info).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith("» run token quota: disabled"))).toBe(true);
    expect(lines.some((l) => l.startsWith("» run cost quota: disabled"))).toBe(true);
  });

  it("hands the agent a call cap only when max_llm_calls is set, and says so in the log", async () => {
    await runAgentWithWatchdogs(makeParams());
    expect(runCtx?.callCap).toBeUndefined();
    const unsetLines = vi.mocked(log.info).mock.calls.map((c) => String(c[0]));
    expect(unsetLines.some((l) => l.startsWith("» run model-call cap"))).toBe(false);

    vi.mocked(log.info).mockClear();
    await runAgentWithWatchdogs(
      makeParams({
        payload: { maxLlmCalls: 40, timeout: undefined } as unknown as ResolvedPayload,
      }),
    );
    expect(runCtx?.callCap?.limit).toBe(40);
    const lines = vi.mocked(log.info).mock.calls.map((c) => String(c[0]));
    expect(lines).toContain("» run model-call cap: 40 calls");
  });

  it("says how the token quota counts cache reads", async () => {
    await runAgentWithWatchdogs(
      makeParams({
        payload: {
          maxRunTokens: 2_000_000,
          maxRunCostUsd: 0,
          timeout: undefined,
        } as unknown as ResolvedPayload,
      }),
    );
    const lines = vi.mocked(log.info).mock.calls.map((c) => String(c[0]));
    const line = lines.find((l) => l.startsWith("» run token quota:"));
    expect(line).toContain("2,000,000 tokens");
    expect(line).toContain("a token read from the prompt cache counts as a tenth");
    expect(line).not.toContain("billable");
  });
});

describe("phase 4 — the job's own deadline", () => {
  const MINUTE = 60_000;

  it("tells the finalisation steps where the job's own limit falls", async () => {
    const now = Date.now();
    vi.mocked(resolveJobDeadline).mockResolvedValueOnce({
      atMs: now + 18 * MINUTE,
      timeoutMinutes: 20,
      startedAtMs: now - 3 * MINUTE,
      startedFrom: "runner-process",
    });
    const params = makeParams();
    await runAgentWithWatchdogs(params);
    expect(params.toolState.jobEndsAtMs).toBe(now + 18 * MINUTE + JOB_DEADLINE_RESERVE_MS);
  });

  it("tells the agent when its time ends: the shorter of the run timer and the job's deadline", async () => {
    const now = Date.now();
    vi.mocked(resolveJobDeadline).mockResolvedValueOnce({
      atMs: now + 18 * MINUTE,
      timeoutMinutes: 20,
      startedAtMs: now - 3 * MINUTE,
      startedFrom: "runner-process",
    });
    await runAgentWithWatchdogs(
      makeParams({ payload: { timeout: "1h" } as unknown as ResolvedPayload }),
    );
    expect(runCtx?.runEndsAtMs).toBe(now + 18 * MINUTE);
    await runAgentWithWatchdogs(
      makeParams({ payload: { timeout: "5m" } as unknown as ResolvedPayload }),
    );
    expect(runCtx?.runEndsAtMs).toBe(now + 5 * MINUTE);
  });

  it("gives the agent no end when neither the timer nor a deadline bounds it", async () => {
    await runAgentWithWatchdogs(
      makeParams({ payload: { timeout: "none" } as unknown as ResolvedPayload }),
    );
    expect(runCtx?.runEndsAtMs).toBeUndefined();
  });

  it("leaves the end unset when the job's limit is not found", async () => {
    const params = makeParams();
    await runAgentWithWatchdogs(params);
    expect(params.toolState.jobEndsAtMs).toBeUndefined();
  });

  it("ends a hung run ahead of the job's timeout-minutes, under a longer run timer", async () => {
    const now = Date.now();
    vi.mocked(resolveJobDeadline).mockResolvedValueOnce({
      atMs: now + 18 * MINUTE,
      timeoutMinutes: 20,
      startedAtMs: now - 3 * MINUTE,
      startedFrom: "runner-process",
    });
    const handles = freshHandles();
    const params = makeParams({
      handles,
      payload: { timeout: "1h" } as unknown as ResolvedPayload,
      agent: makeAgent(() => new Promise(() => {})),
    });

    const run = runAgentWithWatchdogs(params);
    const assertion = expect(run).rejects.toThrow(
      /^run stopped ahead of the job's timeout-minutes \(20\)/,
    );
    await vi.advanceTimersByTimeAsync(18 * MINUTE);
    await assertion;
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("job timeout-minutes is 20, 3 min used"),
    );
    handles.activityTimeout?.stop();
  });

  it("aborts the agent's signal once the deadline ends the run, so a stranded agent spawns nothing", async () => {
    const now = Date.now();
    vi.mocked(resolveJobDeadline).mockResolvedValueOnce({
      atMs: now + 18 * MINUTE,
      timeoutMinutes: 20,
      startedAtMs: now - 3 * MINUTE,
      startedFrom: "runner-process",
    });
    const handles = freshHandles();
    const params = makeParams({
      handles,
      payload: { timeout: "1h" } as unknown as ResolvedPayload,
      agent: makeAgent(() => new Promise(() => {})),
    });

    const run = runAgentWithWatchdogs(params);
    const assertion = expect(run).rejects.toThrow(/^run stopped ahead of the job/);
    await vi.advanceTimersByTimeAsync(0);
    const signal = runCtx?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(18 * MINUTE);
    await assertion;
    expect(signal?.aborted).toBe(true);
    handles.activityTimeout?.stop();
  });

  it("leaves the run timer alone when the deadline cannot be found", async () => {
    const handles = freshHandles();
    const params = makeParams({ handles, agent: makeAgent(async () => ({ success: true })) });
    await expect(runAgentWithWatchdogs(params)).resolves.toEqual({ result: { success: true } });
    handles.activityTimeout?.stop();
  });

  it("never lets a failure to find it fail the run", async () => {
    vi.mocked(resolveJobDeadline).mockRejectedValueOnce(new Error("api down"));
    const handles = freshHandles();
    const params = makeParams({ handles, agent: makeAgent(async () => ({ success: true })) });
    await expect(runAgentWithWatchdogs(params)).resolves.toEqual({ result: { success: true } });
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining("api down"));
    handles.activityTimeout?.stop();
  });
});
