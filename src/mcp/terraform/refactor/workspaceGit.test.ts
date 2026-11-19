import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changedFilesSinceBase, readTreeAtRef } from "#app/mcp/terraform/refactor/workspace";

// real git: the bug these cover is git's own path semantics (ls-tree and diff
// print cwd-relative or root-relative paths, `show` reads root-relative ones),
// which a mock would only restate.
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-wsgit-"));
  tempDirs.push(dir);
  git(dir, "init", "-q");
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

describe("readTreeAtRef from a subdirectory", () => {
  it("reads the subdirectory's own file, not the root file of the same name", () => {
    const repo = repoWith({
      "main.tf": 'resource "aws_s3_bucket" "root" {}\n',
      "infra/main.tf": 'resource "aws_s3_bucket" "sub" {}\n',
    });
    const files = readTreeAtRef(join(repo, "infra"), "HEAD");
    expect(files).toEqual([{ path: "main.tf", hcl: 'resource "aws_s3_bucket" "sub" {}\n' }]);
  });

  it("reads a non-ASCII path instead of dropping it", () => {
    const repo = repoWith({ "módulos/main.tf": 'resource "aws_s3_bucket" "m" {}\n' });
    const files = readTreeAtRef(repo, "HEAD");
    expect(files?.map((f) => f.path)).toEqual(["módulos/main.tf"]);
  });
});

describe("changedFilesSinceBase from a subdirectory", () => {
  it("lists changed files relative to cwd, and leaves out files above it", () => {
    const repo = repoWith({ "main.tf": "# a\n", "infra/main.tf": "# b\n" });
    const base = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "main.tf"), "# a changed\n");
    writeFileSync(join(repo, "infra/main.tf"), "# b changed\n");
    expect(changedFilesSinceBase(join(repo, "infra"), base)).toEqual(["main.tf"]);
  });

  it("returns a non-ASCII path unquoted", () => {
    const repo = repoWith({ "módulos/main.tf": "# a\n" });
    const base = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "módulos/main.tf"), "# changed\n");
    expect(changedFilesSinceBase(repo, base)).toEqual(["módulos/main.tf"]);
  });
});
