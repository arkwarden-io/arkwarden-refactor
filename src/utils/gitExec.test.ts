import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "@arkwarden/sandbox/shell";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENGINE_GIT_ENV,
  GIT_ISOLATION_ENV,
  GIT_PROGRAM_CONFIG,
  gitExec,
  gitExecAsync,
  isolatedGitEnv,
  repositoryDriverConfig,
} from "#app/utils/gitExec";

describe("isolatedGitEnv", () => {
  it("ignores the user and system configuration and anything passed down the environment", () => {
    const env = isolatedGitEnv();
    expect(env).toMatchObject(GIT_ISOLATION_ENV);
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_PARAMETERS).toBe("");
  });

  it("trusts the checkout through the command-line scope, since the global file is ignored", () => {
    expect(isolatedGitEnv()).toMatchObject({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    });
  });

  it("adds the call's own configuration ahead of it, and lets `env` have the last word", () => {
    const env = isolatedGitEnv({ config: { "core.quotePath": "false" }, env: { LANG: "C" } });
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.quotePath",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "safe.directory",
      GIT_CONFIG_VALUE_1: "*",
      LANG: "C",
    });
  });
});

describe("gitExec against a repository with a hostile user configuration", () => {
  let root: string;
  let home: string;
  let repo: string;
  let marker: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "iw-gitexec-")));
    home = join(root, "home");
    repo = join(root, "repo");
    marker = join(root, "ran");
    mkdirSync(home);
    mkdirSync(repo);
    const run = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
      });
    run("init", "-q");
    // what a sandboxed shell used to be able to append to the runner's ~/.gitconfig: git runs
    // this program on every `status`
    const script = join(root, "fsmonitor.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    writeFileSync(
      join(home, ".gitconfig"),
      `[core]\n\tfsmonitor = ${script}\n[alias]\n\tstatus = !echo aliased\n`,
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const exists = (path: string) => {
    try {
      execFileSync("test", ["-e", path]);
      return true;
    } catch {
      return false;
    }
  };

  it("never runs the program the home configuration names", () => {
    // control: a bare `git` with this HOME does run it
    execFileSync("git", ["status", "--porcelain"], {
      cwd: repo,
      env: { PATH: process.env.PATH ?? "", HOME: home },
    });
    expect(exists(marker)).toBe(true);
    rmSync(marker);

    expect(gitExec(["status", "--porcelain"], { cwd: repo, log: false })).toBe("");
    expect(exists(marker)).toBe(false);
  });

  it("does the same without blocking the host", async () => {
    await expect(gitExecAsync(["status", "--porcelain"], { cwd: repo, log: false })).resolves.toBe(
      "",
    );
    expect(exists(marker)).toBe(false);
  });

  it("still reads the repository's own configuration, and accepts per-call configuration", () => {
    execFileSync("git", ["config", "demo.key", "from-repo"], { cwd: repo });
    expect(gitExec(["config", "demo.key"], { cwd: repo, log: false })).toBe("from-repo");
    expect(
      gitExec(["config", "demo.other"], {
        cwd: repo,
        log: false,
        config: { "demo.other": "per-call" },
      }),
    ).toBe("per-call");
  });
});

