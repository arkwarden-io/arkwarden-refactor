import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_FILENAME, loadBaselineWithMetaForRun } from "#app/mcp/terraform/baseline";
import { inlineAcceptedForRun, suppressConcerns } from "#app/mcp/terraform/suppressions";
import type { Concern } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { readConfigAtBaseRef } from "#app/utils/config/baseRefConfig";
import { gateBase } from "#app/utils/config/gateBaseRef";

/**
 * A GitLab merge request pipeline sets no GITHUB_* variable. The waivers, gate settings and
 * findings baseline it honours must still come from the target branch, never from the tree the merge
 * request wrote.
 */

const BASE_TF = `resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n`;
const HEAD_TF = `# checkov:skip=CKV_AWS_20:accepted\nresource "aws_s3_bucket" "b" {\n  bucket = "x"\n  acl    = "public-read"\n}\n`;
const baseline = (created: string, keys: string[]) => JSON.stringify({ version: 1, created, keys });

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });

function concern(file: string, line: number): Concern {
  return {
    id: "c1",
    source: "checkov",
    rule_id: "checkov:CKV_AWS_20",
    severity: "high",
    category: "security",
    evidence: "public bucket",
    location: { file, line },
    remediation_hint: null,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gitlab-mr-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "main.tf"), BASE_TF);
  writeFileSync(join(dir, BASELINE_FILENAME), baseline("2026-01-01", ["a", "b"]));
  writeFileSync(join(dir, ".arkwarden.yml"), "fail_on: action-required\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "feature");
  // the merge request waives its own finding, rewrites the baseline and relaxes the gate
  writeFileSync(join(dir, "main.tf"), HEAD_TF);
  writeFileSync(join(dir, BASELINE_FILENAME), baseline("2026-12-01", ["a", "b", "c", "d"]));
  writeFileSync(
    join(dir, ".arkwarden.yml"),
    "fail_on: none\nsuppressions:\n  - rule: CKV_AWS_20\n    reason: accepted\n",
  );
  git("add", "-A");
  git("commit", "-q", "-m", "mr");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function mrPipeline(target: string | undefined = "main") {
  vi.stubEnv("GITLAB_CI", "true");
  vi.stubEnv("CI_PIPELINE_SOURCE", "merge_request_event");
  vi.stubEnv("CI_MERGE_REQUEST_IID", "22");
  vi.stubEnv("CI_MERGE_REQUEST_SOURCE_BRANCH_NAME", "feature");
  if (target !== undefined) vi.stubEnv("CI_MERGE_REQUEST_TARGET_BRANCH_NAME", target);
}

describe("waivers on a GitLab merge request pipeline", () => {
  it("does not honour a suppression block or an inline skip the merge request wrote", () => {
    mrPipeline();
    const out = suppressConcerns(
      [concern("main.tf", 2)],
      dir,
      undefined,
      inlineAcceptedForRun(dir),
    );
    expect(out[0]?.suppression).toBeUndefined();
  });

  it("still honours an inline skip the target branch already carries", () => {
    writeFileSync(join(dir, "main.tf"), HEAD_TF);
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "main.tf"), `# checkov:skip=CKV_AWS_20:accepted\n${BASE_TF}`);
    git("commit", "-q", "-am", "base waiver");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "feature");
    mrPipeline();
    const out = suppressConcerns(
      [concern("main.tf", 2)],
      dir,
      undefined,
      inlineAcceptedForRun(dir),
    );
    expect(out[0]?.suppression?.source).toBe("inline");
  });

  it("applies no waiver when the pipeline names no target branch or it cannot be read", () => {
    mrPipeline(undefined);
    expect(
      suppressConcerns([concern("main.tf", 2)], dir, undefined, inlineAcceptedForRun(dir))[0]
        ?.suppression,
    ).toBeUndefined();
    vi.unstubAllEnvs();
    mrPipeline("does-not-exist");
    const accepted = inlineAcceptedForRun(dir);
    expect(
      accepted?.({ file: "main.tf", line: 1, rule: "CKV_AWS_20", tool: "checkov" } as never),
    ).toBe(false);
  });

  it("says it ignores a skip the merge request wrote without naming it when the log counts findings", () => {
    mrPipeline();
    const warning = vi.spyOn(log, "warning");
    const out = suppressConcerns(
      [concern("main.tf", 2)],
      dir,
      undefined,
      inlineAcceptedForRun(dir, { countsOnly: true }),
    );
    expect(out[0]?.suppression).toBeUndefined();
    const logged = warning.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain("ignoring an inline suppression this pull request wrote");
    expect(logged).not.toContain("CKV_AWS_20");
    expect(logged).not.toContain("main.tf");
  });

  it("names the skip it ignores when the log may name findings", () => {
    mrPipeline();
    const warning = vi.spyOn(log, "warning");
    suppressConcerns([concern("main.tf", 2)], dir, undefined, inlineAcceptedForRun(dir));
    const logged = warning.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain('"checkov:CKV_AWS_20" at main.tf:1');
  });

  it("leaves a branch pipeline alone", () => {
    vi.stubEnv("GITLAB_CI", "true");
    vi.stubEnv("CI_PIPELINE_SOURCE", "push");
    expect(inlineAcceptedForRun(dir)).toBeUndefined();
  });
});

describe("gate settings and baseline on a GitLab merge request pipeline", () => {
  it("reads .arkwarden.yml from the target branch", () => {
    mrPipeline();
    const base = gateBase();
    expect(base).toEqual({ kind: "base", ref: "main" });
    const source = readConfigAtBaseRef(dir, base.kind === "base" ? base.ref : undefined);
    expect(source.kind === "file" ? source.raw : "").toBe("fail_on: action-required\n");
  });

  it("diffs against the target branch's baseline, not the one the merge request wrote", () => {
    mrPipeline();
    expect(loadBaselineWithMetaForRun(dir).baseline).toEqual({
      keys: new Set(["a", "b"]),
      created: "2026-01-01",
    });
  });

  it("uses no baseline, and says so, when the target branch cannot be read", () => {
    mrPipeline("gone");
    const out = loadBaselineWithMetaForRun(dir);
    expect(out.baseline).toBeNull();
    expect(out.note).toMatch(/gone/);
  });
});
