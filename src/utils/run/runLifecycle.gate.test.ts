/**
 * The findings gate from the gate scan to the `findings-gate` output, with nothing between them
 * mocked: the real threshold, the real lineage keys and the real baseline reading and writing. The
 * gate-output tests in `runLifecycle.test.ts` stub `evaluateGate`, so they pin what the lifecycle
 * does with a verdict and none of what decides it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as core from "@actions/core";
import { writeHarnessFile } from "@arkwarden/sandbox/seal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchRecorder } from "#app/agents/dispatchMetrics";
import type { AgentResult } from "#app/agents/shared";
import type { LocalToolContext } from "#app/mcp/localContext";
import type { ToolContext } from "#app/mcp/server";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import {
  buildConcern,
  type Concern,
  concernKeyOf,
  parseToolSelection,
  runScanners,
  type ScanScanners,
  type Severity,
  writeBaseline,
} from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { finalizeSuccessRun } from "#app/utils/run/runLifecycle";

vi.mock("#app/utils/cloud/runContext", () => ({ cloudScopeNotice: () => undefined }));
vi.mock("#app/utils/github/reviewCleanup", () => ({ postReviewCleanup: vi.fn(async () => {}) }));
vi.mock("#app/utils/github/prSummary", () => ({ persistSummary: vi.fn(async () => {}) }));
vi.mock("#app/mcp/comment", () => ({ deleteProgressComment: vi.fn(async () => {}) }));
vi.mock("#app/utils/github/errorReport", () => ({ reportErrorToComment: vi.fn(async () => {}) }));
vi.mock("#app/utils/evidence/publishEvidence", () => ({
  publishSignedEvidence: vi.fn(async () => {}),
}));
vi.mock("#app/utils/cloud/cloudReport", () => ({ reportToCloud: vi.fn(async () => {}) }));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
  writeSummary: vi.fn(async () => {}),
  formatUsageSummary: vi.fn(() => ""),
}));
vi.mock("#app/utils/github/annotations", () => ({ buildFindingAnnotations: vi.fn(() => []) }));
vi.mock("@arkwarden/sandbox/seal", () => ({ writeHarnessFile: vi.fn() }));
vi.mock("@actions/core", () => ({
  setOutput: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  notice: vi.fn(),
  info: vi.fn(),
  isDebug: () => false,
  debug: vi.fn(),
}));

const BASELINE = ".arkwarden.baseline.json";
const ONE_BUCKET = 'resource "aws_s3_bucket" "a" {\n  bucket = "a"\n}\n';
const TWO_BUCKETS = `${ONE_BUCKET}\nresource "aws_s3_bucket" "b" {\n  bucket = "b"\n}\n`;

const dirs: string[] = [];
function checkout(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "gate-lifecycle-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

function finding(file: string, line: number, severity: Severity = "high"): Concern {
  return buildConcern({
    source: "trivy",
    rule: "AVD-AWS-0088",
    file,
    line,
    severity,
    category: "security",
    evidence: `bucket at line ${line} is not encrypted`,
    remediation_hint: null,
  });
}

/** the gate scan of `concerns`, then the lifecycle's findings outputs, on a push to a branch */
async function gate(
  cwd: string,
  concerns: Concern[],
  options: { outcomes?: Awaited<ReturnType<typeof runScanners>>; mode?: string } = {},
) {
  vi.stubEnv("GITHUB_WORKSPACE", cwd);
  vi.stubEnv("GITHUB_BASE_REF", "");
  vi.stubEnv("GITHUB_EVENT_NAME", "push");
  const toolState = { prepushFailureCount: 0, backgroundProcesses: new Map() } as never;
  const ctx = {
    payload: { cwd, toolsEnabled: parseToolSelection("all") },
    toolState,
    tmpdir: checkout({}),
  } as unknown as LocalToolContext;
  const scanners = {
    runScannersCached: async () =>
      options.outcomes ?? [{ source: "trivy" as const, ran: true, concerns }],
    runScanners,
    changedTerraformFiles: () => null,
  } satisfies ScanScanners;
  await captureGateScan(ctx, scanners);
  await finalizeSuccessRun({
    toolContext: {
      toolState,
      payload: { requiredControls: [], mode: options.mode },
    } as unknown as ToolContext,
    toolState: Object.assign(toolState as ToolState, {
      dispatchMetrics: new DispatchRecorder(),
      usageEntries: [],
      hadProgressComment: false,
      findingDetails: "all",
    }),
    result: { success: true } as AgentResult,
    repo: { owner: "acme", name: "infra" },
  });
  const output = (name: string) =>
    vi.mocked(core.setOutput).mock.calls.find(([key]) => key === name)?.[1];
  return { verdict: output("findings-gate"), fresh: output("findings-new-count") };
}

