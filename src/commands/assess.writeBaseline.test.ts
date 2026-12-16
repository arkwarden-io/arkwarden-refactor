import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_FILE } from "#app/brand";
import type { Concern, ScannerOutcome } from "#app/scan/index";

const scan = vi.hoisted(() => ({
  concerns: [] as Concern[],
  outcomes: [] as ScannerOutcome[],
  disabled: new Set<string>(),
}));

// the pipeline has its own suite; here it only has to hand back a posture that
// WOULD fail the gate, so the test proves --write-baseline does not.
vi.mock("#app/mcp/assess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/assess")>()),
  runAssessmentPipeline: vi.fn(async (ctx: { payload: { cwd: string } }) => ({
    cwd: ctx.payload.cwd,
    concerns: scan.concerns,
    open: scan.concerns.filter((c) => !c.suppression),
    outcomes: scan.outcomes,
    selection: { enabled: (id: string) => !scan.disabled.has(id) },
    scorecard: { posture: "action-required", total: scan.concerns.length },
  })),
}));

const { runAssessCli } = await import("#app/commands/assess");
const { runAssessmentPipeline } = await import("#app/mcp/assess");

function concern(rule: string): Concern {
  return {
    id: rule,
    source: "checkov",
    rule_id: rule,
    severity: "high",
    category: "security",
    evidence: rule,
    location: { file: "main.tf", line: 1 },
    remediation_hint: null,
  };
}

describe("arkwarden assess --write-baseline", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "assess-baseline-"));
    scan.outcomes = [];
    scan.disabled = new Set();
    vi.mocked(runAssessmentPipeline).mockClear();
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

  it("writes the baseline, keeps a resolved ledger across writes, and never applies the gate", async () => {
    scan.concerns = [concern("checkov:CKV_AWS_18"), concern("checkov:CKV_AWS_20")];
    await runAssessCli({ args: [dir, "--write-baseline"], prog: "arkwarden-refactor" });
    scan.concerns = [concern("checkov:CKV_AWS_18")];
    await runAssessCli({ args: [dir, "--write-baseline"], prog: "arkwarden-refactor" });

    const written = JSON.parse(readFileSync(join(dir, BASELINE_FILE), "utf-8"));
    expect(written.keys).toHaveLength(1);
    expect(written.resolved).toEqual([
      expect.objectContaining({ rule_id: "checkov:CKV_AWS_20", file: "main.tf" }),
    ]);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it("accepts the open findings only, so a finding a waiver hides is new again when the waiver lapses", async () => {
    const waived: Concern = {
      ...concern("checkov:CKV_AWS_20"),
      suppression: { source: "inline", reason: "accepted", expires: "2026-01-01" },
    };
    scan.concerns = [concern("checkov:CKV_AWS_18"), waived];
    await runAssessCli({ args: [dir, "--write-baseline"], prog: "arkwarden-refactor" });

    const written = JSON.parse(readFileSync(join(dir, BASELINE_FILE), "utf-8"));
    expect(written.version).toBe(2);
    expect(written.keys).toHaveLength(1);
  });

  // a write is a full snapshot: whatever this scan did not look at would move
  // from `keys` into the resolved ledger, and later read as "reintroduced"
  describe("refuses a scan too narrow to snapshot", () => {
    function previousBaseline(): string {
      return readFileSync(join(dir, BASELINE_FILE), "utf-8");
    }

    beforeEach(async () => {
      scan.concerns = [concern("checkov:CKV_AWS_18")];
      await runAssessCli({ args: [dir, "--write-baseline"], prog: "arkwarden-refactor" });
      vi.mocked(runAssessmentPipeline).mockClear();
    });

    it("scans at the lowest severity by default", async () => {
      await runAssessCli({ args: [dir, "--write-baseline"], prog: "arkwarden-refactor" });
      expect(vi.mocked(runAssessmentPipeline).mock.calls[0]![1]).toBe("info");
    });

    it.each([[["--severity-threshold", "high"]], [["--iac-languages", "terraform"]]])(
      "refuses %j",
      async (flags) => {
        const before = previousBaseline();
        scan.concerns = [];
        await expect(
          runAssessCli({ args: [dir, "--write-baseline", ...flags], prog: "arkwarden-refactor" }),
        ).rejects.toThrow("process.exit(2)");
        expect(runAssessmentPipeline).not.toHaveBeenCalled();
        expect(previousBaseline()).toBe(before);
      },
    );

    it("accepts the flags when they do not narrow", async () => {
      await runAssessCli({
        args: [dir, "--write-baseline", "--severity-threshold", "info", "--iac-languages", "auto"],
        prog: "arkwarden-refactor",
      });
      expect(process.exit).not.toHaveBeenCalled();
    });

    it("refuses when a selected scanner did not run", async () => {
      const before = previousBaseline();
      scan.concerns = [];
      scan.outcomes = [
        { source: "checkov", ran: false, skipped_reason: "checkov not installed", concerns: [] },
      ];
      await expect(
        runAssessCli({ args: [dir, "--write-baseline"], prog: "arkwarden-refactor" }),
      ).rejects.toThrow("process.exit(2)");
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("checkov (checkov not installed)"),
      );
      expect(previousBaseline()).toBe(before);
    });

    it("writes when the scanner that did not run was turned off by the selection", async () => {
      scan.disabled = new Set(["tflint"]);
      scan.outcomes = [
        { source: "tflint", ran: false, skipped_reason: "licence-gated", concerns: [] },
      ];
      await runAssessCli({ args: [dir, "--write-baseline"], prog: "arkwarden-refactor" });
      expect(process.exit).not.toHaveBeenCalled();
    });
  });
});
