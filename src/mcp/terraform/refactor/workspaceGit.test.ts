import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changedFilesSinceBase, readTreeAtRef } from "#app/mcp/terraform/refactor/workspace";

// a pass-through spy: every command still runs for real, but the test can count
// how many processes a read of the tree starts.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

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
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-wsgit-"));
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

describe("readTreeAtRef reads the tree in one batch", () => {
  const gitCalls = () =>
    vi
      .mocked(spawnSync)
      .mock.calls.filter((call) => basename(String(call[0])) === "git")
      .map((call) => (call[1] as string[])[0]);

  it("starts a fixed number of processes however many files the tree holds", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) files[`mod${i}/main.tf`] = `# file ${i}\n`;
    const repo = repoWith(files);
    vi.mocked(spawnSync).mockClear();

    const tree = readTreeAtRef(repo, "HEAD");

    expect(tree).toHaveLength(60);
    expect(gitCalls()).toEqual(["ls-tree", "cat-file"]);
  });

  it("keeps each file's own bytes: multi-byte text, no trailing newline, empty, and CRLF", () => {
    const repo = repoWith({
      "a.tf": 'name = "héllo — ✓"\n',
      "b.tf": "no newline at the end",
      "c.tf": "",
      "d.tfvars": "x = 1\r\ny = 2\r\n",
      "e.tf": "# last\n",
      "notes.md": "ignored\n",
    });

    const tree = readTreeAtRef(repo, "HEAD");

    expect(tree).toEqual([
      { path: "a.tf", hcl: 'name = "héllo — ✓"\n' },
      { path: "b.tf", hcl: "no newline at the end" },
      { path: "c.tf", hcl: "" },
      { path: "d.tfvars", hcl: "x = 1\r\ny = 2\r\n" },
      { path: "e.tf", hcl: "# last\n" },
    ]);
  });

  it("reads a path that contains a tab", () => {
    const repo = repoWith({ "odd\tname/main.tf": "# tab\n" });
    expect(readTreeAtRef(repo, "HEAD")).toEqual([{ path: "odd\tname/main.tf", hcl: "# tab\n" }]);
  });

  it("returns an empty tree for a ref with no Terraform files, and null for an unknown ref", () => {
    const repo = repoWith({ "README.md": "# hi\n" });
    expect(readTreeAtRef(repo, "HEAD")).toEqual([]);
    expect(readTreeAtRef(repo, "no-such-ref")).toBeNull();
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
