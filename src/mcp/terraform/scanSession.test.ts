import { describe, expect, it } from "vitest";
import {
  createScanSession,
  hasBaseline,
  type ScanSession,
  scanSessionOf,
} from "#app/mcp/terraform/scanSession";

describe("createScanSession", () => {
  it("returns a fresh empty session", () => {
    expect(createScanSession()).toEqual({});
  });
});

describe("scanSessionOf", () => {
  it("returns the existing session by reference (writes flow back to the toolState)", () => {
    const session: ScanSession = { lastBlastTier: "low" };
    const toolState = { scanSession: session };
    const got = scanSessionOf(toolState);
    expect(got).toBe(session);
    got.lastIdempotent = true;
    expect(toolState.scanSession.lastIdempotent).toBe(true);
  });

  it("lazily creates the session on a toolState that has none", () => {
    const toolState: { scanSession?: ScanSession } = {};
    const got = scanSessionOf(toolState);
    expect(got).toEqual({});
    expect(toolState.scanSession).toBe(got);
    got.baselineConcernIds = ["a"];
    expect(toolState.scanSession?.baselineConcernIds).toEqual(["a"]);
  });
});

describe("hasBaseline", () => {
  it("is false before a scan captured a baseline", () => {
    expect(hasBaseline({})).toBe(false);
  });

  it("is true once either the line-independent keys or the raw ids are present", () => {
    expect(hasBaseline({ baselineConcernKeys: [] })).toBe(true);
    expect(hasBaseline({ baselineConcernIds: [] })).toBe(true);
  });
});
