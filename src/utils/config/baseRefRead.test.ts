import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BaseRefUnavailableError,
  ensureBaseRef,
  readFileAtBaseRef,
  resolveBaseCommitRef,
} from "#app/utils/config/baseRefRead";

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
  const d = mkdtempSync(join(tmpdir(), "iw-base-ref-read-"));
  dirs.push(d);
  return d;
}

/** An origin with main (one commit, carrying the policy) and a feature branch off it. */
function origin(): { dir: string; base: string } {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".arkwarden.yml"), "severity_threshold: low\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, ".arkwarden.yml"), "severity_threshold: critical\n");
  git(dir, "commit", "-qam", "relax the policy");
  git(dir, "checkout", "-q", "main");
  return { dir, base };
}

/** a depth-1, single-branch checkout of the feature branch: no origin/main. */
function shallowHead(from: string): string {
  const dir = tmp();
  git(dir, "clone", "-q", "--depth=1", "--branch", "feature", `file://${from}`, ".");
  return dir;
}

/** a pull_request event file naming `baseSha` as the base of `main`. */
function eventEnv(baseSha: string): NodeJS.ProcessEnv {
  const file = join(tmp(), "event.json");
  writeFileSync(
    file,
    JSON.stringify({
      action: "opened",
      number: 7,
      pull_request: {
        number: 7,
        title: "t",
        body: null,
        draft: false,
        head: { sha: "1".repeat(40), ref: "feature", repo: { id: 1 } },
        base: { sha: baseSha, ref: "main", repo: { id: 1 } },
      },
    }),
  );
  return { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: file };
}

const remoteTrackingMain = (cwd: string) => git(cwd, "rev-parse", "refs/remotes/origin/main");

describe("ensureBaseRef", () => {
  it("fetches origin/<base> into a depth-1 head checkout that lacks it", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    expect(() => remoteTrackingMain(cwd)).toThrow();

    ensureBaseRef(cwd, "main", {});

    expect(remoteTrackingMain(cwd)).toBe(o.base);
  });

  it("still fetches when the job's token is handed to git through the environment", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);

    ensureBaseRef(cwd, "main", { GITHUB_TOKEN: "ghs_test" });

    expect(remoteTrackingMain(cwd)).toBe(o.base);
  });

  it("makes the base's policy readable instead of the head's", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);

    const source = readFileAtBaseRef(cwd, "main", ".arkwarden.yml");

    expect(source).toMatchObject({ kind: "file", raw: "severity_threshold: low\n" });
  });

  it("does not turn a full clone shallow", () => {
    const o = origin();
    const cwd = tmp();
    git(cwd, "clone", "-q", "--branch", "feature", "--single-branch", `file://${o.dir}`, ".");

    ensureBaseRef(cwd, "main", {});

    expect(git(cwd, "rev-parse", "--is-shallow-repository")).toBe("false");
    expect(remoteTrackingMain(cwd)).toBe(o.base);
  });

  /** a head checkout that already holds origin/main at the base, with main moved on in origin. */
  function checkoutThenMainMoves(): { cwd: string; base: string; moved: string } {
    const o = origin();
    const cwd = shallowHead(o.dir);
    git(cwd, "fetch", "-q", "--depth=1", "origin", "+refs/heads/main:refs/remotes/origin/main");
    writeFileSync(join(o.dir, "later.txt"), "later\n");
    git(o.dir, "add", ".");
    git(o.dir, "commit", "-qm", "later");
    return { cwd, base: o.base, moved: git(o.dir, "rev-parse", "main") };
  }

  it("skips the fetch when the ref exists and points at the event's base SHA", () => {
    const s = checkoutThenMainMoves();

    ensureBaseRef(s.cwd, "main", eventEnv(s.base));

    expect(remoteTrackingMain(s.cwd)).toBe(s.base);
  });

  it("skips the fetch when there is no event to compare the ref with", () => {
    const s = checkoutThenMainMoves();

    ensureBaseRef(s.cwd, "main", {});

    expect(remoteTrackingMain(s.cwd)).toBe(s.base);
  });

  it("fetches again when the ref does not match the event's base SHA", () => {
    const s = checkoutThenMainMoves();

    ensureBaseRef(s.cwd, "main", eventEnv(s.moved));

    expect(remoteTrackingMain(s.cwd)).toBe(s.moved);
  });

  it("fails closed with a clear error when the fetch fails and the ref is missing", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    git(cwd, "remote", "set-url", "origin", "file:///nonexistent/origin.git");

    expect(() => ensureBaseRef(cwd, "main", {})).toThrow(BaseRefUnavailableError);
    expect(() => ensureBaseRef(cwd, "main", {})).toThrow(/could not be fetched/);
  });

  it("fails closed when the base branch does not exist on origin", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);

    expect(() => ensureBaseRef(cwd, "release", {})).toThrow(BaseRefUnavailableError);
  });

  it("keeps an existing ref when a refresh fails, since the checkout wrote it", () => {
    const s = checkoutThenMainMoves();
    git(s.cwd, "remote", "set-url", "origin", "file:///nonexistent/origin.git");

    // the event names a different base, so a refresh is attempted and fails
    expect(() => ensureBaseRef(s.cwd, "main", eventEnv(s.moved))).not.toThrow();
    expect(remoteTrackingMain(s.cwd)).toBe(s.base);
  });

  it.each(["--upload-pack=touch /tmp/x", "-main", "a..b", "a b", "main.lock", "", "x//y", "x/"])(
    "refuses to fetch a branch named %j",
    (name) => {
      const o = origin();
      const cwd = shallowHead(o.dir);

      expect(() => ensureBaseRef(cwd, name, {})).toThrow(BaseRefUnavailableError);
    },
  );
});

