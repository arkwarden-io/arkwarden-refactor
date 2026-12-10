import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inlineAcceptedForRun, suppressConcerns } from "#app/mcp/terraform/suppressions";
import type { Concern } from "#app/mcp/terraform/types";

/**
 * An Azure Pipelines pull request build sets no GITHUB_* variable. The waivers it honours must still
 * come from the target branch, never from the tree the pull request wrote.
 */

const BASE_TF = `resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n`;
const HEAD_TF = `# checkov:skip=CKV_AWS_20:accepted\nresource "aws_s3_bucket" "b" {\n  bucket = "x"\n  acl    = "public-read"\n}\n`;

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
  dir = mkdtempSync(join(tmpdir(), "ado-pr-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "main.tf"), BASE_TF);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "main.tf"), HEAD_TF);
  // the PR also writes a waiver of its own
  writeFileSync(
    join(dir, ".arkwarden.yml"),
    "suppressions:\n  - rule: CKV_AWS_20\n    reason: accepted\n",
  );
  git("add", "-A");
  git("commit", "-q", "-m", "pr");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function adoPr(target: string | undefined = "refs/heads/main") {
  vi.stubEnv("BUILD_REASON", "PullRequest");
  vi.stubEnv("SYSTEM_PULLREQUEST_PULLREQUESTID", "22");
  if (target !== undefined) vi.stubEnv("SYSTEM_PULLREQUEST_TARGETBRANCH", target);
  vi.stubEnv("SYSTEM_PULLREQUEST_SOURCEBRANCH", "refs/heads/feature");
}

describe("waivers on an Azure DevOps pull request build", () => {
  it("does not honour a suppression block or an inline skip the pull request wrote", () => {
    adoPr();
    const out = suppressConcerns(
      [concern("main.tf", 2)],
      dir,
      undefined,
      inlineAcceptedForRun(dir),
    );
    expect(out[0]?.suppression).toBeUndefined();
  });

  it("still honours an inline skip the target branch already carries", () => {
    // the base carries the same directive on the same resource, one line higher
    writeFileSync(join(dir, "main.tf"), HEAD_TF);
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "main.tf"), `# checkov:skip=CKV_AWS_20:accepted\n${BASE_TF}`);
    git("commit", "-q", "-am", "base waiver");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "feature");
    adoPr();
    const out = suppressConcerns(
      [concern("main.tf", 2)],
      dir,
      undefined,
      inlineAcceptedForRun(dir),
    );
    expect(out[0]?.suppression?.source).toBe("inline");
  });

  it("applies no waiver when a pull request build names no target branch", () => {
    adoPr(undefined);
    const out = suppressConcerns(
      [concern("main.tf", 2)],
      dir,
      undefined,
      inlineAcceptedForRun(dir),
    );
    expect(out[0]?.suppression).toBeUndefined();
  });

  it("applies no waiver when the target branch cannot be read", () => {
    adoPr("refs/heads/does-not-exist");
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
    const accepted = inlineAcceptedForRun(dir);
    expect(accepted).toBeDefined();
    expect(
      accepted?.({ file: "main.tf", line: 1, rule: "CKV_AWS_20", tool: "checkov" } as never),
    ).toBe(false);
  });

  it("leaves a build that is not a pull request alone", () => {
    vi.stubEnv("BUILD_REASON", "IndividualCI");
    expect(inlineAcceptedForRun(dir)).toBeUndefined();
  });
});