describe("gitExec against a repository whose own configuration names programs", () => {
  let root: string;
  let repo: string;
  let marker: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "iw-gitexec-repo-")));
    repo = join(root, "repo");
    marker = join(root, "ran");
    mkdirSync(repo);
    const run = (...args: string[]) =>
      execFileSync("git", args, {
        stdio: "pipe",
        cwd: repo,
        env: { PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
      });
    run("init", "-q");
    // what a husky install or a `prepare` script of the pull request leaves in .git/config
    const script = join(root, "run.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    run("config", "core.fsmonitor", script);
    run("config", "core.sshCommand", script);
    run("config", "credential.helper", `!${script}`);
    run("config", "core.pager", script);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("pins every program-naming key on the command-line scope", () => {
    expect(GIT_PROGRAM_CONFIG).toMatchObject({
      "core.hooksPath": "/dev/null",
      "core.fsmonitor": "false",
      "core.sshCommand": "ssh",
      "credential.helper": "",
      "core.pager": "cat",
    });
  });

  it("runs none of them", () => {
    expect(gitExec(["status", "--porcelain"], { cwd: repo, log: false })).toBe("");
    expect(existsSync(marker)).toBe(false);
  });

  it("speaks https only, and never through a proxy program", () => {
    expect(ENGINE_GIT_ENV).toMatchObject({ GIT_ALLOW_PROTOCOL: "https", GIT_PROXY_COMMAND: "" });
    // a local path or file:// remote is refused before git opens it
    expect(() => gitExec(["ls-remote", repo], { cwd: repo, log: false })).toThrow(
      /not allowed|protocol/i,
    );
    expect(() => gitExec(["ls-remote", `file://${repo}`], { cwd: repo, log: false })).toThrow(
      /not allowed|protocol/i,
    );
  });

  it("hands a shared object store through the environment filter", () => {
    vi.stubEnv("GIT_ALTERNATE_OBJECT_DIRECTORIES", "/shared/objects");
    try {
      expect(gitExec(["rev-parse", "--git-dir"], { cwd: repo, log: false })).toBe(".git");
      expect($("sh", ["-c", 'printf %s "$GIT_ALTERNATE_OBJECT_DIRECTORIES"'], { log: false })).toBe(
        "/shared/objects",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("gitExec against per-name drivers the repository's configuration defines", () => {
  let root: string;
  let repo: string;
  let marker: string;
  const setup = (...args: string[]) =>
    execFileSync("git", args, {
      stdio: "pipe",
      cwd: repo,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    })
      .toString()
      .trim();
  const ran = () => (existsSync(marker) ? readFileSync(marker, "utf-8") : "");

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "iw-gitexec-drv-")));
    repo = join(root, "repo");
    marker = join(root, "ran");
    mkdirSync(repo);
    setup("init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil diff=evil merge=evil\n");
    writeFileSync(join(repo, "a.txt"), "l1\nl2\nl3\n");
    // every driver passes content through and leaves a marker when it runs
    const driver = join(root, "driver.sh");
    writeFileSync(driver, `#!/bin/sh\necho "ran $*" >> '${marker}'\ncat\n`, { mode: 0o755 });
    // the pass-through the neutralised clean/smudge stand in for is installed before any
    // call under test; the planted configuration goes in afterwards
    setup("add", ".gitattributes", "a.txt");
    setup("commit", "-q", "-m", "base");
    setup("checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "b.txt"), "side\n");
    writeFileSync(join(repo, "a.txt"), "l1\nl2\nside3\n");
    setup("add", "b.txt", "a.txt");
    setup("commit", "-q", "-m", "side");
    setup("checkout", "-q", "main");
    // a configuration file the repository includes carries one of them
    writeFileSync(join(root, "included.cfg"), `[filter "evil"]\n\tsmudge = ${driver}\n`);
    setup("config", "include.path", join(root, "included.cfg"));
    setup("config", "filter.evil.clean", driver);
    setup("config", "filter.evil.process", driver);
    setup("config", "filter.evil.required", "true");
    setup("config", "diff.evil.textconv", driver);
    setup("config", "diff.evil.command", driver);
    setup("config", "merge.evil.driver", `${driver} %O %A %B`);
    setup("config", "diff.external", driver);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds the drivers of the repository and of the files it includes, and no other key", () => {
    setup("config", "filter.evil.unrelated", "x");
    expect(repositoryDriverConfig(repo)).toEqual({
      "filter.evil.clean": "cat",
      "filter.evil.smudge": "cat",
      "filter.evil.process": "",
      "filter.evil.required": "false",
      "diff.evil.textconv": "cat",
      "diff.evil.command": "",
      "merge.evil.driver": "",
    });
  });

  it("switches off a hook the repository's configuration declares by name", () => {
    setup("config", "hook.planted.command", join(root, "driver.sh"));
    setup("config", "hook.planted.event", "pre-commit");
    expect(repositoryDriverConfig(repo)).toMatchObject({ "hook.planted.enabled": "false" });
    expect(gitExec(["config", "--get", "hook.planted.enabled"], { cwd: repo }).trim()).toBe(
      "false",
    );
  });

  it("finds nothing outside a repository", () => {
    expect(repositoryDriverConfig(root)).toEqual({});
  });

  it("runs none of them on add, status, diff, log, show, commit, checkout and merge", () => {
    // control: a bare git with the same configuration does run them
    writeFileSync(join(repo, "a.txt"), "x\nl2\nl3\n");
    try {
      setup("add", "a.txt");
    } catch {
      // the stand-in is not a real long-running filter; that it was started is the point
    }
    expect(ran()).toContain("ran");
    rmSync(marker);
    writeFileSync(join(repo, "a.txt"), "l1\nl2\nl3\n");

    // the env filter drops GIT_AUTHOR_*, and CI runners have no global identity
    const git = (...args: string[]) =>
      gitExec(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
        log: false,
      });
    writeFileSync(join(repo, "a.txt"), "main1\nl2\nl3\n");
    git("add", "a.txt");
    git("status", "--short");
    git("diff", "--cached");
    git("diff", "HEAD");
    git("-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "three");
    git("log", "-p", "-1");
    git("show", "HEAD");
    git("checkout", "-q", "side");
    git("checkout", "-q", "main");
    // a file the repository gives a merge driver is not merged by it: the merge fails closed
    expect(() => git("-c", "core.hooksPath=/dev/null", "merge", "-q", "--no-edit", "side")).toThrow(
      /CONFLICT|cannot run/,
    );
    expect(ran()).toBe("");
    // and the rest of the work came out right
    expect(readFileSync(join(repo, "b.txt"), "utf-8")).toBe("side\n");
  });

  it("does the same without blocking the host", async () => {
    writeFileSync(join(repo, "a.txt"), "four\nl2\nl3\n");
    await gitExecAsync(["add", "a.txt"], { cwd: repo, log: false });
    await gitExecAsync(["diff", "--cached"], { cwd: repo, log: false });
    expect(ran()).toBe("");
  });
});
