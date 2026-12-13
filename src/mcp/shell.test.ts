import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "#app/mcp/server";
import type { ToolResult } from "#app/mcp/shared";

const cp = vi.hoisted(() => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

/** programs this test pretends are not installed in a root-owned directory. */
const untrusted = vi.hoisted(() => new Set<string>());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: cp.spawn, spawnSync: cp.spawnSync };
});

// the sandbox's programs are looked up in root-owned directories on the real file system;
// these tests are about the command line they build, so every program is "found" in
// /usr/bin, whatever this machine has installed (trustedBinary.test.ts covers the lookup).
vi.mock("#app/utils/trustedBinary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/trustedBinary")>();
  return {
    ...actual,
    trustedBinary: (name: string) => (untrusted.has(name) ? undefined : `/usr/bin/${name}`),
  };
});

/** minimal ChildProcess stand-in. emits nothing until the test says so. */
class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid: number | undefined = 12345;
  unref = vi.fn();
  kill = vi.fn(() => {
    this.emit("exit", null);
    return true;
  });
}

type ShellModule = typeof import("#app/mcp/shell") & typeof import("#app/mcp/shellTool");

/** fresh module instance so module-level caches (sandbox method, repo root)
 * don't leak between tests. The network policy is `open` here: these tests cover
 * the PID/mount sandbox's own command line, and the allow-list wrapping has its
 * own file (shell.network.test.ts). */
async function loadShell(): Promise<ShellModule> {
  vi.resetModules();
  const network = await import("#app/mcp/shellNetwork");
  network.configureShellNetwork({ mode: "open", hosts: [] });
  return { ...(await import("#app/mcp/shell")), ...(await import("#app/mcp/shellTool")) };
}

function runTool(t: { execute: unknown }, params: Record<string, unknown>): Promise<ToolResult> {
  const exec = t.execute as (args: unknown, context?: unknown) => Promise<ToolResult>;
  return exec(params);
}

function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

function makeCtx(over: Partial<Record<string, unknown>> = {}): {
  ctx: ToolContext;
  toolState: {
    backgroundProcesses: Map<string, { pid: number; outputPath: string; pidPath: string }>;
  };
} {
  const toolState = {
    backgroundProcesses: new Map<string, { pid: number; outputPath: string; pidPath: string }>(),
  };
  const ctx = {
    payload: { shell: over.shell ?? "restricted" },
    toolState,
  } as unknown as ToolContext;
  return { ctx, toolState };
}

let tempDir: string;

beforeEach(() => {
  vi.resetAllMocks();
  untrusted.clear();
  tempDir = mkdtempSync(join(tmpdir(), "arkwarden-shell-test-"));
  vi.stubEnv("ARKWARDEN_TEMP_DIR", tempDir);
  // default: no CI, no GHA workspace — sandbox detection returns "none" and
  // the repo-root probe is exercised explicitly where needed.
  vi.stubEnv("CI", "false");
  vi.stubEnv("GITHUB_WORKSPACE", "/work/repo");
  // a runner home that does not exist, so no script here carries the read-only home seal
  // (the tests that cover it name a real one)
  vi.stubEnv("HOME", join(tempDir, "no-runner-home"));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getSandboxMethod", () => {
  it("is 'none' outside CI and caches the result", async () => {
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("none");
    expect(shell.getSandboxMethod()).toBe("none");
    expect(cp.spawnSync).not.toHaveBeenCalled();
  });

  it("uses unprivileged unshare when the probe succeeds in CI", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("unshare");
    // by absolute path, and with no PATH to be led astray by
    expect(cp.spawnSync).toHaveBeenCalledWith(
      "/usr/bin/unshare",
      ["--pid", "--fork", "--mount-proc", "true"],
      { timeout: 5000, stdio: "ignore", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" } },
    );
    // cached — no second probe
    shell.getSandboxMethod();
    expect(cp.spawnSync).toHaveBeenCalledTimes(1);
  });

  it("keeps the sandbox on a GitHub runner whose CI variable was turned off", async () => {
    vi.stubEnv("CI", "false");
    vi.stubEnv("GITHUB_ACTIONS", "true");
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("unshare");
    cp.spawnSync.mockReturnValue({ status: 1 });
    const refused = await loadShell();
    expect(refused.getSandboxMethod()).toBe("none");
    // no sandbox on a runner is a refusal, never a quiet fall back to plain bash
    expect(refused.sandboxMode()).toBe("unavailable");
  });

  it("keeps the sandbox on a runner whose CI variable is missing", async () => {
    vi.stubEnv("CI", "");
    vi.stubEnv("GITHUB_ACTIONS", "true");
    cp.spawnSync.mockReturnValue({ status: 1 });
    const shell = await loadShell();
    expect(shell.sandboxMode()).toBe("unavailable");
  });

  it("falls back to sudo unshare when unprivileged unshare fails, probing the setpriv drop", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("sudo-unshare");
    expect(cp.spawnSync).toHaveBeenLastCalledWith(
      "/usr/bin/sudo",
      expect.arrayContaining([
        "/usr/bin/unshare",
        "--pid",
        "--fork",
        "--mount-proc",
        "/usr/bin/setpriv",
        "true",
      ]),
      { timeout: 5000, stdio: "ignore", env: {} },
    );
  });

  it("has no sandbox as root even where every probe would pass: root has no privilege drop to keep the seals", async () => {
    vi.stubEnv("CI", "true");
    vi.doMock("node:os", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:os")>();
      return { ...actual, userInfo: () => ({ ...actual.userInfo(), uid: 0, gid: 0 }) };
    });
    // `sudo unshare ... setpriv --reuid=0` would pass its probe and drop nothing
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("none");
    expect(shell.sandboxMode()).toBe("unavailable");
    expect(cp.spawnSync).not.toHaveBeenCalled();
    vi.doUnmock("node:os");
  });

  it("will not build a privilege drop to root", async () => {
    const shell = await loadShell();
    expect(() => shell.dropPrivilegesArgs(0, 0)).toThrow(/as root/);
    expect(shell.dropPrivilegesArgs(1000, 1000)).toContain("--reuid=1000");
  });

  it("has no sandbox as root where sudo is missing, so CI refuses rather than runs unsealed", async () => {
    vi.stubEnv("CI", "true");
    vi.doMock("node:os", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:os")>();
      return { ...actual, userInfo: () => ({ ...actual.userInfo(), uid: 0, gid: 0 }) };
    });
    cp.spawnSync.mockImplementation((cmd: string) => ({ status: cmd.endsWith("/sudo") ? 1 : 0 }));
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("none");
    expect(shell.sandboxMode()).toBe("unavailable");
    vi.doUnmock("node:os");
  });

  it("is 'none' when both probes fail (including thrown probes)", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockImplementation(() => {
      throw new Error("spawnSync ENOENT");
    });
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("none");
  });
});

