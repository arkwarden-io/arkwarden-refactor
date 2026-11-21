import { CostQuotaExceededError, createCostQuota } from "@infraweaver-io/models/costQuota";
import { createTokenQuota, TokenQuotaExceededError } from "@infraweaver-io/models/tokenQuota";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchRecorder } from "#app/agents/dispatchMetrics";
import {
  announceSubagentDispatch,
  cancelTodosOnProgressReport,
  logAssistantText,
  logToolCall,
  observeCostQuota,
  observeTokenQuota,
  pushRolling,
  settleTodoTracker,
} from "#app/agents/harness";
import { REVIEWER_AGENT_NAME } from "#app/agents/reviewer";
import { SessionLabeler } from "#app/agents/sessionLabeler";
import { log } from "#app/utils/cli";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";

vi.mock("#app/utils/cli", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/cli")>();
  return {
    ...actual,
    log: { ...actual.log, info: vi.fn(), debug: vi.fn(), box: vi.fn() },
  };
});

beforeEach(() => vi.clearAllMocks());

const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 };

describe("observeTokenQuota", () => {
  it("stops the run with a token-quota error once the ceiling is reached", () => {
    const stop = vi.fn();
    const quota = createTokenQuota(100);
    observeTokenQuota({ quota, source: "a", usage, label: "run", stop });
    expect(stop).toHaveBeenCalledOnce();
    expect(stop.mock.calls[0]?.[0]).toBeInstanceOf(TokenQuotaExceededError);
    expect(log.info).toHaveBeenCalledWith(`» run: ${quota.gap()}`);
  });

  it("does nothing below the ceiling or without a quota", () => {
    const stop = vi.fn();
    observeTokenQuota({ quota: createTokenQuota(1e9), source: "a", usage, label: "run", stop });
    observeTokenQuota({ quota: undefined, source: "a", usage, label: "run", stop });
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("observeCostQuota", () => {
  it("stops the run with a cost-quota error once the ceiling is reached", () => {
    const stop = vi.fn();
    observeCostQuota({ quota: createCostQuota(1), source: "a", costUsd: 2, label: "run", stop });
    expect(stop.mock.calls[0]?.[0]).toBeInstanceOf(CostQuotaExceededError);
  });

  it("charges only the increase under one source key", () => {
    const stop = vi.fn();
    const quota = createCostQuota(1.5);
    observeCostQuota({ quota, source: "a", costUsd: 1, label: "run", stop });
    observeCostQuota({ quota, source: "a", costUsd: 1, label: "run", stop });
    expect(stop).not.toHaveBeenCalled();
    observeCostQuota({ quota, source: "b", costUsd: 1, label: "run", stop });
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("tool and text logging", () => {
  it("logs a tool call with its input, or empty parentheses without one", () => {
    logToolCall("orchestrator", "read", { path: "a.tf" });
    logToolCall("orchestrator", "read", {});
    expect(vi.mocked(log.info).mock.calls.map((c) => c[0])).toEqual([
      expect.stringContaining("» read("),
      "» read()",
    ]);
  });

  it("titles a subagent's text box with its label, the orchestrator's with the run label", () => {
    logAssistantText("Infraweaver", "orchestrator", "hi");
    logAssistantText("Infraweaver", "lens:iam", "hi");
    expect(vi.mocked(log.box).mock.calls.map((c) => c[1])).toEqual([
      { title: "Infraweaver" },
      { title: "Infraweaver [lens:iam]" },
    ]);
  });
});

describe("announceSubagentDispatch", () => {
  it("binds the label, counts the dispatch and logs it", () => {
    const labeler = new SessionLabeler();
    const dispatchMetrics = new DispatchRecorder();
    const label = announceSubagentDispatch({
      label: "orchestrator",
      labeler,
      input: { description: "iam review", subagent_type: REVIEWER_AGENT_NAME },
      toolUseId: "toolu_1",
      dispatchMetrics,
    });
    expect(labeler.labelFor("s1", "toolu_1")).toBe(label);
    expect(dispatchMetrics.tally().dispatches).toBe(1);
    expect(log.info).toHaveBeenCalledWith(
      `» dispatching subagent: ${label} (subagent_type=${REVIEWER_AGENT_NAME})`,
    );
  });
});

describe("todo tracking", () => {
  const tracker = () => ({ cancel: vi.fn(), flush: vi.fn() }) as unknown as TodoTracker;

  it("cancels on an explicit report_progress call only", () => {
    const t = tracker();
    cancelTodosOnProgressReport(t, "infraweaver_read_file");
    expect(t.cancel).not.toHaveBeenCalled();
    cancelTodosOnProgressReport(t, "infraweaver_report_progress");
    expect(t.cancel).toHaveBeenCalledOnce();
  });

  it("flushes a successful run and cancels a failed one", async () => {
    const ok = tracker();
    await settleTodoTracker(ok, true);
    expect(ok.flush).toHaveBeenCalledOnce();
    const failed = tracker();
    await settleTodoTracker(failed, false);
    expect(failed.cancel).toHaveBeenCalledOnce();
    await expect(settleTodoTracker(undefined, true)).resolves.toBeUndefined();
  });
});

describe("pushRolling", () => {
  it("keeps only the newest lines", () => {
    const buffer: string[] = [];
    for (const line of ["a", "b", "c", "d"]) pushRolling(buffer, line, 3);
    expect(buffer).toEqual(["b", "c", "d"]);
  });
});
