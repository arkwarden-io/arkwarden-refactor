import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type InfraweaverTool,
  PROGRESS_HEARTBEAT_MS,
  withProgressHeartbeat,
} from "#app/mcp/shared";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function slowTool(finish: Promise<string>): InfraweaverTool {
  return { name: "terraform_scan", description: "", execute: () => finish } as InfraweaverTool;
}

describe("withProgressHeartbeat", () => {
  it("reports increasing progress while a tool runs, and stops when it returns", async () => {
    let resolve!: (v: string) => void;
    const tool = withProgressHeartbeat(slowTool(new Promise((r) => (resolve = r))));
    const reportProgress = vi.fn(async (_progress: { progress: number }) => {});

    const call = tool.execute?.({}, { reportProgress } as never);
    await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 2 + 1);
    resolve("done");
    await expect(call).resolves.toBe("done");
    await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 3);

    const sent = reportProgress.mock.calls.map(([p]) => p.progress);
    expect(sent).toEqual([30, 60]);
  });

  it("stops when the tool throws", async () => {
    const tool = withProgressHeartbeat({
      name: "terraform_plan",
      description: "",
      execute: async () => {
        throw new Error("init failed");
      },
    } as InfraweaverTool);
    const reportProgress = vi.fn(async (_progress: { progress: number }) => {});

    await expect(tool.execute?.({}, { reportProgress } as never)).rejects.toThrow("init failed");
    await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 2);

    expect(reportProgress).not.toHaveBeenCalled();
  });
});