describe("shell tool description", () => {
  it("tells the agent github.com and pypi.org are not reachable unless the workflow opted in", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const text = String((shell.ShellTool(ctx) as { description?: string }).description);
    expect(text).toMatch(/github\.com is not reachable/);
    expect(text).toMatch(/pypi\.org/);
    expect(text).toMatch(/opted in/);
    expect(text).toMatch(/codeload\.github\.com/);
  });
});

describe("shell tool git-command rejection", () => {
  it("rejects git invocations in all the shapes it detects", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const tool = shell.ShellTool(ctx);
    for (const command of [
      "git status",
      "git",
      "sudo git push origin main",
      "ls; git checkout main",
      "true && git commit -m x",
      "false || sudo git rebase",
      // hardened shapes: newline-separated, subshell, and command substitution
      "echo hi\ngit push",
      "(git status)",
      "echo $(git rev-parse HEAD)",
      "echo `git log -1`",
      // further-hardened shapes: brace group, carriage return, launcher prefixes
      "{ git push; }",
      "echo hi\rgit push",
      "env git push",
      "command git commit -m x",
    ]) {
      const result = await runTool(tool, { command, description: "d" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("git commands are not allowed");
    }
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it("does not reject benign commands that merely contain the substring 'git'", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "echo digit && echo legit",
      description: "d",
    });
    proc.stdout.emit("data", Buffer.from("digit\nlegit\n"));
    proc.emit("exit", 0);
    const result = await resultP;
    expect(result.isError).toBeUndefined();
  });

  it("does not reject git as part of another word", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "cat .gitignore",
      description: "d",
    });
    proc.stdout.emit("data", Buffer.from("node_modules\n"));
    proc.emit("exit", 0);
    const result = await resultP;
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("node_modules");
  });
});

describe("shell tool foreground execution (no sandbox)", () => {
  it("gives the command none of the federation variables, in either mode, even allow-listed", async () => {
    const names = [
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_ORGANIZATION_ID",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_SERVICE_ACCOUNT_ID",
      "ANTHROPIC_WORKSPACE_ID",
    ];
    for (const name of names) vi.stubEnv(name, "canary-federation-value");
    vi.stubEnv("TF_IN_AUTOMATION", "1");
    const { setEnvAllowlist } = await import("@arkwarden/core/secrets");
    setEnvAllowlist([...names, "TF_IN_AUTOMATION"].join("\n"));
    try {
      for (const mode of ["restricted", "enabled"]) {
        cp.spawn.mockReset();
        const shell = await loadShell();
        const { ctx } = makeCtx({ shell: mode });
        const proc = new FakeProc();
        cp.spawn.mockReturnValue(proc);
        const resultP = runTool(shell.ShellTool(ctx), { command: "env", description: "d" });
        proc.emit("exit", 0);
        await resultP;
        const [, , opts] = cp.spawn.mock.calls[0] as [
          string,
          string[],
          { env: Record<string, string> },
        ];
        const { env } = opts;
        for (const name of names) expect(env, `${mode} ${name}`).not.toHaveProperty(name);
        expect(JSON.stringify(env)).not.toContain("canary-federation-value");
        expect(env.TF_IN_AUTOMATION, mode).toBe("1");
      }
    } finally {
      setEnvAllowlist("");
    }
  });

  it("runs bash -c and returns trimmed output with the exit code", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "echo hi",
      description: "d",
    });
    proc.stdout.emit("data", Buffer.from("hi\n"));
    proc.emit("exit", 0);
    const result = await resultP;
    expect(textOf(result)).toContain("hi");
    expect(textOf(result)).toContain("exit_code: 0");
    expect(cp.spawn).toHaveBeenCalledTimes(1);
    const call = cp.spawn.mock.calls[0] ?? [];
    expect(call[0]).toBe("bash");
    expect(call[1]).toEqual(["-c", "echo hi"]);
    expect(call[2]).toMatchObject({ detached: true });
  });

  it("combines stdout and stderr and surfaces non-zero exit codes", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "boom",
      description: "d",
    });
    proc.stdout.emit("data", Buffer.from("partial output\n"));
    proc.stderr.emit("data", Buffer.from("error: kaboom\n"));
    proc.emit("exit", 3);
    const result = await resultP;
    const text = textOf(result);
    expect(text).toContain("partial output");
    expect(text).toContain("error: kaboom");
    expect(text).toContain("exit_code: 3");
  });

  it("reports exit_code -1 when the process errors before exiting", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    // a spawn that failed never got a pid — that is what makes the error final.
    proc.pid = undefined;
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "nope",
      description: "d",
    });
    proc.emit("error", new Error("spawn failed"));
    const result = await resultP;
    expect(textOf(result)).toContain("exit_code: -1");
  });

  it("reports a signal-killed process as 128+signo, not as a spawn failure", async () => {
    const shell = await loadShell();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = shell.runSandboxed({ command: "x", env: {}, cwd: "/", timeout: 60_000 });
    proc.emit("exit", null, "SIGKILL");
    const result = await resultP;
    expect(result.exitCode).toBe(137);
    expect(result.output).toContain("[killed by SIGKILL]");
    expect(result.spawnError).toBeUndefined();
  });

  it("carries the spawn error message out of a process that never started", async () => {
    const shell = await loadShell();
    const proc = new FakeProc();
    proc.pid = undefined;
    cp.spawn.mockReturnValue(proc);
    const resultP = shell.runSandboxed({ command: "x", env: {}, cwd: "/", timeout: 60_000 });
    proc.emit("error", new Error("spawn bash ENOENT"));
    expect(await resultP).toMatchObject({ exitCode: -1, spawnError: "spawn bash ENOENT" });
  });

  it("does not resolve on an 'error' from a failed kill — the child is still running", async () => {
    // under sudo-unshare the group is root-owned, so a kill attempt EPERMs and
    // Node reports it as 'error' on a process that has a pid and keeps going.
    const shell = await loadShell();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    let settled = false;
    const resultP = shell
      .runSandboxed({ command: "x", env: {}, cwd: "/", timeout: 60_000 })
      .finally(() => {
        settled = true;
      });
    proc.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    proc.stdout.emit("data", Buffer.from("still here\n"));
    proc.emit("exit", 0, null);
    expect(await resultP).toMatchObject({ exitCode: 0, output: "still here\n" });
  });

  it("streams stdout and stderr chunks to the callbacks as well as the buffer", async () => {
    const shell = await loadShell();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const onStdout = vi.fn();
    const onStderr = vi.fn();
    const resultP = shell.runSandboxed({
      command: "x",
      env: {},
      cwd: "/",
      timeout: 60_000,
      onStdout,
      onStderr,
    });
    proc.stdout.emit("data", Buffer.from("out"));
    proc.stderr.emit("data", Buffer.from("err"));
    proc.emit("exit", 0, null);
    expect((await resultP).output).toBe("out\nerr");
    expect(onStdout).toHaveBeenCalledWith("out");
    expect(onStderr).toHaveBeenCalledWith("err");
  });

  it("kills the process group and reports a timeout", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    try {
      const shell = await loadShell();
      const { ctx } = makeCtx();
      const proc = new FakeProc();
      cp.spawn.mockReturnValue(proc);
      const result = await runTool(shell.ShellTool(ctx), {
        command: "sleep 999",
        description: "d",
        timeout: 1000,
      });
      const text = textOf(result);
      expect(text).toContain("timed_out: true");
      expect(text).toContain("exit_code: 124");
      expect(text).toContain("[timed out after 1000ms]");
      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGTERM");
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      killSpy.mockRestore();
    }
  });

  it("escalates SIGTERM to SIGKILL when the group survives the grace period", async () => {
    const proc = new FakeProc();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((
      _pid: number,
      signal?: string | number,
    ) => {
      if (signal === "SIGKILL") proc.emit("exit", null);
      return true;
    }) as typeof process.kill);
    try {
      const shell = await loadShell();
      const { ctx } = makeCtx();
      cp.spawn.mockReturnValue(proc);
      const result = await runTool(shell.ShellTool(ctx), {
        command: "sleep 999",
        description: "d",
        timeout: 20,
      });
      expect(textOf(result)).toContain("timed_out: true");
      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGTERM");
      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
    } finally {
      killSpy.mockRestore();
    }
  });

  it("filters secrets from the child env in restricted mode", async () => {
    vi.stubEnv("SOME_PROVIDER_TOKEN", "sekrit");
    const shell = await loadShell();
    const { ctx } = makeCtx({ shell: "restricted" });
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "env",
      description: "d",
    });
    proc.emit("exit", 0);
    await resultP;
    const opts = (cp.spawn.mock.calls[0] ?? [])[2] as {
      env: Record<string, string>;
    };
    expect(opts.env.SOME_PROVIDER_TOKEN).toBeUndefined();
  });

  // enabled mode widens the *command* surface, not credential access: vars the
  // restricted allowlist can't enumerate pass through, but secrets never do — so
  // no shell mode lets the agent read a credential out of `env`.
  it("widens the env in enabled mode but still denies secrets", async () => {
    vi.stubEnv("SOME_PROVIDER_TOKEN", "sekrit");
    vi.stubEnv("INPUT_MODULE_FETCH_TOKEN", "ghp_sekrit");
    vi.stubEnv("SOME_TOOLCHAIN_VAR", "visible");
    const shell = await loadShell();
    const { ctx } = makeCtx({ shell: "enabled" });
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "env",
      description: "d",
    });
    proc.emit("exit", 0);
    await resultP;
    const opts = (cp.spawn.mock.calls[0] ?? [])[2] as {
      env: Record<string, string>;
    };
    // non-secret var the restricted allowlist would have dropped still gets through
    expect(opts.env.SOME_TOOLCHAIN_VAR).toBe("visible");
    // credentials stay out of the agent's reach
    expect(opts.env.SOME_PROVIDER_TOKEN).toBeUndefined();
    expect(opts.env.INPUT_MODULE_FETCH_TOKEN).toBeUndefined();
  });

  it("spills output beyond MAX_OUTPUT_CHARS to a tempfile, returning the tail", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const body = `HEAD-MARKER${"x".repeat(6000)}TAIL-MARKER`;
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "biglog",
      description: "d",
    });
    proc.stdout.emit("data", Buffer.from(body));
    proc.emit("exit", 0);
    const result = await resultP;
    const text = textOf(result);
    expect(text).toContain("chars truncated; output saved to");
    expect(text).toContain("TAIL-MARKER");
    expect(text).not.toContain("HEAD-MARKER");
    const match = text.match(/saved to (\S*shell-[0-9a-f]{8}\.log)/);
    expect(match).not.toBeNull();
    expect(readFileSync(match?.[1] ?? "", "utf-8")).toBe(body);
  });
});

