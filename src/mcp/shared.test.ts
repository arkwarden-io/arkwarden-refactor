import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ArkwardenTool,
  execute,
  PROGRESS_HEARTBEAT_MS,
  withProgressHeartbeat,
} from "#app/mcp/shared";
import { log } from "#app/utils/cli";
import { setTranscriptNamed } from "#app/utils/transcriptDetail";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function slowTool(finish: Promise<string>): ArkwardenTool {
  return { name: "terraform_scan", description: "", execute: () => finish } as ArkwardenTool;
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
    } as ArkwardenTool);
    const reportProgress = vi.fn(async (_progress: { progress: number }) => {});

    await expect(tool.execute?.({}, { reportProgress } as never)).rejects.toThrow("init failed");
    await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 2);

    expect(reportProgress).not.toHaveBeenCalled();
  });
});

describe("execute's error log", () => {
  afterEach(() => setTranscriptNamed(false));

  for (const named of [false, true]) {
    it(`${named ? "logs" : "keeps out of the info log"} a tool's error message (transcript named: ${named})`, async () => {
      setTranscriptNamed(named);
      const info = vi.spyOn(log, "info").mockImplementation(() => {});
      const debug = vi.spyOn(log, "debug").mockImplementation(() => {});
      try {
        const run = execute(async () => {
          throw new Error("unread TOC regions: modules/iam/main.tf (4 lines, 1-4)");
        }, "create_pull_request_review");
        await run({});
        const text = info.mock.calls.map((c) => String(c[0])).join("\n");
        expect(text.includes("modules/iam/main.tf")).toBe(named);
        expect(text).toContain("[create_pull_request_review] error");
        if (!named) {
          expect(debug.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
            "modules/iam/main.tf",
          );
        }
      } finally {
        info.mockRestore();
        debug.mockRestore();
      }
    });
  }
});
