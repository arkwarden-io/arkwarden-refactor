import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readGitBlobs, readGitFilesAtRef } from "#app/mcp/terraform/subprocess";

// real git: the point is what git's own protocol does with awkward names, which a mock
// would only restate.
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
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-gitfiles-"));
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

describe("readGitFilesAtRef", () => {
  it("reads paths with spaces next to plain ones, relative to the repository root", () => {
    const repo = repoWith({
      "main.tf": "root\n",
      "my dir/a file.tf": "spaced\n",
      "sub/main.tf": "sub\n",
    });
    const files = readGitFilesAtRef(join(repo, "sub"), "HEAD", [
      "my dir/a file.tf",
      "main.tf",
      "sub/main.tf",
    ]);
    expect(Object.fromEntries(files)).toEqual({
      "my dir/a file.tf": "spaced\n",
      "main.tf": "root\n",
      "sub/main.tf": "sub\n",
    });
  });

  it("reads a name that looks like a batch header as itself", () => {
    const repo = repoWith({ "a blob 1.tf": "x\n", "b.tf": "after\n" });
    const files = readGitFilesAtRef(repo, "HEAD", ["a blob 1.tf", "b.tf"]);
    expect(Object.fromEntries(files)).toEqual({ "a blob 1.tf": "x\n", "b.tf": "after\n" });
  });

  it("answers null for a path that is not in the commit, however it is spelt", () => {
    const repo = repoWith({ "main.tf": "kept\n", "dir/x.tf": "x\n" });
    // none of these exists; the last two are spelt like the header of a blob and of a miss
    const files = readGitFilesAtRef(repo, "HEAD", [
      "new.tf",
      "ghost blob 3",
      "ghost missing",
      "dir",
      "main.tf",
    ]);
    expect(Object.fromEntries(files)).toEqual({
      "new.tf": null,
      "ghost blob 3": null,
      "ghost missing": null,
      dir: null,
      "main.tf": "kept\n",
    });
  });

  it("does not read a wildcard as a pattern", () => {
    const repo = repoWith({ "a.tf": "a\n" });
    expect(readGitFilesAtRef(repo, "HEAD", ["*.tf"]).get("*.tf")).toBeNull();
  });

  it("refuses a name with a line break, a carriage return or a NUL, rather than reading around it", () => {
    const repo = repoWith({ "main.tf": "kept\n", "a\nb.tf": "odd\n" });
    expect(() => readGitFilesAtRef(repo, "HEAD", ["main.tf", "a\nb.tf"])).toThrow(
      /plain file name/,
    );
    expect(() => readGitFilesAtRef(repo, "HEAD", ["a\rb.tf"])).toThrow(/plain file name/);
    expect(() => readGitFilesAtRef(repo, "HEAD", ["a\0b.tf"])).toThrow(/plain file name/);
  });

  it("throws on a ref git cannot resolve, and on one that reads as an option", () => {
    const repo = repoWith({ "main.tf": "kept\n" });
    expect(() => readGitFilesAtRef(repo, "no-such-ref", ["main.tf"])).toThrow(/ls-tree/);
    expect(() => readGitFilesAtRef(repo, "--help", ["main.tf"])).toThrow(/not a revision/);
  });

  it("starts nothing for no paths", () => {
    expect(readGitFilesAtRef("/nonexistent", "HEAD", []).size).toBe(0);
  });
});

describe("readGitBlobs", () => {
  it("reads blobs by id, in order, and skips the body of an object that is not a blob", () => {
    const repo = repoWith({ "a.tf": "first\n", "b.tf": "second\n" });
    const tree = git(repo, "rev-parse", "HEAD^{tree}");
    const a = git(repo, "rev-parse", "HEAD:a.tf");
    const b = git(repo, "rev-parse", "HEAD:b.tf");
    expect(readGitBlobs(repo, [a, tree, b])).toEqual(["first\n", undefined, "second\n"]);
  });

  it("answers undefined for an object that is not there, and still reads the next one", () => {
    const repo = repoWith({ "a.tf": "first\n" });
    const a = git(repo, "rev-parse", "HEAD:a.tf");
    expect(readGitBlobs(repo, ["0".repeat(40), a])).toEqual([undefined, "first\n"]);
  });

  it("returns null for anything that is not an object id, so no name can reach the batch", () => {
    const repo = repoWith({ "a.tf": "first\n" });
    const a = git(repo, "rev-parse", "HEAD:a.tf");
    expect(readGitBlobs(repo, ["HEAD:a.tf"])).toBeNull();
    expect(readGitBlobs(repo, [a, `${a}\n${a}`])).toBeNull();
    expect(readGitBlobs(repo, [`${a} blob 5`])).toBeNull();
  });

  it("returns null when git fails", () => {
    expect(readGitBlobs(tmpdir(), ["a".repeat(40)])).toBeNull();
  });
});