describe("resolveShellWorkingDirectory", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-wd-")));
    mkdirSync(join(workspace, "packages", "api"), { recursive: true });
    vi.stubEnv("GITHUB_WORKSPACE", workspace);
  });

  it("starts in the engine's own directory when the agent named none", async () => {
    const shell = await loadShell();
    expect(shell.resolveShellWorkingDirectory(undefined)).toBe(process.cwd());
  });

  it("accepts the checkout, a directory in it and the run's temp dir, as real paths", async () => {
    const shell = await loadShell();
    expect(shell.resolveShellWorkingDirectory(workspace)).toBe(workspace);
    expect(shell.resolveShellWorkingDirectory(join(workspace, "packages", "api"))).toBe(
      join(workspace, "packages", "api"),
    );
    expect(shell.resolveShellWorkingDirectory(tempDir)).toBe(realpathSync(tempDir));
  });

  it("refuses a directory outside both, the system's and the checkout's parent included", async () => {
    const shell = await loadShell();
    for (const outside of ["/etc", "/", "/usr", dirname(workspace), `${workspace}/..`]) {
      expect(() => shell.resolveShellWorkingDirectory(outside), outside).toThrow(
        /outside the repository/,
      );
    }
  });

  it("refuses a path that does not exist", async () => {
    const shell = await loadShell();
    expect(() => shell.resolveShellWorkingDirectory(join(workspace, "missing"))).toThrow(
      /does not exist/,
    );
  });

  it("refuses a link in the checkout that points out of it, and a sibling that shares its prefix", async () => {
    const shell = await loadShell();
    symlinkSync("/etc", join(workspace, "etc-link"));
    expect(() => shell.resolveShellWorkingDirectory(join(workspace, "etc-link"))).toThrow(
      /outside the repository/,
    );
    const sibling = `${workspace}-evil`;
    mkdirSync(sibling);
    expect(() => shell.resolveShellWorkingDirectory(sibling)).toThrow(/outside the repository/);
  });

  it("refuses the shell tool's call without starting anything", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const result = await runTool(shell.ShellTool(ctx), {
      command: "ls",
      description: "d",
      working_directory: "/etc",
    });
    expect(cp.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(/outside the repository/);
  });
});

describe("resolveShellTimeout", () => {
  it("defaults when missing or not a finite number", async () => {
    const { resolveShellTimeout } = await import("#app/mcp/shell");
    expect(resolveShellTimeout(undefined)).toBe(30_000);
    expect(resolveShellTimeout(Number.NaN)).toBe(30_000);
    expect(resolveShellTimeout(Number.POSITIVE_INFINITY)).toBe(30_000);
  });

  it("raises zero, negative and sub-second values to one second", async () => {
    const { resolveShellTimeout } = await import("#app/mcp/shell");
    expect(resolveShellTimeout(0)).toBe(1_000);
    expect(resolveShellTimeout(-5)).toBe(1_000);
    expect(resolveShellTimeout(180)).toBe(1_000);
  });

  it("keeps in-range values and caps at two minutes", async () => {
    const { resolveShellTimeout } = await import("#app/mcp/shell");
    expect(resolveShellTimeout(45_000)).toBe(45_000);
    expect(resolveShellTimeout(600_000)).toBe(120_000);
  });
});