describe("resolveBaseCommitRef", () => {
  it("fails closed rather than reporting the base as unreadable", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    git(cwd, "remote", "set-url", "origin", "file:///nonexistent/origin.git");

    expect(() => resolveBaseCommitRef(cwd, "main")).toThrow(BaseRefUnavailableError);
  });
});

describe("a ref the pull request controls cannot stand in for the base", () => {
  /** the head's own commit, which a hostile tag or branch would name. */
  const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");

  it("reads the remote-tracking base even when a tag named origin/main points elsewhere", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    ensureBaseRef(cwd, "main", {});
    git(cwd, "tag", "origin/main", head(cwd));
    git(cwd, "tag", "main", head(cwd));

    expect(resolveBaseCommitRef(cwd, "main")).toBe(o.base);
    const source = readFileAtBaseRef(cwd, "main", ".arkwarden.yml");
    expect(source.kind === "file" ? source.raw : "").toBe("severity_threshold: low\n");
  });

  it("does not take a local branch or tag named like the base when the base cannot be fetched", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    git(cwd, "remote", "set-url", "origin", "file:///nonexistent/origin.git");
    git(cwd, "branch", "main", head(cwd));
    git(cwd, "tag", "origin/main", head(cwd));

    expect(() => resolveBaseCommitRef(cwd, "main")).toThrow(BaseRefUnavailableError);
    expect(() => readFileAtBaseRef(cwd, "main", ".arkwarden.yml")).toThrow(BaseRefUnavailableError);
  });

  it("does not take a tag that spells the whole remote-tracking name", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    git(cwd, "remote", "set-url", "origin", "file:///nonexistent/origin.git");
    git(cwd, "tag", "refs/remotes/origin/main", head(cwd));

    expect(() => resolveBaseCommitRef(cwd, "main")).toThrow(BaseRefUnavailableError);
  });

  it("returns the commit it read, so every later read is of one commit", () => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    expect(resolveBaseCommitRef(cwd, "main")).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it.each(["@{-1}", "main@{1}", "HEAD", "a:b", "a~1", "a^"])("refuses a base named %j", (name) => {
    const o = origin();
    const cwd = shallowHead(o.dir);
    expect(() => ensureBaseRef(cwd, name, {})).toThrow(BaseRefUnavailableError);
  });
});
