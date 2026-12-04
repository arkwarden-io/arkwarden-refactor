import { describe, expect, it } from "vitest";
import { arkwardenImportFolder, foldArgs, parseFoldReport } from "#app/mcp/terraform/folder";
import type { RunResult } from "#app/mcp/terraform/subprocess";

const REPORT = {
  groups: [
    {
      address: "aws_sqs_queue.sqs_queues",
      type: "aws_sqs_queue",
      name: "sqs_queues",
      file: "sqs.tf",
      keys: ["a", "b", "c"],
      fields: ["name"],
    },
  ],
  moves: [{ from: "aws_sqs_queue.a", to: 'aws_sqs_queue.sqs_queues["a"]' }],
  notes: [],
  files: ["locals.tf", "moves.tf", "sqs.tf"],
};

const ok = (stdout: string): RunResult => ({ status: 0, stdout, stderr: "", missing: false });

describe("the arkwarden-import fold command line", () => {
  it("is `fold <dir> --json`, with the flags only when asked for", () => {
    expect(foldArgs({ dir: "/w/env", dryRun: false })).toEqual(["fold", "/w/env", "--json"]);
    expect(foldArgs({ dir: "/w/env", dryRun: true, only: ["a.b", "c.d"] })).toEqual([
      "fold",
      "/w/env",
      "--json",
      "--dry-run",
      "--only",
      "a.b,c.d",
    ]);
  });
});

describe("parseFoldReport", () => {
  it("reads the document the contract describes", () => {
    expect(parseFoldReport(JSON.stringify(REPORT))).toEqual(REPORT);
  });

  it.each([
    ["not JSON", "no groups here"],
    ["a report without its groups", JSON.stringify({ moves: [], notes: [], files: [] })],
    [
      "a group whose keys are not strings",
      JSON.stringify({ ...REPORT, groups: [{ ...REPORT.groups[0], keys: [1] }] }),
    ],
    ["null instead of a list of notes", JSON.stringify({ ...REPORT, notes: null })],
  ])("declines %s", (_name, stdout) => {
    expect(parseFoldReport(stdout)).toBeUndefined();
  });
});

describe("arkwardenImportFolder", () => {
  it("runs arkwarden-import in the directory and returns its report", () => {
    const seen: { cmd: string; args: string[]; cwd: string }[] = [];
    const folder = arkwardenImportFolder((cmd, args, cwd) => {
      seen.push({ cmd, args, cwd });
      return ok(JSON.stringify(REPORT));
    });
    expect(folder({ dir: "/w/env", dryRun: true })).toEqual({ ok: true, report: REPORT });
    expect(seen).toEqual([
      { cmd: "arkwarden-import", args: ["fold", "/w/env", "--json", "--dry-run"], cwd: "/w/env" },
    ]);
  });

  it("reports a missing binary as not installed", () => {
    const folder = arkwardenImportFolder(() => ({
      status: -1,
      stdout: "",
      stderr: "",
      missing: true,
    }));
    expect(folder({ dir: "/w", dryRun: true })).toMatchObject({
      ok: false,
      code: "arkwarden_import_not_installed",
    });
  });

  it("reports a failing command with the end of what it said", () => {
    const folder = arkwardenImportFolder(() => ({
      status: 2,
      stdout: "",
      stderr: "a.tf:3: unterminated block",
      missing: false,
    }));
    const out = folder({ dir: "/w", dryRun: false });
    expect(out).toMatchObject({ ok: false, code: "fold_failed" });
    expect((out as { detail: string }).detail).toContain("exited 2");
    expect((out as { detail: string }).detail).toContain("unterminated block");
  });

  it("says what is probably wrong when the output is not the report (an arkwarden-import without `fold`)", () => {
    const folder = arkwardenImportFolder(() => ok("Usage: arkwarden-import [command]"));
    const out = folder({ dir: "/w", dryRun: true });
    expect(out).toMatchObject({ ok: false, code: "fold_failed" });
    expect((out as { detail: string }).detail).toMatch(/older than its `fold` command/);
  });
});
