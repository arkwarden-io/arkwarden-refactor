import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { completeRange, fetchCommit, hasCommit, mergeBaseOf } from "#app/mcp/terraform/baseHistory";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf-8",
  }).trim();

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "iw-base-history-"));
  dirs.push(d);
  return d;
}

/**
 * An origin with main (c1, base) and a feature branch of three commits off it,
 * plus `merge`: what GitHub's refs/pull/N/merge is, the base merged with the head.
 */
function origin(): { dir: string; base: string; head: string; merge: string } {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (file: string, msg: string) => {
    writeFileSync(join(dir, file), `${msg}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", msg);
  };
  commit("a.txt", "c1");
  commit("b.txt", "base");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "feature");
  commit("f1.txt", "f1");
  commit("f2.txt", "f2");
  commit("f3.txt", "f3");
  const head = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "merge", base);
  git(dir, "merge", "-q", "--no-ff", "-m", "merge", head);
  const merge = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  // main moves on after the fork, so the head checkout's fork point is not main's tip
  commit("later.txt", "later");
  return { dir, base, head, merge };
}

function clone(from: string, ...args: string[]): string {
  const dir = tmp();
  git(dir, "clone", "-q", ...args, `file://${from}`, ".");
  return dir;
}

describe("fetching what a shallow review checkout lacks", () => {
  it("fetches the base commit a depth-1 head checkout does not have", async () => {
    const o = origin();
    const cwd = clone(o.dir, "--depth=1", "--branch", "feature");

    expect(hasCommit(cwd, o.base)).toBe(false);
    expect(await fetchCommit(cwd, o.base)).toBe(true);
    expect(hasCommit(cwd, o.base)).toBe(true);
  });

  it("deepens a head checkout until it reaches the fork point", async () => {
    const o = origin();
    const cwd = clone(o.dir, "--depth=1", "--branch", "feature");
    await fetchCommit(cwd, o.base);

    // the two tips share no visible history yet
    expect(git(cwd, "rev-parse", "--is-shallow-repository")).toBe("true");
    expect(await mergeBaseOf(cwd, o.base)).toBe(o.base);
  });

  it("reads the base off a depth-2 merge checkout without fetching, then completes the PR's commits on demand", async () => {
    const o = origin();
    const cwd = clone(o.dir, "--depth=2", "--branch", "merge");

    expect(hasCommit(cwd, o.base)).toBe(true);
    expect(await mergeBaseOf(cwd, o.base)).toBe(o.base);
    // the PR's own commits are cut off at the boundary: scanning base..HEAD now
    // would read f3 as a commit that adds everything
    expect(await completeRange(cwd, o.base)).toBe(true);
    expect(git(cwd, "rev-list", "--count", `${o.base}..HEAD`)).toBe("4");
    expect(git(cwd, "rev-list", "--parents", `${o.base}..HEAD`).split("\n")).toSatisfy(
      (lines: string[]) => lines.every((l) => l.includes(" ")),
    );
  });

  it("does not turn a full clone shallow, and fetches nothing it already has", async () => {
    const o = origin();
    const cwd = clone(o.dir);

    expect(hasCommit(cwd, o.base)).toBe(true);
    expect(await mergeBaseOf(cwd, o.base)).toBe(o.base);
    expect(await completeRange(cwd, o.base)).toBe(true);
    expect(await fetchCommit(cwd, o.base)).toBe(true);
    expect(git(cwd, "rev-parse", "--is-shallow-repository")).toBe("false");
  });

  it("reports a commit origin does not have, rather than throwing", async () => {
    const o = origin();
    const cwd = clone(o.dir, "--depth=1", "--branch", "feature");

    expect(await fetchCommit(cwd, "f".repeat(40))).toBe(false);
    expect(hasCommit(cwd, "f".repeat(40))).toBe(false);
  });

  it("gives up on a range it cannot complete when origin is gone", async () => {
    const o = origin();
    const cwd = clone(o.dir, "--depth=2", "--branch", "merge");
    rmSync(o.dir, { recursive: true, force: true });

    expect(await completeRange(cwd, o.base)).toBe(false);
    expect(await mergeBaseOf(cwd, o.base)).toBe(o.base);
  });
});
