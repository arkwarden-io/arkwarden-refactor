import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "#app/mcp/server";

const shellMock = vi.hoisted(() => vi.fn());

vi.mock("@infraweaver-io/sandbox/shell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@infraweaver-io/sandbox/shell")>();
  return { ...actual, $: shellMock };
});

import { runStartSha, withChangedFilesMemo } from "#app/mcp/guardrails";

const ctx = () =>
  ({
    toolState: { initialHead: { kind: "branch", name: "main" }, initialSha: "abc123" },
    payload: {},
  }) as unknown as ToolContext;

const revParses = () => shellMock.mock.calls.filter((c) => c[1]?.[0] === "rev-parse").length;

describe("runStartSha inside a push's gate sequence", () => {
  beforeEach(() => {
    shellMock.mockReset();
    shellMock.mockReturnValue("fullsha");
  });

  it("asks git once for every gate in the scope", () => {
    const c = ctx();
    withChangedFilesMemo(c, () => {
      expect(runStartSha(c)).toBe("fullsha");
      expect(runStartSha(c)).toBe("fullsha");
      expect(runStartSha(c)).toBe("fullsha");
    });
    expect(revParses()).toBe(1);
  });

  it("asks again outside a scope, and again in the next one", () => {
    const c = ctx();
    runStartSha(c);
    runStartSha(c);
    expect(revParses()).toBe(2);
    withChangedFilesMemo(c, () => runStartSha(c));
    withChangedFilesMemo(c, () => runStartSha(c));
    expect(revParses()).toBe(4);
  });

  it("does not keep a failed answer", () => {
    const c = ctx();
    shellMock.mockImplementationOnce(() => {
      throw new Error("bad object");
    });
    withChangedFilesMemo(c, () => {
      expect(runStartSha(c)).toBeNull();
      expect(runStartSha(c)).toBe("fullsha");
      expect(runStartSha(c)).toBe("fullsha");
    });
    expect(revParses()).toBe(2);
  });
});
