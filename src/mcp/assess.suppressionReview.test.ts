import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Concern, ScannerOutcome } from "#app/scan/index";

/**
 * The findings gate on a pull request build: a `#checkov:skip` the pull request wrote must not pass
 * the gate, while one the target branch already carries keeps working. Checkov is faked by the findings
 * it would report, which leave a skipped check out entirely.
 */

const fake = vi.hoisted(() => ({
  scan: (cwd: string): ScannerOutcome[] => {
    void cwd;
    return [];
  },
}));

vi.mock("@arkwarden/scan/internal/gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/scan/internal/gate")>()),
  runScannersCached: vi.fn(async (cwd: string) => fake.scan(cwd)),
  runScanners: vi.fn(async (cwd: string) => fake.scan(cwd)),
}));

const { buildConcern } = await import("#app/scan/index");
const { runAssessmentPipeline, renderAssessmentMarkdown } = await import("#app/mcp/assess");
const { buildLocalScanContext } = await import("#app/scan/index");
const { gateFails } = await import("#app/commands/assess");
const { log } = await import("#app/utils/cli");

const BUCKET = `resource "aws_s3_bucket" "b" {\n  bucket = "x"\n  acl    = "public-read"\n}\n`;
const SKIP = "# checkov:skip=CKV_AWS_20: accepted\n";

function checkovFindings(skipped: boolean): Concern[] {
  // checkov leaves a skipped check out of its report entirely
  return skipped
    ? []
    : [
        buildConcern({
          source: "checkov",
          rule: "CKV_AWS_20",
          file: "main.tf",
          line: 2,
          severity: "high",
          category: "security",
          evidence: "S3 Bucket has an ACL defined which allows public READ access.",
          remediation_hint: null,
        }),
      ];
}

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });

function repo(baseTf: string, headTf: string): void {
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "main.tf"), baseTf);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "main.tf"), headTf);
  git("add", "-A");
  git("commit", "-q", "-m", "pr");
}

function adoPullRequest(): void {
  vi.stubEnv("BUILD_REASON", "PullRequest");
  vi.stubEnv("SYSTEM_PULLREQUEST_PULLREQUESTID", "7");
  vi.stubEnv("SYSTEM_PULLREQUEST_TARGETBRANCH", "refs/heads/main");
}

async function gate() {
  const ctx = buildLocalScanContext({ cwd: dir });
  const result = await runAssessmentPipeline(ctx, "low");
  return {
    result,
    failed: gateFails(result.scorecard.posture, "action-required"),
    markdown: renderAssessmentMarkdown(result.scorecard, { host: "azure-devops" }),
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "assess-supp-"));
  fake.scan = (cwd) => [
    {
      source: "checkov",
      ran: true,
      concerns: checkovFindings(
        /#\s*checkov:skip=CKV_AWS_20/.test(readFileSync(join(cwd, "main.tf"), "utf8")),
      ),
    },
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the findings gate and a scanner's own skip comment", () => {
  it("fails a pull request that adds a #checkov:skip for its own finding", async () => {
    adoPullRequest();
    repo(BUCKET, `${SKIP}${BUCKET}`);
    const { result, failed, markdown } = await gate();
    expect(failed).toBe(true);
    expect(result.open.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
    expect(result.scorecard.suppression_review).toMatchObject({
      reraised: 1,
      added_skips: ["main.tf:1"],
    });
    expect(markdown).toContain("suppressed in this change, not on the target branch");
  });

  it("passes a pull request when the target branch already carries the skip", async () => {
    adoPullRequest();
    repo(`${SKIP}${BUCKET}`, `${SKIP}${BUCKET}# unrelated edit\n`);
    const { result, failed } = await gate();
    expect(failed).toBe(false);
    expect(result.open).toEqual([]);
    expect(result.scorecard.suppression_review?.reraised).toBe(0);
  });

  it("keeps today's behaviour on a run that is not a pull request's", async () => {
    repo(BUCKET, `${SKIP}${BUCKET}`);
    const { result, failed } = await gate();
    expect(failed).toBe(false);
    expect(result.scorecard.suppression_review).toBeUndefined();
  });
});

describe("the pipeline's log when the run counts findings without naming them", () => {
  const logged = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");

  it("names no rule, file or line of a skip the pull request adds", async () => {
    adoPullRequest();
    repo(BUCKET, `${SKIP}${BUCKET}`);
    const warning = vi.spyOn(log, "warning");
    const result = await runAssessmentPipeline(
      { ...buildLocalScanContext({ cwd: dir }), countsOnly: true },
      "low",
    );
    // what the gate judges is unchanged
    expect(result.open.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_20"]);
    expect(result.scorecard.suppression_review?.added_skips).toEqual(["main.tf:1"]);
    const text = logged(warning);
    expect(text).toContain("adds 1 scanner skip comment(s)");
    expect(text).not.toContain("main.tf");
    expect(text).not.toContain("CKV_AWS_20");
  });

  it("names them on a run whose log may", async () => {
    adoPullRequest();
    repo(BUCKET, `${SKIP}${BUCKET}`);
    const warning = vi.spyOn(log, "warning");
    await gate();
    expect(logged(warning)).toContain("main.tf:1");
  });
});

describe("the report's baseline when the file is version 1", () => {
  const logged = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");

  it("warns by name, as the gate does, instead of quietly dropping the comparison", async () => {
    writeFileSync(
      join(dir, ".arkwarden.baseline.json"),
      JSON.stringify({ version: 1, keys: ["abcdef012345"] }),
    );
    writeFileSync(join(dir, "main.tf"), BUCKET);
    const warning = vi.spyOn(log, "warning");
    const result = await runAssessmentPipeline(buildLocalScanContext({ cwd: dir }), "low");
    expect(result.delta).toBeNull();
    const text = logged(warning);
    expect(text).toContain(".arkwarden.baseline.json");
    expect(text).toContain("version 1");
    expect(text).toContain("arkwarden-refactor assess --write-baseline");
  });

  it("says nothing of a version 2 baseline", async () => {
    writeFileSync(join(dir, ".arkwarden.baseline.json"), JSON.stringify({ version: 2, keys: [] }));
    writeFileSync(join(dir, "main.tf"), BUCKET);
    const warning = vi.spyOn(log, "warning");
    await runAssessmentPipeline(buildLocalScanContext({ cwd: dir }), "low");
    expect(logged(warning)).not.toContain("version 1");
  });
});
