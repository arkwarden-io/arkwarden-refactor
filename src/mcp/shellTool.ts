// The agent's `shell` and `kill_background` tools: the MCP side of the sandboxed shell
// (`@arkwarden/sandbox/runner`), which runs the commands. What reaches the agent, and how a git command is
// turned away, is here; the namespaces, seals and network are there.

import {
  capOutput,
  isGitCommand,
  killBackground,
  MAX_OUTPUT_CHARS,
  resolveShellTimeout,
  resolveShellWorkingDirectory,
  runSandboxed,
  startBackground,
} from "@arkwarden/sandbox/runner";
import { type } from "arktype";
import { shellEnv } from "#app/mcp/sandboxHost";
import type { ToolContext } from "#app/mcp/server";
import { execute, tool } from "#app/mcp/shared";
import { log } from "#app/utils/log";

const ShellParams = type({
  command: "string",
  "description?": "string",
  "timeout?": type.number.describe(
    "Timeout in MILLISECONDS (not seconds). Default 30000 (30s), min 1000 (smaller values are raised to 1s), max 120000 (2m). e.g. timeout: 90000 for 90 seconds; timeout: 180 is raised to 1000ms, not 180 seconds.",
  ),
  "working_directory?": "string",
  "background?": "boolean",
});

export function ShellTool(ctx: ToolContext) {
  return tool({
    name: "shell",
    timeoutMs: 120_000,
    description: `Execute shell commands securely. Environment is filtered to remove API keys and secrets. NOT for git: any command running \`git\` is refused here — use the git tool (and push_branch / git_fetch).

Example: \`shell({ command: "pnpm test", description: "run the test suite" })\`.

Use this tool to:
- Run shell commands (ls, cat, grep, find, etc.)
- Execute build tools (npm, pnpm, cargo, make, etc.)
- Run tests and linters

Network access is limited to an allow-list (the Terraform and OpenTofu registries, PyPI's file host, GitHub's download hosts such as codeload.github.com; not the npm or yarn registries) reached through a proxy; any other host is refused and logged, and the repo owner adds hosts to the repo config. github.com is not reachable from here, and neither is pypi.org, unless the workflow opted in: fetch a GitHub archive from codeload.github.com, and use the git and push tools for git. Do not try to route around it.

Output is capped at ${MAX_OUTPUT_CHARS} chars: if exceeded, only the tail is returned and the captured output is saved to a tempfile (path included in the response). Re-read the tempfile with cat/tail/grep when you need more.

Do NOT use this tool for git commands — use the dedicated git tools instead.`,
    parameters: ShellParams,
    execute: execute(async (params) => {
      if (isGitCommand(params.command)) {
        throw new Error(
          "git commands are not allowed in the shell tool. use the dedicated git tools instead:\n" +
            "- git: local operations (status, log, diff, add, commit, checkout, merge, rebase, etc.)\n" +
            "- push_branch: push to remote (handles authentication)\n" +
            "- git_fetch: fetch from remote (handles authentication)\n" +
            "- checkout_pr: check out PR branches",
        );
      }

      const timeout = resolveShellTimeout(params.timeout);
      const cwd = resolveShellWorkingDirectory(params.working_directory);
      // "enabled" widens the command surface, not credential access: inherit
      // still denies secret-bearing names, so no shell mode exposes a secret, and
      // `shellEnv` also strips every GitHub and registry token by name.
      const env = shellEnv(ctx.payload.shell === "enabled" ? "inherit" : "restricted");
      if (params.background) {
        const { handle, pid, outputPath, pidPath } = await startBackground({
          command: params.command,
          env,
          cwd,
        });
        ctx.toolState.backgroundProcesses.set(handle, { pid, outputPath, pidPath });
        return {
          handle,
          outputPath,
          pidPath,
          message: `started background process ${handle} (pid ${pid})`,
        };
      }

      const result = await runSandboxed({ command: params.command, env, cwd, timeout });
      const trimmed = result.output.trim();
      if (result.exitCode !== 0) {
        log.info(`shell command failed with exit code ${result.exitCode}: ${params.command}`);
        if (trimmed) log.info(`output: ${trimmed}`);
      }

      return {
        output: capOutput(trimmed),
        exit_code: result.exitCode,
        timed_out: result.timedOut,
      };
    }),
  });
}

const KillBackgroundParams = type({
  handle: type.string.describe("The handle of the background process to kill (e.g., bg-a1b2c3d4)"),
});

export function KillBackgroundTool(ctx: ToolContext) {
  return tool({
    mutates: true,
    reach: "local",
    name: "kill_background",
    description: `Kill a background process by its handle. Use this to stop dev servers or other long-running processes started with shell({ background: true }).`,
    parameters: KillBackgroundParams,
    execute: execute(async (params) => {
      const proc = ctx.toolState.backgroundProcesses.get(params.handle);
      if (!proc) {
        return {
          success: false,
          message: `no background process with handle ${params.handle}`,
        };
      }

      await killBackground(proc.pid);

      ctx.toolState.backgroundProcesses.delete(params.handle);
      return {
        success: true,
        message: `killed background process ${params.handle} (pid ${proc.pid})`,
      };
    }),
  });
}
