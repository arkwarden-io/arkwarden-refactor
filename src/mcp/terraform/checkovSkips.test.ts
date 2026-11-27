/**
 * `__fixtures__/checkovSkipReport.json` is what checkov 3.3.22 prints for `-o json --check CKV_AWS_18`
 * over two buckets, `a` (line 1) with a `checkov:skip` comment and `b` (line 5) without one.
 *
 * Checkov names the checks a skip comment silenced only in a run that is not `--quiet`, and the
 * engine's scans are `--quiet`. The proof of a cloud finding's fix asks for them in a run of its
 * own, and a run that cannot say is never read as no skip.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetScannerNetns } from "#app/mcp/terraform/scannerNetns";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { resetToolVersionCache } from "#app/mcp/terraform/toolchainIntegrity";
import quietParsingError from "./__fixtures__/checkovQuietParsingError.json" with { type: "json" };
import report from "./__fixtures__/checkovSkipReport.json" with { type: "json" };

const { calls, answers } = vi.hoisted(() => ({
  /** every checkov scan invocation's arguments, in order */
  calls: [] as string[][],
  /** what the next checkov scans return, in order; a missing one is a clean `{}` */
  answers: [] as RunResult[],
}));

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const fake = (cmd: string, args: string[]): RunResult => {
    if (args[0] === "--version") return { status: 0, stdout: "1.0.0", stderr: "", missing: false };
    if (cmd !== "checkov") return { status: 0, stdout: "{}", stderr: "", missing: false };
    calls.push(args);
    return answers.shift() ?? { status: 0, stdout: "{}", stderr: "", missing: false };
  };
  return {
    ...actual,
    run: (cmd: string, args: string[]) => fake(cmd, args),
    runAsync: async (cmd: string, args: string[]) => fake(cmd, args),
  };
});

const { checkovArgs, parseCheckovOutput, runScanners } = await import(
  "#app/mcp/terraform/scanners"
);

// no Terraform in it: checkov's answers are the fake's, and terraform would init for real
const TREE = mkdtempSync(join(tmpdir(), "iw-checkov-skips-"));

const ok = (body: unknown): RunResult => ({
  status: 1,
  stdout: JSON.stringify(body),
  stderr: "",
  missing: false,
});
/** what a `--quiet` run prints: failed checks only */
const quiet = ok({ check_type: "terraform", results: { failed_checks: [] } });

beforeEach(() => {
  calls.length = 0;
  answers.length = 0;
  resetToolVersionCache();
  resetScannerNetns({ netns: { method: "none" } });
});

describe("the arguments of a checkov run", () => {
  it("keeps a scan --quiet, which is what holds its JSON to the failed checks", () => {
    const args = checkovArgs(undefined, ["terraform"]);
    expect(args).toContain("--quiet");
    expect(args).not.toContain("--check");
  });

  it("drops --quiet for a skip report and limits it to the rules asked about", () => {
    const args = checkovArgs(undefined, ["terraform"], ".", false, ["CKV_AWS_18", "CKV2_AWS_6"]);
    expect(args).not.toContain("--quiet");
    expect(args.slice(args.indexOf("--check"))).toEqual(["--check", "CKV_AWS_18,CKV2_AWS_6"]);
  });
});

describe("the files checkov could not parse", () => {
  // a `--quiet` run keeps only the count, in `summary`; a run that is not quiet names the files
  const partialOf = async (body: unknown) => {
    answers.push(ok(body));
    const outcome = (await runScanners(TREE)).find((o) => o.source === "checkov");
    return outcome?.partial?.map((p) => p.reason) ?? [];
  };

  it("makes a --quiet run partial from the count in its summary", async () => {
    // checkov 3.3.22's own `--quiet` output over a tree holding one file it cannot parse
    const reasons = await partialOf(quietParsingError);
    expect(reasons).toEqual([expect.stringMatching(/could not parse 1 file\(s\)/)]);
  });

  it("names the files when the run lists them", async () => {
    const reasons = await partialOf({
      check_type: "terraform",
      results: { failed_checks: [], parsing_errors: ["/work/bad.tf"] },
      summary: { parsing_errors: 1 },
    });
    expect(reasons).toEqual([expect.stringContaining("/work/bad.tf")]);
  });

  it("is not partial when the summary counts none, and reports the same findings", async () => {
    const reasons = await partialOf({
      check_type: "terraform",
      results: { failed_checks: [] },
      summary: { parsing_errors: 0 },
    });
    expect(reasons).toEqual([]);
  });

  it("is not thrown by a summary whose count is not a number", async () => {
    expect(
      await partialOf({
        check_type: "terraform",
        results: { failed_checks: [] },
        summary: { parsing_errors: "many" },
      }),
    ).toEqual([]);
  });
});

