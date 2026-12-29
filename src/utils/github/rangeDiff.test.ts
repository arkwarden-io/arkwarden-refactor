import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeIncrementalDiff } from "#app/utils/github/rangeDiff";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf-8",
  }).trim();

function commit(cwd: string, content: string, message: string): string {
  writeFileSync(join(cwd, "main.tf"), content);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

/** a repo whose `origin/main` is the base the PR branched from */
function repo(): { cwd: string; base: string } {
  const cwd = mkdtempSync(join(tmpdir(), "range-diff-"));
  dirs.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  const base = commit(
    cwd,
    'resource "aws_s3_bucket" "logs" {\n  bucket = "acme-logs"\n}\n',
    "base",
  );
  git(cwd, "update-ref", "refs/remotes/origin/main", base);
  git(cwd, "checkout", "-qb", "pr");
  return { cwd, base };
}

const RENAMED = (bucket: string) =>
  `resource "aws_s3_bucket" "access_logs" {\n  bucket = "${bucket}"\n}\n\nmoved {\n  from = aws_s3_bucket.logs\n  to   = aws_s3_bucket.access_logs\n}\n`;

describe("computeIncrementalDiff", () => {
  it("returns the new commit's change when range-diff cannot pair a small patch", async () => {
    // the shape range-diff reports as two unrelated patches: one line of a tiny
    // file changed between the pushes.
    const { cwd } = repo();
    const before = commit(cwd, RENAMED("acme-access-logs"), "rename");
    const head = commit(cwd, RENAMED("acme-logs"), "keep the bucket name");

    const diff = await computeIncrementalDiff({
      baseBranch: "main",
      beforeSha: before,
      headSha: head,
      cwd,
    });

    expect(diff).toContain('-  bucket = "acme-access-logs"');
    expect(diff).toContain('+  bucket = "acme-logs"');
  });

  it("pairs a rewritten version with the reviewed one and returns only what changed", async () => {
    const { cwd, base } = repo();
    const file = (last: string) =>
      `${Array.from({ length: 30 }, (_, i) => `# rule ${i}`).join("\n")}\n# ${last}\n`;
    const before = commit(cwd, file("first version"), "rules");
    git(cwd, "reset", "-q", "--hard", base);
    const head = commit(cwd, file("second version"), "rules, rewritten");

    const diff = await computeIncrementalDiff({
      baseBranch: "main",
      beforeSha: before,
      headSha: head,
      cwd,
    });

    expect(diff).toContain("second version");
    expect(diff).not.toContain("rule 0\n");
  });

  it("gives nothing for a rewritten history it cannot pair", async () => {
    const { cwd, base } = repo();
    const before = commit(cwd, RENAMED("acme-access-logs"), "rename");
    git(cwd, "reset", "-q", "--hard", base);
    const head = commit(cwd, RENAMED("acme-logs"), "rename, rewritten");

    await expect(
      computeIncrementalDiff({ baseBranch: "main", beforeSha: before, headSha: head, cwd }),
    ).resolves.toBeNull();
  });

  it("gives nothing when a merge brought base-branch changes along", async () => {
    const { cwd, base } = repo();
    const before = commit(cwd, RENAMED("acme-access-logs"), "rename");
    git(cwd, "checkout", "-q", "main");
    writeFileSync(join(cwd, "other.tf"), 'resource "aws_s3_bucket" "other" {\n  bucket = "o"\n}\n');
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "base moves on");
    git(cwd, "update-ref", "refs/remotes/origin/main", git(cwd, "rev-parse", "HEAD"));
    git(cwd, "checkout", "-q", "pr");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "merge", "-q", "--no-edit", "main");
    const head = commit(cwd, RENAMED("acme-logs"), "keep the bucket name");

    const diff = await computeIncrementalDiff({
      baseBranch: "main",
      beforeSha: before,
      headSha: head,
      cwd,
    });

    // range-diff may still pair these; what must never happen is the plain
    // fallback leaking the base branch's own change into the PR's increment.
    expect(diff ?? "").not.toContain("other.tf");
    expect(base).toBeTruthy();
  });

  it("does not run a diff driver planted in the repository config", async () => {
    // a host-mode lifecycle script can leave `diff.<name>.textconv` in .git/config; the
    // engine's own range-diff must read it as a plain cat, not start the program.
    const { cwd } = repo();
    const marker = join(cwd, "..", `range-diff-ran-${process.pid}`);
    dirs.push(marker);
    const script = join(cwd, "..", `range-diff-driver-${process.pid}.sh`);
    dirs.push(script);
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat "$1"\n`, { mode: 0o755 });
    writeFileSync(join(cwd, ".gitattributes"), "*.tf diff=planted\n");
    git(cwd, "config", "diff.planted.textconv", script);
    const before = commit(cwd, RENAMED("acme-access-logs"), "rename");
    const head = commit(cwd, RENAMED("acme-logs"), "keep the bucket name");

    await computeIncrementalDiff({ baseBranch: "main", beforeSha: before, headSha: head, cwd });

    expect(existsSync(marker)).toBe(false);
  });
});
