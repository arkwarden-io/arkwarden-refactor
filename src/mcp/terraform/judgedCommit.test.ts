// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { judgedCommit } from "#app/mcp/terraform/judgedCommit";

const root = mkdtempSync(join(tmpdir(), "judged-commit-"));
const origin = join(root, "origin");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const commit = (file: string) => {
  writeFileSync(join(origin, file), `# ${file}\n`);
  git(origin, "add", file);
  git(origin, "commit", "-qm", file);
  return git(origin, "rev-parse", "HEAD");
};

let prHead = "";
let base = "";
let merge = "";
let updated = "";

/** a depth-1 clone of one branch, as `actions/checkout` leaves it */
function checkout(branch: string): string {
  const dir = mkdtempSync(join(root, "clone-"));
  git(root, "clone", "-q", "--depth=1", "--branch", branch, pathToFileURL(origin).href, dir);
  return dir;
}

beforeAll(() => {
  git(root, "init", "-q", "-b", "main", origin);
  commit("main.tf");
  git(origin, "checkout", "-qb", "pr");
  prHead = commit("pr.tf");
  git(origin, "checkout", "-q", "main");
  base = commit("other.tf");
  git(origin, "checkout", "-qb", "merge");
  git(origin, "merge", "-q", "--no-ff", "-m", "merge", "pr");
  merge = git(origin, "rev-parse", "HEAD");
  // the branch after "Update branch": a later head, with the old one as its first parent
  git(origin, "checkout", "-qb", "updated", "pr");
  git(origin, "merge", "-q", "--no-ff", "-m", "update", "main");
  updated = git(origin, "rev-parse", "HEAD");
});

afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("judgedCommit", () => {
  it("claims the event head for a checkout of it", () => {
    expect(judgedCommit(checkout("pr"), prHead)).toBe(prHead);
  });

  it("claims the event head for its merge commit in a shallow clone", () => {
    const dir = checkout("merge");
    expect(git(dir, "rev-parse", "HEAD")).toBe(merge);
    vi.stubEnv("GITHUB_SHA", merge);
    expect(judgedCommit(dir, prHead)).toBe(prHead);
  });

  it("does not take a merge commit the run did not start on for the event head", () => {
    vi.stubEnv("GITHUB_SHA", base);
    expect(judgedCommit(checkout("merge"), prHead)).toBe(merge);
  });

  it("names the commit really checked out for another ref", () => {
    expect(judgedCommit(checkout("main"), prHead)).toBe(base);
  });

  it("does not take a later head that merged the base in for the event head", () => {
    vi.stubEnv("GITHUB_SHA", updated);
    expect(judgedCommit(checkout("updated"), prHead)).toBe(updated);
  });

  it("is the checked-out commit on a run with no event head", () => {
    expect(judgedCommit(checkout("main"), undefined)).toBe(base);
  });

  it.each([
    "pr.tf",
    "new.tf",
    "policy.rego",
    // git quotes this one unless told not to
    "réseau.tf",
    // left out of `git status`, but Terraform reads it
    "ignored.auto.tfvars",
  ])("names no commit when %s differs from it", (file) => {
    const dir = checkout("pr");
    writeFileSync(join(dir, ".gitignore"), "ignored.*\n");
    writeFileSync(join(dir, file), "# changed\n");
    expect(judgedCommit(dir, prHead)).toBeUndefined();
  });

  it("is not disturbed by a plan, lock file or downloaded module the workflow left", () => {
    const dir = checkout("pr");
    writeFileSync(join(dir, "plan.json"), "{}");
    writeFileSync(join(dir, ".terraform.lock.hcl"), "");
    mkdirSync(join(dir, ".terraform/modules/x"), { recursive: true });
    writeFileSync(join(dir, ".terraform/modules/x/main.tf"), "");
    expect(judgedCommit(dir, prHead)).toBe(prHead);
  });

  it("names no commit outside a git checkout", () => {
    expect(judgedCommit(mkdtempSync(join(root, "plain-")), prHead)).toBeUndefined();
  });
});
