import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";

const secretScan = vi.hoisted(() => ({
  scanAddedSecrets: vi.fn(async () => ({ ran: false, reason: "not under test", concerns: [] })),
}));
vi.mock("#app/mcp/terraform/secretScan", () => secretScan);

import { type ScanScanners, scanGate } from "#app/mcp/terraform/gateScan";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import { parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import { parseToolSelection } from "#app/utils/config/toolSelection";

/**
 * What the findings gate leaves in the scan session, run over the repository's
 * fixture trees with the native rules as the only scanner (deterministic, and
 * needs no toolchain). The snapshot pins every field, its value and the order
 * the fields were set in, so moving where the session is written cannot change
 * what the agent's tools read from it.
 */

const FIXTURES = fileURLToPath(new URL("../../../fixtures/", import.meta.url));
const TREES = ["terraform-bad", "terraform-critical-multicloud", "terraform-dedup"];

const tempDirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-gate-session-"));
  tempDirs.push(dir);
  return dir;
}

function fixtureTree(name: string): string {
  const dir = makeDir();
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  return dir;
}

beforeEach(() => {
  vi.stubEnv("GITHUB_BASE_REF", "");
  vi.stubEnv("GITHUB_EVENT_NAME", "push");
  vi.stubEnv("GITHUB_EVENT_PATH", "");
  vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(cwd: string, payload: Record<string, unknown> = {}): LocalToolContext {
  return {
    payload: { cwd, toolsEnabled: parseToolSelection("all"), ...payload },
    toolState: {},
    tmpdir: makeDir(),
  } as unknown as LocalToolContext;
}

/** the native rules, with the options the gate passes (naming, plan) */
const nativeScanners: ScanScanners = {
  runScannersCached: async (dir, opts) => [
    scanNative(dir, { naming: opts?.naming, plan: opts?.plan }),
  ],
  changedTerraformFiles: () => null,
};

/**
 * The session as JSON text, in the order its fields were set (a snapshot of an
 * object would sort its keys); Maps and Sets keep their insertion order.
 * Temporary paths and commit ids are replaced by names, so the snapshot is the
 * same on every machine.
 */
function dump(toolState: unknown, replace: Record<string, string>): string {
  const session = (toolState as { scanSession?: unknown }).scanSession;
  if (session === undefined) return "<no session>";
  let text = JSON.stringify(
    session,
    (_key, value: unknown) => {
      if (value instanceof Map) return { "<Map>": [...value.entries()] };
      if (value instanceof Set) return { "<Set>": [...value] };
      if (value === undefined) return "<undefined>";
      return value;
    },
    2,
  );
  for (const [from, to] of Object.entries(replace)) text = text.split(from).join(to);
  return text;
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf-8", env: GIT_ENV }).trim();

describe("gate scan session seeding snapshot", () => {
  for (const tree of TREES) {
    it(`a gate scan of fixtures/${tree}`, async () => {
      const cwd = fixtureTree(tree);
      vi.stubEnv("GITHUB_WORKSPACE", cwd);
      const ctx = makeCtx(cwd);
      await captureGateScan(ctx, nativeScanners);
      expect(dump(ctx.toolState, { [cwd]: "<cwd>", [ctx.tmpdir]: "<tmp>" })).toMatchSnapshot();
    });
  }

  it("a gate scan with a committed baseline and a supplied plan", async () => {
    const cwd = fixtureTree("terraform-dedup");
    writeFileSync(
      join(cwd, ".arkwarden.baseline.json"),
      JSON.stringify({ version: 1, keys: ["k1", "k2"] }),
    );
    writeFileSync(
      join(cwd, "extra.tf"),
      `resource "azurerm_storage_account" "logs" {\n  location = "uksouth"\n  name     = "st\${var.env}"\n}\n`,
    );
    const planPath = join(makeDir(), "plan.json");
    writeFileSync(
      planPath,
      JSON.stringify({
        format_version: "1.2",
        resource_changes: [
          {
            address: "azurerm_storage_account.logs",
            mode: "managed",
            type: "azurerm_storage_account",
            name: "logs",
            change: {
              actions: ["create"],
              before: null,
              after: { name: "st-Prod", location: "uksouth" },
              after_unknown: {},
            },
          },
        ],
      }),
    );
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", planPath);
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    const ctx = makeCtx(cwd, { naming: parseNamingPolicy("{}").policy });
    await captureGateScan(ctx, nativeScanners);
    expect(
      dump(ctx.toolState, { [planPath]: "<plan>", [cwd]: "<cwd>", [ctx.tmpdir]: "<tmp>" }),
    ).toMatchSnapshot();
  });

  it("a gate scan whose scanner crashed", async () => {
    const cwd = fixtureTree("terraform-bad");
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, {
      runScannersCached: async () => {
        throw new Error("scanner crashed");
      },
      changedTerraformFiles: () => null,
    });
    expect(dump(ctx.toolState, { [cwd]: "<cwd>" })).toMatchSnapshot();
  });

  it("a gate scan of a checkout with no Terraform", async () => {
    const cwd = makeDir();
    writeFileSync(join(cwd, "README.md"), "nothing to scan\n");
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, nativeScanners);
    expect(dump(ctx.toolState, { [cwd]: "<cwd>" })).toMatchSnapshot();
  });

  it("a review of a pull request that adds a fixture tree to another", async () => {
    const cwd = fixtureTree("terraform-dedup");
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    cpSync(join(FIXTURES, "terraform-critical-multicloud", "main.tf"), join(cwd, "multicloud.tf"));
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "head");
    const headSha = git(cwd, "rev-parse", "HEAD");
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, nativeScanners, { baseSha, headSha });
    expect(
      dump(ctx.toolState, {
        [baseSha]: "<base>",
        [headSha]: "<head>",
        [cwd]: "<cwd>",
        [ctx.tmpdir]: "<tmp>",
      }),
    ).toMatchSnapshot();
  });

  it("a review whose base commit cannot be found", async () => {
    const cwd = fixtureTree("terraform-bad");
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "head");
    const headSha = git(cwd, "rev-parse", "HEAD");
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, nativeScanners, { baseSha: "f".repeat(40), headSha });
    expect(
      dump(ctx.toolState, { [headSha]: "<head>", [cwd]: "<cwd>", [ctx.tmpdir]: "<tmp>" }),
    ).toMatchSnapshot();
  });
});