describe("createCappedBuffer", () => {
  it("keeps everything and drops nothing while under the limit", async () => {
    const { createCappedBuffer } = await loadShell();
    const buf = createCappedBuffer(100);
    buf.push("hello ");
    buf.push("world");
    expect(buf.value()).toBe("hello world");
    expect(buf.droppedChars()).toBe(0);
  });

  it("bounds memory by keeping the TAIL once the limit is exceeded", async () => {
    const { createCappedBuffer } = await loadShell();
    const buf = createCappedBuffer(10);
    // push 50 chars in small chunks; only the last 10 survive
    for (let i = 0; i < 10; i++) buf.push("ABCDE");
    const value = buf.value();
    expect(value.length).toBe(10);
    expect(value).toBe("ABCDEABCDE");
    expect(buf.droppedChars()).toBe(40);
  });

  it("trims a single oversized chunk to the tail", async () => {
    const { createCappedBuffer } = await loadShell();
    const buf = createCappedBuffer(4);
    buf.push("0123456789");
    expect(buf.value()).toBe("6789");
    expect(buf.droppedChars()).toBe(6);
  });
});

describe("shell tool sandbox command construction", () => {
  it("wraps the command with proc/socket/fs mounts under unshare", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_WORKSPACE", "/work/it's repo");
    cp.spawnSync.mockReturnValue({ status: 0 }); // unprivileged unshare available
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "ls",
      description: "d",
    });
    proc.emit("exit", 0);
    await resultP;

    const call = cp.spawn.mock.calls[0] ?? [];
    expect(call[0]).toBe("/usr/bin/unshare");
    const args = call[1] as string[];
    expect(args.slice(0, 5)).toEqual(["--pid", "--fork", "--mount-proc", "/usr/bin/bash", "-c"]);
    const script = args[5] ?? "";
    // the part that runs as root has a PATH of root-owned directories, and every mount
    // program is run by absolute path
    expect(script.startsWith("export PATH='/usr/sbin:/usr/bin:/sbin:/bin';")).toBe(true);
    expect(script).toContain("'/usr/bin/umount' -R /proc");
    expect(script).toContain("'/usr/bin/mount' --bind /dev/null /var/run/docker.sock");
    expect(script).toContain("mkdir -p /var/lib/arkwarden");
    expect(script).toContain("'/usr/bin/mount' -t tmpfs tmpfs /var/lib/arkwarden");
    expect(script).toContain('"$RUNNER_TEMP/_runner_file_commands"');
    // repo root comes from GITHUB_WORKSPACE, shell-escaped for the embedded quote
    expect(script).toContain("'/work/it'\\''s repo/.git'");
    // the command's own PATH comes back only after the root-phase setup, right before it
    expect(script.endsWith(`export PATH="\${SANDBOX_PATH:-$PATH}"; ls`)).toBe(true);
    const spawnOptions = call[2] as { env: Record<string, string> };
    expect(spawnOptions.env.PATH).toBe("/usr/sbin:/usr/bin:/sbin:/bin");
    expect(spawnOptions.env.SANDBOX_PATH).toBeDefined();
  });

  it("mounts the corepack shim dir read-only by its literal path, not a sandbox-side env var", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("ARKWARDEN_TEMP_DIR", "/tmp/iw-run");
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;

    const args = (cp.spawn.mock.calls[0]?.[1] ?? []) as string[];
    const script = args[5] ?? "";
    const binDir = join("/tmp/iw-run", "pm-bin");
    expect(script).toContain(`'/usr/bin/mount' -o remount,bind,ro '${binDir}'`);
    // restricted mode drops ARKWARDEN_TEMP_DIR, so reading it inside would no-op
    expect(script).not.toContain("$ARKWARDEN_TEMP_DIR");
  });

  it("seals the harness's hook scripts read-only, with every ancestor bound so none can be renamed away", async () => {
    vi.stubEnv("CI", "true");
    const gate = join(tempDir, "arkwarden-pretool-gate.mjs");
    const stop = join(tempDir, "arkwarden-stop-hook.sh");
    const learnings = join(tempDir, "arkwarden-learnings.md");
    for (const file of [gate, stop, learnings]) writeFileSync(file, "x");
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;

    const script = ((cp.spawn.mock.calls[0]?.[1] ?? []) as string[])[5] ?? "";
    for (const sealed of [gate, stop]) {
      expect(script).toContain(`'/usr/bin/mount' --bind '${sealed}' '${sealed}'`);
      expect(script).toContain(`'/usr/bin/mount' -o remount,bind,ro '${sealed}'`);
    }
    // the file the agent is meant to edit stays writable
    expect(script).not.toContain(`'${learnings}'`);
    // the directory holding them, and each directory above it, is a mount point of its own
    expect(script).toContain(`'/usr/bin/mount' --rbind '${tempDir}' '${tempDir}'`);
    expect(script.indexOf(`--rbind '${tempDir}'`)).toBeLessThan(script.indexOf(`--bind '${gate}'`));
    // and so is the checkout's, which holds `.git`
    expect(script).toContain("'/usr/bin/mount' --rbind '/work/repo' '/work/repo'");
  });

  /** run `ls` in the sandbox and return the generated unshare script. */
  async function sandboxScript(): Promise<string> {
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;
    return ((cp.spawn.mock.calls[0]?.[1] ?? []) as string[])[5] ?? "";
  }

  it("hides a credential file a step left in the workspace, and the one the environment points at", async () => {
    vi.stubEnv("CI", "true");
    const creds = join(tempDir, "gha-creds-abc.json");
    const pointed = join(tempDir, "aws-credentials");
    for (const file of [creds, pointed]) writeFileSync(file, "x");
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", pointed);
    const script = await sandboxScript();

    for (const file of [creds, pointed]) {
      expect(script).toContain(`'/usr/bin/mount' --bind /dev/null '${file}'`);
    }
    // on top of the home's mounts, and before the command is reached
    expect(script.indexOf(`--bind /dev/null '${creds}'`)).toBeLessThan(script.indexOf(" ls"));
  });

  it("hides the federation token file this Action names, as it hides the generic pointers", async () => {
    vi.stubEnv("CI", "true");
    const token = join(tempDir, "identity-token");
    writeFileSync(token, "x");
    vi.stubEnv("ANTHROPIC_IDENTITY_TOKEN_FILE", token);
    const script = await sandboxScript();

    expect(script).toContain(`'/usr/bin/mount' --bind /dev/null '${token}'`);
    expect(script.indexOf(`--bind /dev/null '${token}'`)).toBeLessThan(script.indexOf(" ls"));
  });

  it("seals each agent config tree whole, empty ones included, so nothing can be created in them", async () => {
    vi.stubEnv("CI", "true");
    const learnings = join(tempDir, "arkwarden-learnings.md");
    writeFileSync(learnings, "x");
    const script = await sandboxScript();

    const trees = [
      join(tempDir, ".config", "opencode"),
      join(tempDir, ".config", "claude"),
      join(tempDir, ".config", "git"),
      join(tempDir, ".claude"),
      join(tempDir, ".opencode"),
      join(tempDir, ".agents"),
      join(tempDir, ".local", "share", "opencode"),
      join(tempDir, ".cache", "opencode"),
      join(tempDir, ".claude.json"),
      join(tempDir, ".gitconfig"),
    ];
    for (const tree of trees) {
      // it existed when the script was built, though the harness had written nothing
      expect(existsSync(tree)).toBe(true);
      // bound onto itself and remounted read-only, which refuses a create in it
      expect(script).toContain(`'/usr/bin/mount' --bind '${tree}' '${tree}'`);
      expect(script).toContain(`'/usr/bin/mount' -o remount,bind,ro '${tree}'`);
    }
    // and nothing is remounted read-write afterwards
    expect(script).not.toContain("remount,bind,rw");
    // the opencode plugin directory is inside .config/opencode: covered by that bind, so a
    // new plugin file is as read-only as the gate
    const plugins = join(tempDir, ".config", "opencode", "plugin");
    expect(script).not.toContain(`'${plugins}'`);
    // every ancestor is bound before the first tree is made read-only
    expect(script.lastIndexOf("--rbind")).toBeLessThan(script.indexOf("-o remount,bind,ro"));
    // the allow-list (learnings, summary, evidence) sits in the temp dir itself, which stays writable
    expect(script).not.toContain(`'${learnings}'`);
    expect(script).not.toContain(`remount,bind,ro '${tempDir}'`);
    expect(script).toContain(`--rbind '${tempDir}' '${tempDir}'`);
  });

  it("fails the launch, loudly, when a seal did not take", async () => {
    vi.stubEnv("CI", "true");
    const gate = join(tempDir, "arkwarden-pretool-gate.mjs");
    writeFileSync(gate, "x");
    const script = await sandboxScript();

    // each sealed path that exists is checked, as root, right after the seals: still writable
    // ends the launch with a message on stderr and status 125, before the command is reached
    expect(script).toContain(`[ ! -w '${gate}' ]`);
    expect(script).toContain(`the sandbox could not make ${gate} read-only`);
    expect(script).toContain("exit 125");
    expect(script.lastIndexOf("exit 125")).toBeLessThan(script.indexOf(" ls"));
  });

  it("goes back into the working directory through the new mounts, before the privilege drop", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;

    const args = (cp.spawn.mock.calls[0]?.[1] ?? []) as string[];
    const script = args[args.length - 1] ?? "";
    const cwd = process.cwd();
    const reenter = script.indexOf(`cd -- '${cwd}'`);
    expect(reenter).toBeGreaterThan(-1);
    // after the last mount, before the drop (the chdir survives the exec)
    expect(reenter).toBeGreaterThan(script.lastIndexOf("--bind"));
    expect(reenter).toBeLessThan(script.indexOf("exec '/usr/bin/setpriv'"));
    // and it spawns in the same directory
    const spawnOptions = (cp.spawn.mock.calls[0] ?? [])[2] as { cwd: string };
    expect(spawnOptions.cwd).toBe(cwd);
  });

  it("re-enters the directory the agent chose, as its real path", async () => {
    vi.stubEnv("CI", "true");
    const workspace = mkdtempSync(join(tmpdir(), "arkwarden-workspace-"));
    mkdirSync(join(workspace, "sub"));
    vi.stubEnv("GITHUB_WORKSPACE", workspace);
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "ls",
      description: "d",
      working_directory: join(workspace, "sub"),
    });
    proc.emit("exit", 0);
    await resultP;

    const script = ((cp.spawn.mock.calls[0]?.[1] ?? []) as string[])[5] ?? "";
    expect(script).toContain(`cd -- '${join(realpathSync(workspace), "sub")}'`);
  });

  it("gives the shell a home of its own, and the runner's real one read-only", async () => {
    vi.stubEnv("CI", "true");
    const home = mkdtempSync(join(tmpdir(), "arkwarden-runner-home-"));
    const workspace = join(home, "work", "repo");
    mkdirSync(workspace, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("GITHUB_WORKSPACE", workspace);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    const script = await sandboxScript();

    // the home is bound recursively, then only the top mount is made read-only, then the
    // checkout and the temp dir (the agent's workspaces under it) are made writable again
    const homeRo = script.indexOf(`'/usr/bin/mount' -o remount,bind,ro '${home}'`);
    const checkoutRw = script.indexOf(`'/usr/bin/mount' -o remount,bind,rw '${workspace}'`);
    expect(script).toContain(`'/usr/bin/mount' --rbind '${home}' '${home}'`);
    expect(homeRo).toBeGreaterThan(-1);
    expect(checkoutRw).toBeGreaterThan(homeRo);
    expect(script).toContain(`the sandbox could not make ${home} read-only`);

    const spawnOptions = (cp.spawn.mock.calls[0] ?? [])[2] as { env: Record<string, string> };
    const env = spawnOptions.env;
    const shellHome = join(tempDir, "shell-home");
    expect(env.HOME).toBe(shellHome);
    expect(env.XDG_CONFIG_HOME).toBe(join(shellHome, ".config"));
    expect(env.XDG_DATA_HOME).toBe(join(shellHome, ".local", "share"));
    expect(env.XDG_CACHE_HOME).toBe(join(shellHome, ".cache"));
    expect(env.XDG_STATE_HOME).toBe(join(shellHome, ".local", "state"));
    expect(env.XDG_RUNTIME_DIR).toBe(join(shellHome, ".run"));
    expect(existsSync(join(shellHome, ".config"))).toBe(true);
    expect(Object.values(env)).not.toContain(home);
  });

  it("covers the sockets of the host's daemons, so the shell cannot reach the resolver or the buses", async () => {
    vi.stubEnv("CI", "true");
    const script = await sandboxScript();

    // a unix socket crosses the shell's network namespace: systemd-resolved's varlink socket
    // is a DNS channel the proxy never sees, and the buses reach resolved and systemd
    for (const dir of ["/run/systemd", "/run/dbus", "/run/nscd", "/var/run/nscd", "/run/user"]) {
      expect(script).toContain(`${dir}/**`);
    }
    expect(script).toContain(`[ -S "$s" ] && '/usr/bin/mount' --bind /dev/null "$s" 2>/dev/null`);
    // before the shell's own work begins
    expect(script.indexOf("globstar")).toBeLessThan(script.indexOf(" ls"));
  });

  it("seals the action's own root with its node_modules, and binds its ancestors", async () => {
    vi.stubEnv("CI", "true");
    const actionRoot = join(
      mkdtempSync(join(tmpdir(), "arkwarden-refactor-root-")),
      "_actions",
      "arkwarden-io",
      "arkwarden-refactor",
      "abc123",
    );
    mkdirSync(join(actionRoot, "node_modules"), { recursive: true });
    vi.stubEnv("GITHUB_ACTION_PATH", actionRoot);
    const script = await sandboxScript();

    expect(script).toContain(`'/usr/bin/mount' --bind '${actionRoot}' '${actionRoot}'`);
    expect(script).toContain(`'/usr/bin/mount' -o remount,bind,ro '${actionRoot}'`);
    for (const ancestor of [dirname(actionRoot), dirname(dirname(actionRoot))]) {
      expect(script).toContain(`'/usr/bin/mount' --rbind '${ancestor}' '${ancestor}'`);
      expect(script.indexOf(`--rbind '${ancestor}'`)).toBeLessThan(
        script.indexOf(`--bind '${actionRoot}'`),
      );
    }
  });

  it("leaves an action that runs from the checkout or temp dir writable", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_ACTION_PATH", tempDir);
    const script = await sandboxScript();
    expect(script).not.toContain(`remount,bind,ro '${tempDir}'`);
  });

  it("seals every PATH entry under the temp dir, not just the corepack shim dir", async () => {
    vi.stubEnv("CI", "true");
    const shim = join(tempDir, "pm-bin");
    const tools = join(tempDir, "tools", "bin");
    for (const dir of [shim, tools]) mkdirSync(dir, { recursive: true });
    vi.stubEnv("PATH", `${tools}:${shim}:${process.env.PATH ?? ""}`);
    const script = await sandboxScript();

    for (const dir of [shim, tools]) {
      expect(script).toContain(`'/usr/bin/mount' --bind '${dir}' '${dir}'`);
      expect(script).toContain(`'/usr/bin/mount' -o remount,bind,ro '${dir}'`);
    }
    const toolsRoot = join(tempDir, "tools");
    expect(script).toContain(`--rbind '${toolsRoot}' '${toolsRoot}'`);
  });

  it("creates and seals a temp-dir PATH entry that does not exist yet", async () => {
    vi.stubEnv("CI", "true");
    const later = join(tempDir, "setup", "bin");
    vi.stubEnv("PATH", `${later}:${process.env.PATH ?? ""}`);
    const script = await sandboxScript();

    expect(existsSync(later)).toBe(true);
    expect(script).toContain(`'/usr/bin/mount' -o remount,bind,ro '${later}'`);
  });

  it("refuses to start the shell when an agent config tree cannot be sealed", async () => {
    vi.stubEnv("CI", "true");
    const elsewhere = mkdtempSync(join(tmpdir(), "arkwarden-elsewhere-"));
    symlinkSync(elsewhere, join(tempDir, ".claude"));
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const result = await runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });

    expect(cp.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(/cannot be sealed/);
  });

  it("removes every proc layer with a recursive umount before mounting a fresh one", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;

    const script = ((cp.spawn.mock.calls[0]?.[1] ?? []) as string[])[5] ?? "";
    const drain = script.indexOf("'/usr/bin/umount' -R /proc");
    const fresh = script.indexOf("'/usr/bin/mount' -t proc proc /proc");
    expect(drain).toBeGreaterThan(-1);
    // drained in a loop that ends when umount has nothing left to remove, before the fresh mount
    expect(script.slice(script.lastIndexOf("for _ in", drain), drain)).toContain("do ");
    expect(script.slice(drain, fresh)).toContain("|| break; done;");
    expect(drain).toBeLessThan(fresh);
  });

  it("drops privileges back to the user under sudo-unshare with a scrubbed env", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "make build",
      description: "d",
    });
    proc.emit("exit", 0);
    await resultP;

    const call = cp.spawn.mock.calls[0] ?? [];
    // every program by absolute path; sudo's own environment is empty
    expect(call[0]).toBe("/usr/bin/sudo");
    const args = call[1] as string[];
    expect(args[0]).toBe("/usr/bin/env");
    // the root phase runs with a PATH of root-owned directories only
    expect(args[1]).toBe("PATH=/usr/sbin:/usr/bin:/sbin:/bin");
    // env is forwarded as KEY=value args, the command's own PATH only as SANDBOX_PATH
    expect(args.some((a) => a.startsWith("SANDBOX_PATH="))).toBe(true);
    expect(args.filter((a) => a.startsWith("PATH="))).toHaveLength(1);
    const unshareIdx = args.indexOf("/usr/bin/unshare");
    expect(unshareIdx).toBeGreaterThan(0);
    const script = args[args.length - 1] ?? "";
    // the drop is setpriv with no_new_privs, so the runner user cannot `sudo` back to root
    // and undo the mounts above; `su -p` kept passwordless sudo working
    const { uid, gid } = userInfo();
    expect(script).toContain(
      `exec '/usr/bin/setpriv' --reuid=${uid} --regid=${gid} --clear-groups --no-new-privs -- '/usr/bin/bash' -c`,
    );
    expect(script).not.toContain("su -p");
    // the command's PATH is restored inside the dropped shell, after the root-phase setup
    expect(script.startsWith("export PATH='/usr/sbin:/usr/bin:/sbin:/bin';")).toBe(true);
    expect(script.indexOf("exec '/usr/bin/setpriv'")).toBeLessThan(script.indexOf("SANDBOX_PATH"));
    expect(script).toContain("make build");
    // spawn options env is emptied — secrets ride only the explicit env args
    const opts = call[2] as { env: Record<string, string> };
    expect(opts.env).toEqual({});
  });

  it("probes the sudo-unshare sandbox with the same no_new_privs drop it will use", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;

    const [cmd, probeArgs] = cp.spawnSync.mock.calls[1] ?? [];
    expect(cmd).toBe("/usr/bin/sudo");
    expect(probeArgs).toEqual([
      "/usr/bin/unshare",
      "--pid",
      "--fork",
      "--mount-proc",
      "/usr/bin/setpriv",
      ...shell.dropPrivilegesArgs(userInfo().uid, userInfo().gid),
      "true",
    ]);
    expect(probeArgs).toContain("--no-new-privs");
  });

  it("treats a host whose setpriv probe fails as having no sandbox, and refuses in CI", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValue({ status: 1 });
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("none");
  });

  it("wraps the command in an in-namespace coreutils timeout under sudo-unshare", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "make build",
      description: "d",
      timeout: 5000,
    });
    proc.emit("exit", 0);
    await resultP;

    const args = (cp.spawn.mock.calls[0] ?? [])[1] as string[];
    const script = args[args.length - 1] ?? "";
    // timeout runs as the user, inside setpriv, so it can kill the root-owned group
    expect(script).toContain("timeout --kill-after=5 --signal=TERM 5s bash -c");
    expect(script).toContain("make build");
    // ...and it sits after the PATH restore, inside the bash -c payload
    expect(script.indexOf("timeout --kill-after")).toBeGreaterThan(script.indexOf("export PATH="));
  });

  it("does not wrap background procs (no timeout) in a coreutils timeout", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    proc.pid = 4242;
    cp.spawn.mockReturnValue(proc);
    await runTool(shell.ShellTool(ctx), {
      command: "npm run dev",
      description: "d",
      background: true,
    });
    const args = (cp.spawn.mock.calls[0] ?? [])[1] as string[];
    const script = args[args.length - 1] ?? "";
    expect(script).not.toContain("timeout --kill-after");
    expect(script).toContain("npm run dev");
  });

  it("refuses to run unsandboxed in CI", async () => {
    vi.stubEnv("CI", "true");
    cp.spawnSync.mockReturnValue({ status: 1 }); // both probes fail
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const result = await runTool(shell.ShellTool(ctx), {
      command: "ls",
      description: "d",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("pid namespace isolation is required in CI");
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it("falls back to `git rev-parse --show-toplevel` when GITHUB_WORKSPACE is unset", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_WORKSPACE", "");
    cp.spawnSync.mockImplementation((cmd: string) => {
      if (cmd === "/usr/bin/git") return { status: 0, stdout: "/resolved/root\n" };
      return { status: 0 };
    });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "ls",
      description: "d",
    });
    proc.emit("exit", 0);
    await resultP;
    const args = (cp.spawn.mock.calls[0] ?? [])[1] as string[];
    expect(args[5] ?? "").toContain("'/resolved/root/.git'");
    expect(cp.spawnSync).toHaveBeenCalledWith(
      "/usr/bin/git",
      ["rev-parse", "--show-toplevel"],
      expect.objectContaining({ encoding: "utf-8" }),
    );
  });

  it("seals the git directory of the checkout the engine runs in, not only the workspace root's", async () => {
    // actions/checkout `path: repo` plus the `cwd` input: GITHUB_WORKSPACE has no .git
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_WORKSPACE", "/work");
    cp.spawnSync.mockImplementation((cmd: string, args: string[]) => {
      if (cmd.endsWith("/git") && args[0] === "rev-parse") {
        return { status: 0, stdout: "/work/repo/.git\n/work/repo/.git\n/work/repo\n" };
      }
      return { status: 0 };
    });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;
    const script = ((cp.spawn.mock.calls[0] ?? [])[1] as string[])[5] ?? "";
    expect(script).toContain("--bind '/work/repo/.git' '/work/repo/.git'");
    expect(script).toContain("-o remount,bind,ro '/work/repo/.git'");
  });

  it("falls back to process.cwd() when the git probe yields nothing", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_WORKSPACE", "");
    cp.spawnSync.mockImplementation((cmd: string) => {
      if (cmd.endsWith("/git")) return { status: 128, stdout: undefined };
      return { status: 0 };
    });
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), {
      command: "ls",
      description: "d",
    });
    proc.emit("exit", 0);
    await resultP;
    const args = (cp.spawn.mock.calls[0] ?? [])[1] as string[];
    expect(args[5] ?? "").toContain(".git");
  });
});

