import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setEnvAllowlist } from "@arkwarden/core/secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "#app/mcp/server";
import type { ToolResult } from "#app/mcp/shared";

// The namespace runner is `@arkwarden/sandbox/runner`, which is tested there. These tests cover
// what the agent's tools make of it: which commands reach it, with what environment, directory
// and timeout, and how its result is shaped for the agent.
const runner = vi.hoisted(() => ({
  runSandboxed: vi.fn(),
  startBackground: vi.fn(),
  killBackground: vi.fn(),
}));

vi.mock("@arkwarden/sandbox/runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/sandbox/runner")>()),
  ...runner,
}));

import { KillBackgroundTool, ShellTool } from "#app/mcp/shellTool";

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

/** what the runner returns for a command that ran */
function ran(output: string, exitCode = 0, timedOut = false) {
  return { output, exitCode, timedOut };
}

let tempDir: string;

beforeEach(() => {
  vi.resetAllMocks();
  runner.runSandboxed.mockResolvedValue(ran(""));
  tempDir = mkdtempSync(join(tmpdir(), "arkwarden-shell-test-"));
  vi.stubEnv("ARKWARDEN_TEMP_DIR", tempDir);
  vi.stubEnv("CI", "false");
  vi.stubEnv("GITHUB_WORKSPACE", "/work/repo");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setEnvAllowlist("");
  await rm(tempDir, { recursive: true, force: true });
});

describe("shell tool description", () => {
  it("tells the agent github.com and pypi.org are not reachable unless the workflow opted in", () => {
    const { ctx } = makeCtx();
    const text = String((ShellTool(ctx) as { description?: string }).description);
    expect(text).toMatch(/github\.com is not reachable/);
    expect(text).toMatch(/pypi\.org/);
    expect(text).toMatch(/opted in/);
    expect(text).toMatch(/codeload\.github\.com/);
  });
});

describe("shell tool git-command rejection", () => {
  it("rejects git invocations in all the shapes it detects", async () => {
    const { ctx } = makeCtx();
    const tool = ShellTool(ctx);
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
    expect(runner.runSandboxed).not.toHaveBeenCalled();
  });

  it("does not reject benign commands that merely contain the substring 'git'", async () => {
    const { ctx } = makeCtx();
    runner.runSandboxed.mockResolvedValue(ran("digit\nlegit\n"));
    const result = await runTool(ShellTool(ctx), {
      command: "echo digit && echo legit",
      description: "d",
    });
    expect(result.isError).toBeUndefined();
    expect(runner.runSandboxed).toHaveBeenCalledTimes(1);
  });

  it("does not reject git as part of another word", async () => {
    const { ctx } = makeCtx();
    runner.runSandboxed.mockResolvedValue(ran("node_modules\n"));
    const result = await runTool(ShellTool(ctx), { command: "cat .gitignore", description: "d" });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("node_modules");
  });
});

describe("shell tool foreground execution", () => {
  /** the options the tool handed the runner on its first call */
  function launched(): {
    command: string;
    env: Record<string, string>;
    cwd: string;
    timeout: number;
  } {
    return runner.runSandboxed.mock.calls[0]?.[0];
  }

  it("runs the command in the sandbox and returns trimmed output with the exit code", async () => {
    const { ctx } = makeCtx();
    runner.runSandboxed.mockResolvedValue(ran("hi\n"));
    const result = await runTool(ShellTool(ctx), { command: "echo hi", description: "d" });
    expect(textOf(result)).toContain("hi");
    expect(textOf(result)).toContain("exit_code: 0");
    expect(launched().command).toBe("echo hi");
  });

  it("reports a failing command's exit code and a timeout", async () => {
    const { ctx } = makeCtx();
    runner.runSandboxed.mockResolvedValue(ran("boom\n", 3));
    const failed = await runTool(ShellTool(ctx), { command: "false", description: "d" });
    expect(textOf(failed)).toContain("exit_code: 3");
    runner.runSandboxed.mockResolvedValue(ran("", 124, true));
    const timedOut = await runTool(ShellTool(ctx), { command: "sleep 9", description: "d" });
    expect(textOf(timedOut)).toContain("exit_code: 124");
    expect(textOf(timedOut)).toContain("timed_out: true");
  });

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
    setEnvAllowlist([...names, "TF_IN_AUTOMATION"].join("\n"));
    for (const mode of ["restricted", "enabled"]) {
      runner.runSandboxed.mockClear();
      const { ctx } = makeCtx({ shell: mode });
      await runTool(ShellTool(ctx), { command: "env", description: "d" });
      const { env } = launched();
      for (const name of names) expect(env, `${mode} ${name}`).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toContain("canary-federation-value");
      expect(env.TF_IN_AUTOMATION, mode).toBe("1");
    }
  });

  it("filters secrets from the child env in restricted mode", async () => {
    vi.stubEnv("SOME_PROVIDER_TOKEN", "sekrit");
    const { ctx } = makeCtx({ shell: "restricted" });
    await runTool(ShellTool(ctx), { command: "env", description: "d" });
    expect(launched().env.SOME_PROVIDER_TOKEN).toBeUndefined();
  });

  // enabled mode widens the *command* surface, not credential access: vars the
  // restricted allowlist can't enumerate pass through, but secrets never do — so
  // no shell mode lets the agent read a credential out of `env`.
  it("widens the env in enabled mode but still denies secrets", async () => {
    vi.stubEnv("SOME_PROVIDER_TOKEN", "sekrit");
    vi.stubEnv("INPUT_MODULE_FETCH_TOKEN", "ghp_sekrit");
    vi.stubEnv("SOME_TOOLCHAIN_VAR", "visible");
    const { ctx } = makeCtx({ shell: "enabled" });
    await runTool(ShellTool(ctx), { command: "env", description: "d" });
    const { env } = launched();
    // non-secret var the restricted allowlist would have dropped still gets through
    expect(env.SOME_TOOLCHAIN_VAR).toBe("visible");
    // credentials stay out of the agent's reach
    expect(env.SOME_PROVIDER_TOKEN).toBeUndefined();
    expect(env.INPUT_MODULE_FETCH_TOKEN).toBeUndefined();
  });

  it("raises a timeout given in seconds to one second, and caps one past two minutes", async () => {
    const { ctx } = makeCtx();
    await runTool(ShellTool(ctx), { command: "sleep 1", description: "d", timeout: 180 });
    expect(launched().timeout).toBe(1000);
    runner.runSandboxed.mockClear();
    await runTool(ShellTool(ctx), { command: "sleep 1", description: "d", timeout: 999_999 });
    expect(launched().timeout).toBe(120_000);
  });

  it("spills output beyond MAX_OUTPUT_CHARS to a tempfile, returning the tail", async () => {
    const { ctx } = makeCtx();
    const body = `HEAD-MARKER${"x".repeat(6000)}TAIL-MARKER`;
    runner.runSandboxed.mockResolvedValue(ran(body));
    const result = await runTool(ShellTool(ctx), { command: "biglog", description: "d" });
    const text = textOf(result);
    expect(text).toContain("chars truncated; output saved to");
    expect(text).toContain("TAIL-MARKER");
    expect(text).not.toContain("HEAD-MARKER");
    const match = text.match(/saved to (\S*shell-[0-9a-f]{8}\.log)/);
    expect(match).not.toBeNull();
    expect(readFileSync(match?.[1] ?? "", "utf-8")).toBe(body);
  });
});

