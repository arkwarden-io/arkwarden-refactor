import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_ISOLATION_ENV, gitExec, gitExecAsync, isolatedGitEnv } from "#app/utils/gitExec";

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