describe("the git directories sealed without a trusted git", () => {
  /** run one command in CI under `unshare` from `cwd`; the script it was launched with, or the result. */
  async function launchFrom(cwd: string) {
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_WORKSPACE", "/nonexistent-workspace");
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    cp.spawnSync.mockImplementation(() => ({ status: 0 }));
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    const result = await resultP;
    const script = ((cp.spawn.mock.calls[0] ?? [])[1] as string[] | undefined)?.[5] ?? "";
    return { result, script };
  }

  const ranGit = () =>
    cp.spawnSync.mock.calls.some(
      ([cmd, args]) => String(cmd).endsWith("/git") && (args as string[])[0] === "rev-parse",
    );

  it("still seals the checkout's .git when there is no root-owned git", async () => {
    untrusted.add("git");
    const repo = join(tempDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const { script } = await launchFrom(repo);
    expect(ranGit()).toBe(false);
    expect(script).toContain(`--bind '${repo}/.git' '${repo}/.git'`);
    expect(script).toContain(`-o remount,bind,ro '${repo}/.git'`);
  });

  it("finds a repository in a parent directory of where the engine runs", async () => {
    untrusted.add("git");
    const repo = join(tempDir, "repo");
    const deep = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(deep, { recursive: true });
    const { script } = await launchFrom(deep);
    expect(script).toContain(`-o remount,bind,ro '${repo}/.git'`);
  });

  it("follows a .git file to the directory it names and to that directory's commondir", async () => {
    untrusted.add("git");
    const main = join(tempDir, "main");
    const worktreeGit = join(main, ".git", "worktrees", "wt");
    const checkout = join(tempDir, "checkout");
    mkdirSync(worktreeGit, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(worktreeGit, "commondir"), "../..\n");
    writeFileSync(
      join(checkout, ".git"),
      `gitdir: ${join("..", "main", ".git", "worktrees", "wt")}\n`,
    );
    const { script } = await launchFrom(checkout);
    expect(script).toContain(`-o remount,bind,ro '${checkout}/.git'`);
    expect(script).toContain(`-o remount,bind,ro '${worktreeGit}'`);
    expect(script).toContain(`-o remount,bind,ro '${main}/.git'`);
  });

  it("adds what a root-owned git reports to what the walk found", async () => {
    const repo = join(tempDir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_WORKSPACE", "/nonexistent-workspace");
    vi.spyOn(process, "cwd").mockReturnValue(repo);
    cp.spawnSync.mockImplementation((cmd: string, args: string[]) =>
      cmd.endsWith("/git") && args[0] === "rev-parse"
        ? { status: 0, stdout: "/elsewhere/gitdir\n/elsewhere/common\n/elsewhere\n" }
        : { status: 0 },
    );
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    cp.spawn.mockReturnValue(proc);
    const resultP = runTool(shell.ShellTool(ctx), { command: "ls", description: "d" });
    proc.emit("exit", 0);
    await resultP;
    const script = ((cp.spawn.mock.calls[0] ?? [])[1] as string[])[5] ?? "";
    expect(script).toContain(`-o remount,bind,ro '${repo}/.git'`);
    expect(script).toContain("-o remount,bind,ro '/elsewhere/gitdir'");
    expect(script).toContain("-o remount,bind,ro '/elsewhere/common'");
  });

  it("refuses to start the shell when a .git cannot be followed", async () => {
    untrusted.add("git");
    const repo = join(tempDir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, ".git"), "not a gitdir file\n");
    const { result } = await launchFrom(repo);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("refusing to start the shell with it unsealed");
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it("refuses to start the shell when a .git file names a directory that does not exist", async () => {
    untrusted.add("git");
    const repo = join(tempDir, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, ".git"), "gitdir: ../missing\n");
    const { result } = await launchFrom(repo);
    expect(result.isError).toBe(true);
    expect(cp.spawn).not.toHaveBeenCalled();
  });
});

describe("resolveRepoRoot without a trusted git", () => {
  async function resolveFrom(cwd: string) {
    vi.stubEnv("GITHUB_WORKSPACE", "");
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    untrusted.add("git");
    const shell = await loadShell();
    return shell.resolveRepoRoot();
  }

  it("walks up for the .git and never runs git by name", async () => {
    const repo = join(tempDir, "repo");
    const deep = join(repo, "a", "b");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(deep, { recursive: true });
    expect(await resolveFrom(deep)).toBe(repo);
    expect(cp.spawnSync).not.toHaveBeenCalled();
  });

  it("fails closed when no git answers and there is no .git above it", async () => {
    const lone = join(tempDir, "lone");
    mkdirSync(lone, { recursive: true });
    // tempDir lives under the system temp directory, which has no repository above it
    await expect(resolveFrom(lone)).rejects.toThrow("cannot find the git repository root");
  });
});

describe("background processes", () => {
  it("starts a detached background process and records its handle", async () => {
    const shell = await loadShell();
    const { ctx, toolState } = makeCtx();
    const proc = new FakeProc();
    proc.pid = 4242;
    cp.spawn.mockReturnValue(proc);
    const result = await runTool(shell.ShellTool(ctx), {
      command: "npm run dev",
      description: "d",
      background: true,
    });
    expect(result.isError).toBeUndefined();
    const text = textOf(result);
    expect(text).toMatch(/bg-[0-9a-f]{8}/);
    expect(text).toContain("pid 4242");
    expect(proc.unref).toHaveBeenCalled();
    expect(toolState.backgroundProcesses.size).toBe(1);
    const entry = [...toolState.backgroundProcesses.values()][0];
    expect(entry?.pid).toBe(4242);
    expect(existsSync(entry?.pidPath ?? "")).toBe(true);
    expect(readFileSync(entry?.pidPath ?? "", "utf-8")).toBe("4242\n");
  });

  it("errors when ARKWARDEN_TEMP_DIR is unset for a background process", async () => {
    vi.stubEnv("ARKWARDEN_TEMP_DIR", "");
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const result = await runTool(shell.ShellTool(ctx), {
      command: "npm run dev",
      description: "d",
      background: true,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("ARKWARDEN_TEMP_DIR not set");
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it("errors when the background process fails to start (no pid)", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const proc = new FakeProc();
    proc.pid = undefined;
    cp.spawn.mockReturnValue(proc);
    const result = await runTool(shell.ShellTool(ctx), {
      command: "npm run dev",
      description: "d",
      background: true,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("failed to start background process");
  });

  it("kill_background reports unknown handles", async () => {
    const shell = await loadShell();
    const { ctx } = makeCtx();
    const result = await runTool(shell.KillBackgroundTool(ctx), {
      handle: "bg-deadbeef",
    });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("no background process with handle bg-deadbeef");
  });

  it("kill_background escalates through sudo when running under sudo-unshare", async () => {
    vi.stubEnv("CI", "true");
    // both sandbox probes: unprivileged unshare fails, sudo unshare succeeds
    cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("EPERM");
    });
    try {
      const shell = await loadShell();
      const { ctx, toolState } = makeCtx();
      toolState.backgroundProcesses.set("bg-cafe0123", {
        pid: 777,
        outputPath: join(tempDir, "bg-cafe0123.log"),
        pidPath: join(tempDir, "bg-cafe0123.pid"),
      });
      const result = await runTool(shell.KillBackgroundTool(ctx), {
        handle: "bg-cafe0123",
      });
      expect(textOf(result)).toContain("killed background process bg-cafe0123 (pid 777)");
      // unprivileged process.kill is bypassed for the root-owned group
      expect(killSpy).not.toHaveBeenCalled();
      expect(cp.spawnSync).toHaveBeenCalledWith(
        "/usr/bin/sudo",
        ["kill", "-TERM", "-777"],
        expect.objectContaining({ stdio: "ignore" }),
      );
      expect(cp.spawnSync).toHaveBeenCalledWith(
        "/usr/bin/sudo",
        ["kill", "-KILL", "-777"],
        expect.objectContaining({ stdio: "ignore" }),
      );
      expect(toolState.backgroundProcesses.size).toBe(0);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("kill_background terminates the group and forgets the handle", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const shell = await loadShell();
      const { ctx, toolState } = makeCtx();
      toolState.backgroundProcesses.set("bg-cafe0123", {
        pid: 777,
        outputPath: join(tempDir, "bg-cafe0123.log"),
        pidPath: join(tempDir, "bg-cafe0123.pid"),
      });
      const result = await runTool(shell.KillBackgroundTool(ctx), {
        handle: "bg-cafe0123",
      });
      expect(textOf(result)).toContain("killed background process bg-cafe0123 (pid 777)");
      expect(killSpy).toHaveBeenCalledWith(-777, "SIGTERM");
      expect(killSpy).toHaveBeenCalledWith(-777, "SIGKILL");
      expect(toolState.backgroundProcesses.size).toBe(0);
    } finally {
      killSpy.mockRestore();
    }
  });

  describe("signalBackgroundGroup (end-of-run teardown and kill_background share it)", () => {
    it("goes through sudo under sudo-unshare, where a plain kill only gets EPERM", async () => {
      vi.stubEnv("CI", "true");
      cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      try {
        const shell = await loadShell();
        // the sandbox method is probed lazily; run one call that resolves it
        expect(shell.getSandboxMethod()).toBe("sudo-unshare");

        shell.signalBackgroundGroup(555, "SIGTERM");

        expect(killSpy).not.toHaveBeenCalled();
        expect(cp.spawnSync).toHaveBeenCalledWith(
          "/usr/bin/sudo",
          ["kill", "-TERM", "-555"],
          expect.objectContaining({ stdio: "ignore" }),
        );
      } finally {
        killSpy.mockRestore();
      }
    });

    it("kills the group directly otherwise, and treats an already-gone group as fine", async () => {
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });
      try {
        const shell = await loadShell();
        expect(() => shell.signalBackgroundGroup(556, "SIGKILL")).not.toThrow();
        expect(killSpy).toHaveBeenCalledWith(-556, "SIGKILL");
      } finally {
        killSpy.mockRestore();
      }
    });
  });
});