describe("shell tool working directory", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-wd-")));
    mkdirSync(join(workspace, "packages", "api"), { recursive: true });
    vi.stubEnv("GITHUB_WORKSPACE", workspace);
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
    await rm(`${workspace}-evil`, { recursive: true, force: true });
  });

  it("starts the command in a directory of the checkout or in the run's temp dir, as a real path", async () => {
    const { ctx } = makeCtx();
    for (const dir of [workspace, join(workspace, "packages", "api"), tempDir]) {
      runner.runSandboxed.mockClear();
      await runTool(ShellTool(ctx), { command: "ls", description: "d", working_directory: dir });
      expect(runner.runSandboxed.mock.calls[0]?.[0].cwd).toBe(realpathSync(dir));
    }
  });

  it("refuses a directory outside both without starting anything", async () => {
    const { ctx } = makeCtx();
    symlinkSync("/etc", join(workspace, "etc-link"));
    mkdirSync(`${workspace}-evil`);
    for (const outside of ["/etc", "/", join(workspace, "etc-link"), `${workspace}-evil`]) {
      const result = await runTool(ShellTool(ctx), {
        command: "ls",
        description: "d",
        working_directory: outside,
      });
      expect(result.isError, outside).toBe(true);
      expect(textOf(result), outside).toMatch(/outside the repository/);
    }
    expect(runner.runSandboxed).not.toHaveBeenCalled();
  });
});

describe("background processes", () => {
  it("starts the command in the background and records its handle", async () => {
    const { ctx, toolState } = makeCtx();
    runner.startBackground.mockResolvedValue({
      handle: "bg-0123abcd",
      pid: 4242,
      outputPath: join(tempDir, "bg-0123abcd.log"),
      pidPath: join(tempDir, "bg-0123abcd.pid"),
    });
    const result = await runTool(ShellTool(ctx), {
      command: "npm run dev",
      description: "d",
      background: true,
    });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("started background process bg-0123abcd (pid 4242)");
    expect(runner.runSandboxed).not.toHaveBeenCalled();
    expect(runner.startBackground.mock.calls[0]?.[0].command).toBe("npm run dev");
    expect([...toolState.backgroundProcesses.keys()]).toEqual(["bg-0123abcd"]);
    expect(toolState.backgroundProcesses.get("bg-0123abcd")?.pid).toBe(4242);
  });

  it("reports a background process that failed to start", async () => {
    const { ctx, toolState } = makeCtx();
    runner.startBackground.mockRejectedValue(new Error("failed to start background process"));
    const result = await runTool(ShellTool(ctx), {
      command: "npm run dev",
      description: "d",
      background: true,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("failed to start background process");
    expect(toolState.backgroundProcesses.size).toBe(0);
  });

  it("kill_background reports unknown handles", async () => {
    const { ctx } = makeCtx();
    const result = await runTool(KillBackgroundTool(ctx), { handle: "bg-deadbeef" });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("no background process with handle bg-deadbeef");
    expect(runner.killBackground).not.toHaveBeenCalled();
  });

  it("kill_background terminates the group and forgets the handle", async () => {
    const { ctx, toolState } = makeCtx();
    const pidPath = join(tempDir, "bg-cafe0123.pid");
    toolState.backgroundProcesses.set("bg-cafe0123", {
      pid: 777,
      outputPath: join(tempDir, "bg-cafe0123.log"),
      pidPath,
    });
    const result = await runTool(KillBackgroundTool(ctx), { handle: "bg-cafe0123" });
    expect(textOf(result)).toContain("killed background process bg-cafe0123 (pid 777)");
    expect(runner.killBackground).toHaveBeenCalledWith(777);
    expect(toolState.backgroundProcesses.size).toBe(0);
  });
});