describe("reading the skipped checks of a checkov report", () => {
  const stdout = JSON.stringify(report);

  it("reads the check a skip silenced, on the resource it was written on", () => {
    const [skip, ...rest] = parseCheckovOutput(stdout, "/work", undefined, "skipped_checks");
    expect(rest).toEqual([]);
    expect(skip).toMatchObject({
      source: "checkov",
      rule_id: "checkov:CKV_AWS_18",
      location: { file: "main.tf", line: 1 },
    });
  });

  it("leaves the failed checks to the default reading, and the skipped ones out of it", () => {
    const failed = parseCheckovOutput(stdout, "/work");
    expect(failed.map((c) => c.location.line)).toEqual([5]);
  });

  it("reads a skip from each framework's block", () => {
    const blocks = JSON.stringify([report, { ...report, check_type: "terraform_json" }]);
    expect(parseCheckovOutput(blocks, "/work", undefined, "skipped_checks")).toHaveLength(2);
  });

  it("refuses the bare summary checkov prints when a skip-path or a baseline hid everything", () => {
    // what 3.3.22 prints for `skip-path: [main.tf]` or a baseline that holds every finding
    const summary = JSON.stringify({
      passed: 0,
      failed: 0,
      skipped: 0,
      parsing_errors: 0,
      resource_count: 0,
      checkov_version: "3.3.22",
    });
    expect(() => parseCheckovOutput(summary, "/work", undefined, "skipped_checks")).toThrow(
      /only its summary/,
    );
    // and it still reads no failed check from it, as it always has
    expect(parseCheckovOutput(summary, "/work")).toEqual([]);
  });

  it("refuses a report that has results but no list of skips, as a --quiet one does", () => {
    expect(() => parseCheckovOutput(quiet.stdout, "", undefined, "skipped_checks")).toThrow(
      /skipped_checks shape mismatch/,
    );
  });

  it("refuses a skip it cannot read rather than dropping it", () => {
    const drifted = {
      ...report,
      results: { ...report.results, skipped_checks: [{ check_id: {} }] },
    };
    expect(() =>
      parseCheckovOutput(JSON.stringify(drifted), "", undefined, "skipped_checks"),
    ).toThrow(/skipped_checks shape mismatch/);
  });
});

const checkovOf = async (rules?: string[]) =>
  (await runScanners(TREE, { checkovSkipRules: rules })).find((o) => o.source === "checkov");

describe("a run that asks which checks a skip silenced", () => {
  it("asks nothing, and runs checkov once, when no rule is named", async () => {
    answers.push(quiet);
    const outcome = await checkovOf();
    expect(calls).toHaveLength(1);
    expect(outcome?.skips).toBeUndefined();
    expect(await checkovOf([])).toMatchObject({ ran: true });
    expect(calls).toHaveLength(2);
  });

  it("runs the scan --quiet and then a report limited to the rules, and carries what it names", async () => {
    answers.push(quiet, ok(report));
    const outcome = await checkovOf(["CKV_AWS_18", "CKV_AWS_18"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("--quiet");
    expect(calls[1]).not.toContain("--quiet");
    expect(calls[1]?.slice(calls[1].indexOf("--check"))).toEqual(["--check", "CKV_AWS_18"]);
    expect(outcome?.concerns).toEqual([]);
    expect(outcome?.skips).toMatchObject({
      read: true,
      suppressed: [{ rule_id: "checkov:CKV_AWS_18", location: { line: 1 } }],
    });
  });

  it("reads an empty list as no skip when checkov says there is none", async () => {
    answers.push(quiet, ok({ ...report, results: { ...report.results, skipped_checks: [] } }));
    expect((await checkovOf(["CKV_AWS_18"]))?.skips).toMatchObject({ read: true, suppressed: [] });
  });

  it("also carries what the skip run reports failing, for a rule the plain run never ran", async () => {
    answers.push(quiet, ok(report));
    expect((await checkovOf(["CKV_AWS_18"]))?.skips).toMatchObject({
      read: true,
      failing: [{ rule_id: "checkov:CKV_AWS_18", location: { line: 5 } }],
    });
  });

  it("does not read the bare summary of a skip-path or baseline as no skip", async () => {
    answers.push(
      quiet,
      ok({ passed: 0, failed: 0, skipped: 0, parsing_errors: 0, resource_count: 0 }),
    );
    const skips = (await checkovOf(["CKV_AWS_18"]))?.skips;
    expect(skips).toMatchObject({ read: false });
    expect(skips && !skips.read && skips.reason).toMatch(/only its summary/);
  });

  it("does not read a report without a list of skips as none", async () => {
    answers.push(quiet, quiet);
    const skips = (await checkovOf(["CKV_AWS_18"]))?.skips;
    expect(skips).toMatchObject({ read: false });
    expect(skips && !skips.read && skips.reason).toMatch(/skipped_checks shape mismatch/);
  });

  it("does not read a run that died without a report as none", async () => {
    answers.push(quiet, { status: 2, stdout: "", stderr: "Traceback", missing: false });
    const skips = (await checkovOf(["CKV_AWS_18"]))?.skips;
    expect(skips).toMatchObject({ read: false });
    expect(skips && !skips.read && skips.reason).toMatch(/exited 2 without a report/);
  });

  it("hands checkov only what looks like a rule id", async () => {
    answers.push(quiet);
    const skips = (await checkovOf(["CKV_AWS_18", "--skip-check"]))?.skips;
    expect(skips).toMatchObject({ read: false });
    expect(calls).toHaveLength(1);
  });

  it("asks nothing of a checkov that did not run", async () => {
    answers.push({ status: 2, stdout: "", stderr: "Traceback", missing: false });
    const outcome = await checkovOf(["CKV_AWS_18"]);
    expect(outcome?.ran).toBe(false);
    expect(outcome?.skips).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
