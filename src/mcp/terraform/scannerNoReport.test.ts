/**
 * A scanner that dies without writing its report must read as SKIPPED, never
 * as a clean run. The JSON parsers treat empty stdout as `{}`, so a crash, a
 * kill or a decode error would otherwise record "ran, 0 findings" — a security
 * scan that silently did not happen.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetScannerNetns } from "#app/mcp/terraform/scannerNetns";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { resetToolVersionCache } from "#app/mcp/terraform/toolchainIntegrity";

const { scans, envs } = vi.hoisted(() => ({
  /** tool -> what its scan invocation returns; absent = a clean `{}` report. */
  scans: new Map<string, RunResult>(),
  envs: new Map<string, Record<string, string> | undefined>(),
}));

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const fake = (cmd: string, args: string[], extraEnv?: Record<string, string>): RunResult => {
    if (args[0] === "--version") return { status: 0, stdout: "1.0.0", stderr: "", missing: false };
    envs.set(cmd, extraEnv);
    return scans.get(cmd) ?? { status: 0, stdout: "{}", stderr: "", missing: false };
  };
  return {
    ...actual,
    run: (cmd: string, args: string[], _cwd: string, env?: Record<string, string>) =>
      fake(cmd, args, env),
    runAsync: async (cmd: string, args: string[], _cwd: string, env?: Record<string, string>) =>
      fake(cmd, args, env),
  };
});

const { runScanners } = await import("#app/mcp/terraform/scanners");

const CWD = mkdtempSync(`${tmpdir()}/iw-noreport-`);

beforeEach(() => {
  scans.clear();
  envs.clear();
  resetToolVersionCache();
  resetScannerNetns({ netns: { method: "none" } });
});

describe("a scanner that exits without a report", () => {
  it.each(["checkov", "trivy", "tflint"])(
    "%s is skipped with the reason, not clean",
    async (tool) => {
      scans.set(tool, {
        status: 2,
        stdout: "",
        stderr:
          "Traceback (most recent call last):\nUnicodeDecodeError: 'charmap' codec can't decode",
        missing: false,
      });
      const outcome = (await runScanners(CWD)).find((o) => o.source === tool);
      expect(outcome?.ran).toBe(false);
      expect(outcome?.skipped_reason).toMatch(
        new RegExp(`${tool} exited 2 without a report: UnicodeDecodeError`),
      );
    },
  );

  it("a timeout (status -1, nothing written) is not a clean scan either", async () => {
    scans.set("trivy", { status: -1, stdout: "", stderr: "trivy timed out", missing: false });
    const outcome = (await runScanners(CWD)).find((o) => o.source === "trivy");
    expect(outcome?.ran).toBe(false);
    expect(outcome?.skipped_reason).toContain("trivy timed out");
  });

  it("a non-zero exit WITH a report is findings, not a crash", async () => {
    // checkov exits 1 whenever a check fails — the normal case.
    scans.set("checkov", {
      status: 1,
      stdout: JSON.stringify({ check_type: "terraform", results: { failed_checks: [] } }),
      stderr: "",
      missing: false,
    });
    const outcome = (await runScanners(CWD)).find((o) => o.source === "checkov");
    expect(outcome?.ran).toBe(true);
  });

  it("runs checkov in Python's UTF-8 mode", async () => {
    await runScanners(CWD);
    expect(envs.get("checkov")).toMatchObject({ PYTHONUTF8: "1" });
  });
});

describe("a scanner that ran but could not read part of the tree", () => {
  it("tflint's `errors` make the outcome partial, naming what it could not do", async () => {
    // a plugin tflint could not fetch: `issues: []` and a non-zero exit, which is
    // exactly what a clean run looks like to a reader of `issues` alone
    scans.set("tflint", {
      status: 2,
      stdout: JSON.stringify({
        issues: [],
        errors: [
          { message: 'Plugin "aws" not found. Did you run "tflint --init"?', severity: "error" },
        ],
      }),
      stderr: "",
      missing: false,
    });
    const outcome = (await runScanners(CWD)).find((o) => o.source === "tflint");
    expect(outcome?.ran).toBe(true);
    expect(outcome?.partial?.[0]?.check).toBe("scanner-read-errors");
    expect(outcome?.partial?.[0]?.reason).toContain('Plugin "aws" not found');
  });

  it("checkov's `parsing_errors` make the outcome partial, naming the files", async () => {
    scans.set("checkov", {
      status: 0,
      stdout: JSON.stringify({
        check_type: "terraform",
        results: { failed_checks: [], parsing_errors: ["/repo/infra/broken.tf"] },
      }),
      stderr: "",
      missing: false,
    });
    const outcome = (await runScanners(CWD)).find((o) => o.source === "checkov");
    expect(outcome?.ran).toBe(true);
    expect(outcome?.partial?.[0]?.reason).toContain("/repo/infra/broken.tf");
  });

  it("neither is partial when the scanner reports no errors", async () => {
    scans.set("tflint", {
      status: 0,
      stdout: JSON.stringify({ issues: [], errors: [] }),
      stderr: "",
      missing: false,
    });
    scans.set("checkov", {
      status: 0,
      stdout: JSON.stringify({
        check_type: "terraform",
        results: { failed_checks: [], parsing_errors: [] },
      }),
      stderr: "",
      missing: false,
    });
    const outcomes = await runScanners(CWD);
    for (const tool of ["tflint", "checkov"]) {
      const o = outcomes.find((x) => x.source === tool);
      expect(o?.partial ?? []).toEqual([]);
    }
  });
});