describe("scanGate", () => {
  it("returns what the gate found, which the session then holds field for field", async () => {
    const cwd = fixtureTree("terraform-bad");
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    const ctx = makeCtx(cwd);
    // no tool state at all: the scan has nowhere to write
    const result = await scanGate({ payload: ctx.payload, tmpdir: ctx.tmpdir }, nativeScanners);
    expect(Object.keys(result ?? {})).toEqual([
      "baseline",
      "lineage",
      "resolved",
      "concerns",
      "coverage",
    ]);
    await captureGateScan(ctx, nativeScanners);
    const session = ctx.toolState.scanSession;
    expect(session).toEqual({
      gateBaseline: result?.baseline,
      gateLineage: result?.lineage,
      gateResolved: result?.resolved,
      gateConcerns: result?.concerns,
      gateCoverage: result?.coverage,
    });
  });

  it("returns nothing for a checkout with no Terraform, and only why for a crashed scan", async () => {
    const empty = makeDir();
    expect(await scanGate({ payload: makeCtx(empty).payload, tmpdir: empty }, nativeScanners)).toBe(
      undefined,
    );
    const cwd = fixtureTree("terraform-bad");
    const crashed = await scanGate(
      { payload: makeCtx(cwd).payload, tmpdir: makeDir() },
      {
        runScannersCached: async () => {
          throw new Error("scanner crashed");
        },
        changedTerraformFiles: () => null,
      },
    );
    expect(crashed).toEqual({ inconclusive: ["findings scan failed: scanner crashed"] });
  });

  it("reads the plan through the function its host passes, once per scan", async () => {
    const cwd = fixtureTree("terraform-dedup");
    const plan = { formatVersion: "1.2", resourceChanges: [] } as never;
    const supplied = vi.fn(() => plan);
    const seen: unknown[] = [];
    await scanGate(
      { payload: makeCtx(cwd).payload, tmpdir: makeDir(), suppliedPlan: supplied },
      {
        runScannersCached: async (_dir, opts) => {
          seen.push(opts?.plan);
          return [];
        },
        changedTerraformFiles: () => null,
      },
    );
    expect(supplied).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([plan]);
  });
});
