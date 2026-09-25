import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { captureGateScan, runGateScan } from "#app/mcp/terraform/gateScan";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { runScan, type ScanScanners } from "#app/mcp/terraform/tools/scan";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import type { ToolState } from "#app/toolState";
import { parseToolSelection } from "#app/utils/prompt/toolSelection";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-gate-scan-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(cwd: string, payload: Record<string, unknown> = {}): LocalToolContext {
  return {
    payload: { cwd, toolsEnabled: parseToolSelection("all"), ...payload },
    toolState: {},
    tmpdir: makeDir(),
  } as unknown as LocalToolContext;
}

function concern(rule: string, file: string, severity: Concern["severity"]): Concern {
  return buildConcern({
    source: "trivy",
    rule,
    file,
    line: 2,
    severity,
    category: "security",
    evidence: `${rule} flagged`,
    remediation_hint: null,
  });
}

function fakeScanners(concerns: Concern[], changed: Set<string> | null = null) {
  const runScannersCached = vi.fn(async () => [{ source: "trivy" as const, ran: true, concerns }]);
  return {
    runScannersCached,
    changedTerraformFiles: () => changed,
  } satisfies ScanScanners;
}

const TF = 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n';

describe("runGateScan", () => {
  it("applies the CONFIGURED threshold, whatever an agent scan later asks for", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const high = concern("AVD-AWS-0001", "main.tf", "high");
    const low = concern("AVD-AWS-0002", "main.tf", "low");
    const ctx = makeCtx(cwd, { severityThreshold: "high" });

    const gate = await runGateScan(ctx, fakeScanners([high, low]));

    expect(gate?.map((c) => c.id)).toEqual([high.id]);
  });

  it("defaults to low, the same default terraform_scan uses", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const low = concern("AVD-AWS-0002", "main.tf", "low");
    const info = concern("AVD-AWS-0003", "main.tf", "info");

    const gate = await runGateScan(makeCtx(cwd), fakeScanners([low, info]));

    expect(gate?.map((c) => c.id)).toEqual([low.id]);
  });

  it("honours a configured diff scope", async () => {
    const cwd = makeDir({ "main.tf": TF, "other.tf": TF });
    const inDiff = concern("AVD-AWS-0001", "main.tf", "high");
    const outside = concern("AVD-AWS-0001", "other.tf", "high");
    const ctx = makeCtx(cwd, { scanScope: "diff" });

    const gate = await runGateScan(ctx, fakeScanners([inDiff, outside], new Set(["main.tf"])));

    expect(gate?.map((c) => c.id)).toEqual([inDiff.id]);
  });

  it("annotates suppressed concerns rather than dropping them", async () => {
    // the gate drops suppressed concerns itself; the SARIF still records them.
    const tf = `# infraweaver:ignore:AVD-AWS-0001: accepted risk\n${TF}`;
    const cwd = makeDir({ "main.tf": tf });
    const c = concern("AVD-AWS-0001", "main.tf", "high");

    const gate = await runGateScan(makeCtx(cwd), fakeScanners([c]));

    expect(gate).toHaveLength(1);
    expect(gate?.[0]?.suppression).toBeDefined();
  });

  it("returns undefined for a checkout with no Terraform, without scanning", async () => {
    const cwd = makeDir({ "README.md": "# hi" });
    const scanners = fakeScanners([]);

    expect(await runGateScan(makeCtx(cwd), scanners)).toBeUndefined();
    expect(scanners.runScannersCached).not.toHaveBeenCalled();
  });

  it("scans with the same options as a default terraform_scan, so the agent hits the cache", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const ctx = makeCtx(cwd, { repeatedLiteralThreshold: 4 });
    const gateScanners = fakeScanners([]);
    const agentScanners = fakeScanners([]);

    await runGateScan(ctx, gateScanners);
    await runScan(ctx, {}, agentScanners);

    // compared as JSON because that is what the cache keys on — the selection
    // carries an `enabled` closure whose identity differs per resolve.
    expect(JSON.stringify(gateScanners.runScannersCached.mock.calls[0])).toBe(
      JSON.stringify(agentScanners.runScannersCached.mock.calls[0]),
    );
  });
});

describe("captureGateScan", () => {
  it("leaves gateConcerns unset when the scan throws, and does not throw", async () => {
    // the run must continue with the outputs unset ("not scanned", never a pass).
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    const throwing: ScanScanners = {
      runScannersCached: async () => {
        throw new Error("scanner crashed");
      },
      changedTerraformFiles: () => null,
    };
    await expect(captureGateScan(ctx, throwing)).resolves.toBeUndefined();
    expect(scanSessionOf(ctx.toolState as ToolState).gateConcerns).toBeUndefined();
  });

  it("resolves the baseline together with the scan, before the agent runs", async () => {
    const cwd = makeDir({
      "main.tf": TF,
      ".infraweaver.baseline.json": JSON.stringify({ version: 1, keys: ["k1"] }),
    });
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    vi.stubEnv("GITHUB_BASE_REF", "");
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, fakeScanners([]));
    expect(scanSessionOf(ctx.toolState as ToolState).gateBaseline?.keys).toEqual(new Set(["k1"]));
    vi.unstubAllEnvs();
  });
});
