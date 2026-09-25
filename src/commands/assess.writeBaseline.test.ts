import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_FILE } from "#app/brand";
import type { Concern } from "#app/mcp/terraform/types";

const scan = vi.hoisted(() => ({ concerns: [] as Concern[] }));

// the pipeline has its own suite; here it only has to hand back a posture that
// WOULD fail the gate, so the test proves --write-baseline does not.
vi.mock("#app/mcp/assess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/assess")>()),
  runAssessmentPipeline: vi.fn(async (ctx: { payload: { cwd: string } }) => ({
    cwd: ctx.payload.cwd,
    concerns: scan.concerns,
    scorecard: { posture: "action-required", total: scan.concerns.length },
  })),
}));

const { runAssessCli } = await import("#app/commands/assess");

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

describe("infraweaver assess --write-baseline", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "assess-baseline-"));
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
    await runAssessCli({ args: [dir, "--write-baseline"], prog: "infraweaver" });
    scan.concerns = [concern("checkov:CKV_AWS_18")];
    await runAssessCli({ args: [dir, "--write-baseline"], prog: "infraweaver" });

    const written = JSON.parse(readFileSync(join(dir, BASELINE_FILE), "utf-8"));
    expect(written.keys).toHaveLength(1);
    expect(written.resolved).toEqual([
      expect.objectContaining({ rule_id: "checkov:CKV_AWS_20", file: "main.tf" }),
    ]);
    expect(process.exit).not.toHaveBeenCalled();
  });
});
