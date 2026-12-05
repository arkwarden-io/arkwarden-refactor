import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScannerOutcome } from "#app/mcp/terraform/types";

const scan = vi.hoisted(() => ({
  posture: "clean" as "clean" | "advisory" | "action-required",
  outcomes: [] as ScannerOutcome[],
  disabled: new Set<string>(),
}));

vi.mock("#app/mcp/assess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/assess")>();
  const { buildCrosswalkReport } = await import("#app/mcp/crosswalk");
  const { buildVerificationSummary } = await import("#app/mcp/terraform/verification");
  return {
    ...actual,
    runAssessmentPipeline: vi.fn(async (ctx: { payload: { cwd: string } }) => ({
      cwd: ctx.payload.cwd,
      concerns: [],
      outcomes: scan.outcomes,
      selection: { enabled: (id: string) => !scan.disabled.has(id) },
      // a real, empty scorecard (the markdown renderer reads by_severity,
      // cyber_essentials and languages); only the posture under test is forced
      scorecard: {
        ...actual.buildAssessment([], buildCrosswalkReport([]), buildVerificationSummary([], [])),
        posture: scan.posture,
      },
    })),
  };
});

const { missingScanners, runAssessCli } = await import("#app/commands/assess");

const notRun = (source: ScannerOutcome["source"], why: string): ScannerOutcome => ({
  source,
  ran: false,
  skipped_reason: why,
  concerns: [],
});

describe("missingScanners", () => {
  it("names an enabled scanner that did not run, and ignores one the selection turned off", () => {
    const outcomes: ScannerOutcome[] = [
      notRun("trivy", "trivy not installed"),
      notRun("tflint", "disabled by tools_enabled"),
      { source: "checkov", ran: true, concerns: [] },
    ];
    const missing = missingScanners(outcomes, { enabled: (id) => id !== "tflint" });
    expect(missing.map((o) => o.source)).toEqual(["trivy"]);
  });
});

describe("arkwarden assess — a scanner that never ran is not a clean gate", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "assess-missing-"));
    scan.posture = "clean";
    scan.outcomes = [];
    scan.disabled = new Set();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("exits 2 on a clean posture when an enabled scanner did not run", async () => {
    scan.outcomes = [notRun("trivy", "trivy not installed")];
    await expect(runAssessCli({ args: [dir], prog: "arkwarden-refactor" })).rejects.toThrow(
      "process.exit(2)",
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("trivy (trivy not installed) did not run"),
    );
  });

  it("names the gap on stderr even with --quiet", async () => {
    scan.outcomes = [notRun("checkov", "checkov not installed")];
    await expect(
      runAssessCli({ args: [dir, "--quiet"], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit(2)");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("checkov"));
  });

  it("still exits 1 when the findings that were found fail the gate", async () => {
    scan.posture = "action-required";
    scan.outcomes = [notRun("trivy", "trivy not installed")];
    await expect(runAssessCli({ args: [dir], prog: "arkwarden-refactor" })).rejects.toThrow(
      "process.exit(1)",
    );
  });

  it("--allow-missing-scanners exits 0 but still warns", async () => {
    scan.outcomes = [notRun("trivy", "trivy not installed")];
    await runAssessCli({ args: [dir, "--allow-missing-scanners"], prog: "arkwarden-refactor" });
    expect(process.exit).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("warning"));
  });

  it("exits 0 when every scanner ran, or the one that did not was turned off", async () => {
    scan.disabled = new Set(["tflint"]);
    scan.outcomes = [
      { source: "trivy", ran: true, concerns: [] },
      notRun("tflint", "disabled by tools_enabled"),
    ];
    await runAssessCli({ args: [dir], prog: "arkwarden-refactor" });
    expect(process.exit).not.toHaveBeenCalled();
  });
});
