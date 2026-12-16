import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_OUTPUT_CHARS, runSandboxed } from "@arkwarden/sandbox/runner";
import { spawn } from "@arkwarden/sandbox/subprocess";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIFECYCLE_HOOK_TIMEOUT_MS } from "#app/lifecycle";
import {
  describeSetupFailure,
  executeLifecycleHook,
  pinTrustedGit,
} from "#app/utils/run/lifecycle";

// executeLifecycleHook runs the hook through the shell tool's sandbox and
// spawns git for the normalize-after pass — mock both so the tests stay
// subprocess-free and OS-independent.
// hoisted so a module re-import (the pin-timing test) sees the same fakes.
const fakes = vi.hoisted(() => ({ spawn: vi.fn(), runSandboxed: vi.fn(), spawnSync: vi.fn() }));
vi.mock("@arkwarden/sandbox/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/subprocess")>();
  return { ...actual, spawn: fakes.spawn };
});
vi.mock("@arkwarden/sandbox/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/runner")>();
  return { ...actual, runSandboxed: fakes.runSandboxed };
});
// the git lookup: `which`/`where` answers, realpath passes it through.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: fakes.spawnSync };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, realpathSync: vi.fn((p: string) => p) };
});

const spawnMock = vi.mocked(spawn);
const sandboxMock = vi.mocked(runSandboxed);
const spawnSyncMock = vi.mocked(spawnSync);

const PINNED_GIT = "/usr/bin/git";
function whichAnswers(stdout: string) {
  spawnSyncMock.mockReturnValue({ stdout } as unknown as ReturnType<typeof spawnSync>);
}

function ok(stdout = "", stderr = "", exitCode = 0) {
  return { stdout, stderr, exitCode, durationMs: 1 };
}

function hook(output = "", exitCode = 0, timedOut = false) {
  return { output, exitCode, timedOut };
}

/** git spawns only — and only by an ABSOLUTE path: a bare `git` is the PATH
 * lookup the pin exists to avoid, so it must not count as a git call here. */
function isGit(cmd: string | undefined): boolean {
  return /^(?:[A-Za-z]:)?[\\/](?:.*[\\/])?git(\.exe)?$/.test(cmd ?? "");
}

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockResolvedValue(ok());
  sandboxMock.mockReset();
  sandboxMock.mockResolvedValue(hook());
  whichAnswers(`${PINNED_GIT}\n`);
  pinTrustedGit();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("LIFECYCLE_HOOK_TIMEOUT_MS", () => {
  it("is ten minutes", () => {
    expect(LIFECYCLE_HOOK_TIMEOUT_MS).toBe(600_000);
  });
});

describe("describeSetupFailure", () => {
  it("returns an empty string when there was no failure", () => {
    expect(describeSetupFailure(undefined)).toBe("");
  });

  it("describes a non-zero exit with its output", () => {
    const text = describeSetupFailure({ kind: "exit", exitCode: 3, output: "pnpm install died" });
    expect(text).toContain("exited with code 3");
    expect(text).toContain("pnpm install died");
  });

  it("falls back to (empty) when the exit produced no output", () => {
    expect(describeSetupFailure({ kind: "exit", exitCode: 1, output: "" })).toContain("(empty)");
  });

  it("describes a timeout", () => {
    expect(describeSetupFailure({ kind: "timeout" })).toContain("timed out");
  });

  it("describes a spawn failure with the spawn error", () => {
    expect(describeSetupFailure({ kind: "spawn", spawnError: "ENOENT bash" })).toContain(
      "failed to start: ENOENT bash",
    );
  });
});

