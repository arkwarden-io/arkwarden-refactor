import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunScannersOptions } from "#app/scan/index";

/**
 * Which plan the read-only assessment hands the scanners: the one its host
 * keeps for the run when it passes one, else the one it reads itself.
 */

const seen = vi.hoisted(() => ({ plans: [] as unknown[] }));
vi.mock("@arkwarden/scan/internal/gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/scan/internal/gate")>()),
  runScannersCached: vi.fn(async (_cwd: string, opts?: RunScannersOptions) => {
    seen.plans.push(opts?.plan);
    return [];
  }),
}));

const { runAssessmentPipeline } = await import("#app/mcp/assess");
const { buildLocalScanContext } = await import("#app/scan/index");
const { parseNamingPolicy } = await import("#app/scan/index");

const PLAN = JSON.stringify({
  format_version: "1.2",
  resource_changes: [
    {
      address: "azurerm_storage_account.logs",
      mode: "managed",
      type: "azurerm_storage_account",
      name: "logs",
      change: { actions: ["create"], before: null, after: { name: "st-Prod" }, after_unknown: {} },
    },
  ],
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "assess-plan-"));
  writeFileSync(join(dir, "main.tf"), 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n');
  seen.plans = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function ctx(naming: boolean) {
  const c = buildLocalScanContext({ cwd: dir });
  if (naming) c.payload = { ...c.payload, naming: parseNamingPolicy("{}").policy ?? null };
  return c;
}

describe("runAssessmentPipeline's supplied plan", () => {
  it("scans with the plan its host passes", async () => {
    const plan = { formatVersion: "1.2", resourceChanges: [] } as never;
    const supplied = vi.fn(() => plan);
    const c = ctx(true);
    await runAssessmentPipeline(c, "low", supplied);
    rmSync(c.tmpdir, { recursive: true, force: true });
    expect(supplied).toHaveBeenCalledTimes(1);
    expect(seen.plans).toEqual([plan]);
  });

  it("reads the plan itself when its host passes none", async () => {
    const planPath = join(dir, "redacted.json");
    writeFileSync(planPath, PLAN);
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", planPath);
    const c = ctx(true);
    await runAssessmentPipeline(c, "low");
    rmSync(c.tmpdir, { recursive: true, force: true });
    expect(seen.plans).toHaveLength(1);
    expect(
      (seen.plans[0] as { resourceChanges: { address: string }[] }).resourceChanges.map(
        (r) => r.address,
      ),
    ).toEqual(["azurerm_storage_account.logs"]);
  });

  it("reads none without a naming block", async () => {
    const planPath = join(dir, "redacted.json");
    writeFileSync(planPath, PLAN);
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", planPath);
    const c = ctx(false);
    await runAssessmentPipeline(c, "low");
    rmSync(c.tmpdir, { recursive: true, force: true });
    expect(seen.plans).toEqual([undefined]);
  });
});
