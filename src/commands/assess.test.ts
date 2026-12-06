import { describe, expect, it } from "vitest";
import { ASSESS_EXIT, gateFails, gateVerdict } from "#app/commands/assess";

/**
 * The exit-code mapping IS this command's product: a CI gate that exits 0 on a
 * tree it should have failed is worse than no gate, because the pipeline now
 * carries a green tick that means nothing. These pin the contract without
 * running a scan.
 */
describe("assess gate — posture → exit code", () => {
  it("fails only on action-required by default", () => {
    expect(gateFails("action-required", "action-required")).toBe(true);
    expect(gateFails("advisory", "action-required")).toBe(false);
    expect(gateFails("clean", "action-required")).toBe(false);
  });

  it("fails on anything but clean under --fail-on advisory", () => {
    expect(gateFails("action-required", "advisory")).toBe(true);
    expect(gateFails("advisory", "advisory")).toBe(true);
    expect(gateFails("clean", "advisory")).toBe(false);
  });

  it("never fails under --fail-on never (report-only mode)", () => {
    for (const posture of ["action-required", "advisory", "clean"] as const) {
      expect(gateFails(posture, "never")).toBe(false);
    }
  });

  /**
   * A pipeline must be able to tell "you failed the gate" from "the gate could
   * not run". Collapsing them would let a typo'd flag read as a clean tree.
   */
  it("keeps the usage exit code distinct from the gate-failure one", () => {
    expect(ASSESS_EXIT.USAGE).not.toBe(ASSESS_EXIT.GATE_FAILED);
    expect(ASSESS_EXIT.OK).toBe(0);
    expect(ASSESS_EXIT.GATE_FAILED).toBe(1);
    expect(ASSESS_EXIT.USAGE).toBe(2);
  });
});

describe("assess --report-to — the verdict posted to the pull request", () => {
  it("matches the exit code: fail beats a missing scanner, which is inconclusive unless allowed", () => {
    expect(gateVerdict(true, 1, false)).toBe("fail");
    expect(gateVerdict(false, 1, false)).toBe("inconclusive");
    expect(gateVerdict(false, 1, true)).toBe("pass");
    expect(gateVerdict(false, 0, false)).toBe("pass");
  });
});
