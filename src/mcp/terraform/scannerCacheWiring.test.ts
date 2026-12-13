/**
 * WHICH callers reach the scanner cache, and which must not.
 *
 * `scannerCache.test.ts` proves `treeHash` self-invalidates. Nothing proved the
 * wiring: the cache could be attached to the ✗→✓ verifier, or detached from the
 * assess pillar, and every other suite would stay green. Both mistakes are
 * silent and expensive in opposite directions — one makes a remediation look
 * verified against a stale scan, the other re-runs trivy and checkov three to
 * five times per Assess run.
 *
 * Scanner invocations are counted at the subprocess boundary, so this asserts
 * what actually executed rather than which helper was called.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnSyncMock, spawnMock, scans } = vi.hoisted(() => {
  const scans = { trivy: 0 };
  return { spawnSyncMock: vi.fn(), spawnMock: vi.fn(), scans };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: spawnSyncMock, spawn: spawnMock };
});

vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});

import type { ToolContext } from "#app/mcp/server";
import { clearScannerCache } from "#app/mcp/terraform/scannerCache";
import { resetTerraformCliCache } from "#app/mcp/terraform/subprocess";
import { TerraformAssessTool } from "#app/mcp/terraform/tools/assess";
import { TerraformEmitSarifTool } from "#app/mcp/terraform/tools/emitSarif";
import { TerraformVerifyRemediationTool } from "#app/mcp/terraform/tools/verifyRemediation";
import { parseToolSelection } from "#app/utils/config/toolSelection";

const TRIVY_CLEAN = JSON.stringify({ Results: [] });

/** One canned answer for every tool, counting only real trivy SCANS. */
function answer(cmd: string, args: string[]): { status: number; stdout: string } {
  if (args[0] === "--version") return { status: 0, stdout: `${cmd} 1.0.0` };
  if (cmd === "trivy") {
    scans.trivy += 1;
    return { status: 0, stdout: TRIVY_CLEAN };
  }
  return { status: 0, stdout: "{}" };
}

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "iw-cachewire-"));
  dirs.push(d);
  writeFileSync(join(d, "main.tf"), 'resource "aws_s3_bucket" "b" {}\n');
  return d;
}

function ctxFor(cwd: string): ToolContext {
  return {
    payload: { cwd, toolsEnabled: parseToolSelection("all") },
    toolState: {},
    tmpdir: cwd,
  } as unknown as ToolContext;
}

const run = (tool: { execute: unknown }, params: Record<string, unknown> = {}) =>
  (tool.execute as (p: Record<string, unknown>) => Promise<unknown>)(params);

beforeEach(() => {
  scans.trivy = 0;
  clearScannerCache();
  resetTerraformCliCache();
  spawnSyncMock.mockReset();
  spawnSyncMock.mockImplementation((cmd: unknown, args: unknown) => ({
    ...answer(String(cmd), Array.isArray(args) ? (args as string[]) : []),
    stderr: "",
  }));
  spawnMock.mockReset();
  spawnMock.mockImplementation((cmd: unknown, args: unknown) => {
    const r = answer(String(cmd), Array.isArray(args) ? (args as string[]) : []);
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter & { setEncoding: () => void };
      stderr: EventEmitter & { setEncoding: () => void };
      kill: () => void;
    };
    child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
    child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
    child.kill = () => {};
    setImmediate(() => {
      if (r.stdout) child.stdout.emit("data", r.stdout);
      child.emit("close", r.status);
    });
    return child;
  });
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("scanner cache wiring", () => {
  it("does not re-run the scanners for a second assess on an unchanged tree", async () => {
    const cwd = tmp();
    await run(TerraformAssessTool(ctxFor(cwd)));
    expect(scans.trivy, "the first assess must actually scan").toBe(1);

    await run(TerraformAssessTool(ctxFor(cwd)));
    expect(scans.trivy, "the second assess re-scanned an unchanged tree").toBe(1);
  });

  it("re-scans once the tree changes — the cache is content-keyed, not per-dir", async () => {
    const cwd = tmp();
    await run(TerraformAssessTool(ctxFor(cwd)));
    writeFileSync(
      join(cwd, "main.tf"),
      'resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}\n',
    );
    await run(TerraformAssessTool(ctxFor(cwd)));
    expect(scans.trivy).toBe(2);
  });

  it("reports the same concern set from emit_sarif as from assess", async () => {
    // emit_sarif used to re-implement assess's front half and had drifted out of
    // step with it (it skipped `applyScannerAvailability`). Both now run the one
    // pipeline, so the Security tab and the scorecard cannot disagree about what
    // was found — and a re-fork would show up here as a count mismatch.
    const cwd = tmp();
    const ctx = ctxFor(cwd);
    const assessed = (await run(TerraformAssessTool(ctx))) as { scorecard: { total: number } };
    const sarif = (await run(TerraformEmitSarifTool(ctx))) as {
      result_count: number;
      suppressed_count: number;
    };

    // scorecard.total counts OPEN concerns; SARIF emits open + suppressed (the
    // suppressed ones annotated), so the two line up once suppressions are
    // subtracted. Nothing is suppressed in this fixture, but subtracting keeps
    // the assertion honest if that changes.
    expect(sarif.result_count - sarif.suppressed_count).toBe(assessed.scorecard.total);
    expect(assessed.scorecard.total).toBeGreaterThan(0);
    // ...and the second call was served from the cache, not a re-scan.
    expect(scans.trivy).toBe(1);
  });

  it("NEVER serves the ✗→✓ verifier from the cache", async () => {
    // The load-bearing one. The verifier's entire job is to observe that a tree
    // CHANGED; a cache hit would let it report a fix verified against the scan
    // taken before the fix. It must re-scan even when the tree is byte-identical
    // to the one just assessed — which is exactly when a cache would hit.
    const cwd = tmp();
    const ctx = ctxFor(cwd);
    await run(TerraformAssessTool(ctx));
    expect(scans.trivy).toBe(1);

    await run(TerraformVerifyRemediationTool(ctx), { concern_ids: ["nonexistent"] });
    expect(scans.trivy, "the verifier was served a cached scan").toBe(2);
  });
});
