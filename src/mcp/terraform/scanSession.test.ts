import { describe, expect, it } from "vitest";
import {
  createScanSession,
  fullyScannedDelta,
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

describe("fullyScannedDelta", () => {
  const delta = {
    introduced: [],
    resolved: [],
    unchanged: [],
  } as unknown as NonNullable<ScanSession["gateDelta"]>;

  it("returns the delta only when the scan covered everything", () => {
    expect(fullyScannedDelta({ gateDelta: delta, gateCoverage: { gaps: [] } })).toBe(delta);
  });

  it("returns nothing when a scanner did not run, even on both sides", () => {
    expect(
      fullyScannedDelta({ gateDelta: delta, gateCoverage: { gaps: ["trivy did not run"] } }),
    ).toBeUndefined();
  });

  it("returns nothing when coverage was never recorded or the gate is inconclusive", () => {
    expect(fullyScannedDelta({ gateDelta: delta })).toBeUndefined();
    expect(
      fullyScannedDelta({
        gateDelta: delta,
        gateCoverage: { gaps: [] },
        gateInconclusive: ["findings scan failed: x"],
      }),
    ).toBeUndefined();
  });

  it("returns nothing without a delta", () => {
    expect(fullyScannedDelta({ gateCoverage: { gaps: [] } })).toBeUndefined();
  });
});