beforeEach(() => {
  vi.mocked(core.setOutput).mockClear();
  vi.mocked(core.notice).mockClear();
  vi.mocked(log.warning).mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A baseline inside a tree is written through the sandbox's writer, which is mocked here. */
function acceptInBaseline(cwd: string, concerns: Concern[]): void {
  vi.mocked(writeHarnessFile).mockImplementationOnce((path, content) =>
    writeFileSync(path, content),
  );
  writeBaseline(cwd, concerns, "2026-12-01");
}

describe("the findings gate, end to end", () => {
  it("states, without a warning, that a refactor with no scanner installed was not scanned", async () => {
    const cwd = checkout({ "main.tf": ONE_BUCKET });
    // the real scanners, so the reasons the notice depends on are the ones the scanner package gives
    const bin = checkout({});
    symlinkSync(execFileSync("which", ["git"], { encoding: "utf-8" }).trim(), join(bin, "git"));
    vi.stubEnv("PATH", bin);
    const ran = await runScanners(cwd);
    vi.unstubAllEnvs();
    const outcomes = ran.filter((o) => ["trivy", "checkov", "tflint"].includes(o.source));
    expect(outcomes.map((o) => o.ran)).toEqual([false, false, false]);

    const refactor = await gate(cwd, [], { outcomes, mode: "Refactor" });
    expect(refactor.verdict).toBe("inconclusive");
    expect(core.notice).toHaveBeenCalledTimes(1);
    expect(log.warning).not.toHaveBeenCalled();
  });

  it("writes no repeated literal to the SARIF", async () => {
    const cwd = checkout({ "main.tf": ONE_BUCKET });
    // a made-up value with no shape a secret detector knows
    const repeated = buildConcern({
      source: "arkwarden",
      rule: "repeated-literal",
      file: "main.tf",
      line: 2,
      severity: "low",
      category: "style",
      evidence: '`"Marker2026Value"` is written 3 times',
      remediation_hint: null,
    });
    vi.mocked(writeHarnessFile).mockClear();
    await gate(cwd, [repeated]);
    const sarif = String(vi.mocked(writeHarnessFile).mock.calls[0]?.[1]);
    expect(sarif).toContain("is written 3 times");
    expect(sarif).not.toContain("Marker2026Value");
  });

  it("fails a new high finding when there is no baseline", async () => {
    const cwd = checkout({ "main.tf": ONE_BUCKET });
    expect(await gate(cwd, [finding("main.tf", 2)])).toEqual({ verdict: "fail", fresh: "1" });
  });

  it("does not fail a new finding below the gate severity", async () => {
    const cwd = checkout({ "main.tf": ONE_BUCKET });
    expect(await gate(cwd, [finding("main.tf", 2, "medium")])).toEqual({
      verdict: "pass",
      fresh: "1",
    });
  });

  it("passes what a version 2 baseline accepted, wherever the finding has moved in its file", async () => {
    const cwd = checkout({ "main.tf": ONE_BUCKET });
    acceptInBaseline(cwd, [finding("main.tf", 2)]);
    // an edit above the resource shifts the line
    writeFileSync(join(cwd, "main.tf"), `# note\n${ONE_BUCKET}`);
    expect(await gate(cwd, [finding("main.tf", 3)])).toEqual({ verdict: "pass", fresh: "0" });
  });

  it("fails a new resource that breaks a rule the baseline accepted for another resource", async () => {
    const cwd = checkout({ "main.tf": ONE_BUCKET });
    acceptInBaseline(cwd, [finding("main.tf", 2)]);
    writeFileSync(join(cwd, "main.tf"), TWO_BUCKETS);
    expect(await gate(cwd, [finding("main.tf", 2), finding("main.tf", 6)])).toEqual({
      verdict: "fail",
      fresh: "1",
    });
  });

  it("fails closed on a version 1 baseline, which accepts nothing, and says by name that it is not version 2", async () => {
    const accepted = finding("main.tf", 2);
    const cwd = checkout({
      "main.tf": ONE_BUCKET,
      [BASELINE]: JSON.stringify({ version: 1, keys: [concernKeyOf(accepted)] }),
    });
    expect(await gate(cwd, [accepted])).toEqual({ verdict: "fail", fresh: "1" });
    const said = vi
      .mocked(log.warning)
      .mock.calls.map((c) => String(c[0]))
      .join("\n");
    expect(said).toContain(BASELINE);
    expect(said).toContain("not a version 2 baseline");
  });

  it("still fails a new finding when the version 1 baseline never held its rule and file", async () => {
    const cwd = checkout({
      "main.tf": ONE_BUCKET,
      [BASELINE]: JSON.stringify({ version: 1, keys: [concernKeyOf(finding("other.tf", 1))] }),
    });
    expect(await gate(cwd, [finding("main.tf", 2)])).toEqual({ verdict: "fail", fresh: "1" });
  });
});