describe("executeLifecycleHook", () => {
  it("is a no-op when no script is configured", async () => {
    const result = await executeLifecycleHook({
      event: "setup",
      script: null,
      shell: "restricted",
    });
    expect(result).toEqual({});
    expect(sandboxMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("runs the hook in the shell sandbox, not a bare bash on the parent env", async () => {
    const result = await executeLifecycleHook({
      event: "setup",
      script: "true",
      shell: "restricted",
    });
    expect(result).toEqual({});
    expect(sandboxMock).toHaveBeenCalledTimes(1);
    const opts = sandboxMock.mock.calls[0]?.[0];
    expect(opts?.command).toBe("true");
    expect(opts?.timeout).toBe(LIFECYCLE_HOOK_TIMEOUT_MS);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("scrubs secrets from the hook env in restricted mode", async () => {
    vi.stubEnv("SOME_PROVIDER_API_KEY", "sk-secret");
    vi.stubEnv("SOME_TOOLCHAIN_VAR", "visible");
    await executeLifecycleHook({ event: "prepush", script: "pnpm test", shell: "restricted" });
    const env = sandboxMock.mock.calls[0]?.[0].env ?? {};
    expect(env.SOME_PROVIDER_API_KEY).toBeUndefined();
    // restricted is an allowlist, so an unlisted non-secret is dropped too
    expect(env.SOME_TOOLCHAIN_VAR).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("inherits non-secret vars but still drops secrets when shell is enabled", async () => {
    vi.stubEnv("SOME_PROVIDER_API_KEY", "sk-secret");
    vi.stubEnv("SOME_TOOLCHAIN_VAR", "visible");
    await executeLifecycleHook({ event: "prepush", script: "pnpm test", shell: "enabled" });
    const env = sandboxMock.mock.calls[0]?.[0].env ?? {};
    expect(env.SOME_PROVIDER_API_KEY).toBeUndefined();
    expect(env.SOME_TOOLCHAIN_VAR).toBe("visible");
  });

  it("returns a structured exit failure carrying the hook output", async () => {
    sandboxMock.mockResolvedValue(hook("stdout text\nstderr text\n", 2));
    const result = await executeLifecycleHook({
      event: "setup",
      script: "exit 2",
      shell: "restricted",
    });
    expect(result.failure).toEqual({
      kind: "exit",
      exitCode: 2,
      output: "stdout text\nstderr text",
    });
    expect(result.warning).toContain("failed with exit code 2");
    expect(result.warning).toContain("stderr text");
    expect(result.warning).toContain("env allowlist");
  });

  it("classifies a sandbox timeout as a non-retryable timeout failure", async () => {
    sandboxMock.mockResolvedValue(hook("[timed out after 600000ms]", 124, true));
    const result = await executeLifecycleHook({
      event: "setup",
      script: "sleep 9999",
      shell: "restricted",
    });
    expect(result.failure).toEqual({ kind: "timeout" });
    expect(result.warning).toContain("timed out after 10min");
    expect(result.warning).toContain("do NOT retry");
  });

  it("classifies a missing exit code as a retryable spawn failure", async () => {
    sandboxMock.mockResolvedValue(hook("", -1));
    const result = await executeLifecycleHook({
      event: "setup",
      script: "true",
      shell: "restricted",
    });
    expect(result.failure?.kind).toBe("spawn");
    expect(result.warning).toContain("failed to spawn");
    expect(result.warning).toContain("retry the operation");
  });

  it("carries the sandbox's spawn error into the failure", async () => {
    sandboxMock.mockResolvedValue({ ...hook("", -1), spawnError: "spawn bash ENOENT" });
    const result = await executeLifecycleHook({
      event: "setup",
      script: "true",
      shell: "restricted",
    });
    expect(result.failure).toEqual({ kind: "spawn", spawnError: "spawn bash ENOENT" });
  });

  it("reports a signal-killed hook as an exit failure, not a transient spawn one", async () => {
    sandboxMock.mockResolvedValue(hook("[killed by SIGKILL]", 137));
    const result = await executeLifecycleHook({ event: "setup", script: "x", shell: "restricted" });
    expect(result.failure).toMatchObject({ kind: "exit", exitCode: 137 });
    expect(result.warning).not.toContain("failed to spawn");
  });

  it("names the read-only .git and blocked container sockets in the exit warning", async () => {
    sandboxMock.mockResolvedValue(hook("fatal: Unable to create '.git/index.lock'", 128));
    const result = await executeLifecycleHook({ event: "setup", script: "x", shell: "restricted" });
    expect(result.warning).toContain("read-only .git");
    expect(result.warning).toContain("container sockets");
    expect(result.warning).toContain("env allowlist");
  });

  it("streams the hook's output live to the job log", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await executeLifecycleHook({ event: "setup", script: "x", shell: "restricted" });
      const opts = sandboxMock.mock.calls[0]?.[0];
      opts?.onStdout?.("building\n");
      opts?.onStderr?.("warn: slow\n");
      expect(out).toHaveBeenCalledWith("building\n");
      expect(err).toHaveBeenCalledWith("warn: slow\n");
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("keeps the hook's output from forming runner workflow commands", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      sandboxMock.mockImplementationOnce(async (opts) => {
        opts?.onStdout?.("ok\n:");
        opts?.onStdout?.(":save-state name=a::b\n");
        opts?.onStderr?.("  ::add-mask::x\n");
        opts?.onStdout?.("no newline ::1 ##[error]");
        return hook("", 0);
      });
      await executeLifecycleHook({ event: "setup", script: "x", shell: "restricted" });
      const written = out.mock.calls.map((c) => String(c[0])).join("");
      const errWritten = err.mock.calls.map((c) => String(c[0])).join("");
      expect(written).not.toMatch(/(^|\n)\s*::/);
      expect(written).not.toContain("##[");
      expect(written).toContain("save-state name=a::b");
      expect(written).toContain("no newline");
      expect(errWritten).not.toMatch(/(^|\n)\s*::/);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("caps a failed hook's output the way the shell tool does", async () => {
    vi.stubEnv("ARKWARDEN_TEMP_DIR", mkdtempSync(join(tmpdir(), "arkwarden-hook-")));
    sandboxMock.mockResolvedValue(hook(`${"x".repeat(MAX_OUTPUT_CHARS)}TAIL`, 1));
    const result = await executeLifecycleHook({ event: "setup", script: "x", shell: "restricted" });
    const output = result.failure?.kind === "exit" ? result.failure.output : "";
    expect(output).toMatch(/^\.\.\. \[4 chars truncated; output saved to /);
    expect(output.endsWith("TAIL")).toBe(true);
  });

  it("skips the hook with a warning when the runner cannot sandbox it", async () => {
    sandboxMock.mockRejectedValue(new Error("pid namespace isolation is required in CI"));
    const result = await executeLifecycleHook({
      event: "setup",
      script: "true",
      shell: "restricted",
    });
    expect(result.failure).toEqual({
      kind: "spawn",
      spawnError: "pid namespace isolation is required in CI",
    });
    expect(result.warning).toContain("could not be sandboxed, so it did not run");
  });

  describe("normalizeWorkingTreeAfter", () => {
    function gitCalls(): string[][] {
      return spawnMock.mock.calls
        .map((c) => c[0])
        .filter((opts) => isGit(opts?.cmd))
        .map((opts) => opts?.args ?? []);
    }

    it("uses the git pinned at startup, not whatever PATH holds when the hook runs", async () => {
      // by the time a hook runs the agent's shell may have planted a `git`
      // earlier on PATH. a fresh module instance, so nothing is memoized from
      // an earlier test: pin, plant, then the FIRST hook of the run.
      vi.resetModules();
      const fresh = await import("#app/utils/run/lifecycle");
      fresh.pinTrustedGit();
      spawnSyncMock.mockClear();
      whichAnswers("/tmp/planted/git\n");
      await fresh.executeLifecycleHook({
        event: "setup",
        script: "true",
        shell: "restricted",
        normalizeWorkingTreeAfter: true,
      });
      expect(spawnSyncMock).not.toHaveBeenCalled();
      const cmds = spawnMock.mock.calls.map((c) => c[0]?.cmd);
      expect(cmds.length).toBeGreaterThan(0);
      for (const cmd of cmds) expect(cmd).toBe(PINNED_GIT);
    });

    it("skips the hook, rather than falling back to a bare git, when none was pinned", async () => {
      whichAnswers("");
      pinTrustedGit();
      const result = await executeLifecycleHook({
        event: "setup",
        script: "true",
        shell: "restricted",
        normalizeWorkingTreeAfter: true,
      });
      expect(result.failure?.kind).toBe("spawn");
      expect(result.warning).toMatch(/did not run: git was not resolved at startup/);
      expect(sandboxMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("runs the post-hook git on a scrubbed env", async () => {
      vi.stubEnv("SOME_PROVIDER_API_KEY", "sk-secret");
      await executeLifecycleHook({
        event: "setup",
        script: "true",
        shell: "enabled",
        normalizeWorkingTreeAfter: true,
      });
      const gitEnvs = spawnMock.mock.calls.map((c) => c[0]).filter((o) => isGit(o?.cmd));
      expect(gitEnvs.length).toBeGreaterThan(0);
      for (const opts of gitEnvs) expect(opts.env?.SOME_PROVIDER_API_KEY).toBeUndefined();
    });

    it("discards tracked drift the hook introduced on a previously clean tree", async () => {
      // call order: git diff (pre) → sandboxed hook → git diff (post) → git restore
      let diffCalls = 0;
      spawnMock.mockImplementation(async (opts) => {
        if (isGit(opts.cmd) && opts.args?.[0] === "diff") {
          diffCalls += 1;
          return ok(diffCalls === 1 ? "" : "pnpm-lock.yaml\npackage.json\n");
        }
        return ok();
      });
      const result = await executeLifecycleHook({
        event: "setup",
        script: "pnpm install",
        shell: "restricted",
        normalizeWorkingTreeAfter: true,
      });
      expect(result).toEqual({});
      expect(gitCalls()).toEqual([
        ["diff", "--name-only", "HEAD"],
        ["diff", "--name-only", "HEAD"],
        ["restore", "--staged", "--worktree", "."],
      ]);
    });

    it("skips normalization when the tree had pre-existing tracked changes", async () => {
      spawnMock.mockImplementation(async (opts) => {
        if (isGit(opts.cmd) && opts.args?.[0] === "diff") return ok("preexisting.ts\n");
        return ok();
      });
      await executeLifecycleHook({
        event: "setup",
        script: "pnpm install",
        shell: "restricted",
        normalizeWorkingTreeAfter: true,
      });
      // only the pre-hook snapshot ran; no post-hook diff, no restore.
      expect(gitCalls()).toEqual([["diff", "--name-only", "HEAD"]]);
    });

    it("does nothing when the hook leaves the tree clean", async () => {
      await executeLifecycleHook({
        event: "setup",
        script: "true",
        shell: "restricted",
        normalizeWorkingTreeAfter: true,
      });
      expect(gitCalls()).toEqual([
        ["diff", "--name-only", "HEAD"],
        ["diff", "--name-only", "HEAD"],
      ]);
    });

    it("still normalizes when the hook itself failed", async () => {
      let diffCalls = 0;
      spawnMock.mockImplementation(async (opts) => {
        if (isGit(opts.cmd) && opts.args?.[0] === "diff") {
          diffCalls += 1;
          return ok(diffCalls === 1 ? "" : "pnpm-lock.yaml\n");
        }
        return ok();
      });
      sandboxMock.mockResolvedValue(hook("boom", 1));
      const result = await executeLifecycleHook({
        event: "setup",
        script: "pnpm install && exit 1",
        shell: "restricted",
        normalizeWorkingTreeAfter: true,
      });
      expect(result.failure).toEqual({ kind: "exit", exitCode: 1, output: "boom" });
      expect(gitCalls()).toEqual([
        ["diff", "--name-only", "HEAD"],
        ["diff", "--name-only", "HEAD"],
        ["restore", "--staged", "--worktree", "."],
      ]);
    });
  });
});
