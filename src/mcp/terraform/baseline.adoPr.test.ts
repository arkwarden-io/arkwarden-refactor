import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_FILENAME, loadBaselineWithMetaForRun } from "#app/mcp/terraform/baseline";
import { resetCheckedOutPrBase } from "#app/utils/config/gateBaseRef";

/**
 * `assess` reports a delta against the findings baseline. On a pull request build that baseline
 * must be the target branch's: a baseline the PR rewrote would shrink the delta it is judged by.
 */

const baseline = (created: string, keys: string[]) => JSON.stringify({ version: 1, created, keys });

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });

function commitAll(msg: string) {
  git("add", "-A");
  git("commit", "-q", "-m", msg);
}

beforeEach(() => {
  resetCheckedOutPrBase();
  dir = mkdtempSync(join(tmpdir(), "baseline-pr-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, BASELINE_FILENAME), baseline("2026-01-01", ["a", "b"]));
  commitAll("base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "feature");
  // the PR rewrites the baseline to accept more of its own findings
  writeFileSync(join(dir, BASELINE_FILENAME), baseline("2026-12-01", ["a", "b", "c", "d"]));
  commitAll("pr");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function adoPr(target: string | null = "refs/heads/main") {
  vi.stubEnv("BUILD_REASON", "PullRequest");
  vi.stubEnv("SYSTEM_PULLREQUEST_PULLREQUESTID", "22");
  if (target !== null) vi.stubEnv("SYSTEM_PULLREQUEST_TARGETBRANCH", target);
}

describe("the baseline assess diffs against on a pull request build", () => {
  it("reads the target branch's baseline on an Azure DevOps pull request build", () => {
    adoPr();
    const out = loadBaselineWithMetaForRun(dir);
    expect(out.baseline).toEqual({ keys: new Set(["a", "b"]), created: "2026-01-01" });
  });

  it("reads the base branch's baseline on a GitHub pull request run", () => {
    vi.stubEnv("GITHUB_BASE_REF", "main");
    expect(loadBaselineWithMetaForRun(dir).baseline?.keys).toEqual(new Set(["a", "b"]));
  });

  it("uses no baseline, and says so, when the base cannot be read", () => {
    adoPr("refs/heads/gone");
    const out = loadBaselineWithMetaForRun(dir);
    expect(out.baseline).toBeNull();
    expect(out.note).toMatch(/gone/);
  });

  it("uses no baseline when the target branch has none, even if the pull request adds one", () => {
    git("checkout", "-q", "main");
    git("rm", "-q", BASELINE_FILENAME);
    commitAll("drop baseline");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "feature");
    adoPr();
    expect(loadBaselineWithMetaForRun(dir).baseline).toBeNull();
  });

  it("uses no baseline, and says so, when a pull request build names no target", () => {
    adoPr(null);
    const out = loadBaselineWithMetaForRun(dir);
    expect(out.baseline).toBeNull();
    expect(out.note).toBeTruthy();
  });

  it("reads the checkout's own baseline when the run is not a pull request", () => {
    const out = loadBaselineWithMetaForRun(dir);
    expect(out.baseline?.keys).toEqual(new Set(["a", "b", "c", "d"]));
    expect(out.note).toBeUndefined();
  });
});
