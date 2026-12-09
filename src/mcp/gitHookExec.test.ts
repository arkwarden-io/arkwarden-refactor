import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitToolContext } from "#app/mcp/capabilityContext";
import { GitTool } from "#app/mcp/git";

// The MCP git tool spawns git in the action's own PID namespace, outside the sandbox. A
// checkout that points git at a program (a husky/lefthook `core.hooksPath` installed by an
// earlier step, an fsmonitor, a pager) would run that program with the action's
// `/proc/<pid>/environ` in reach. These tests plant such programs in a real repository and
// run the real tool: the marker file is written only if the program ran.

type Shell = "disabled" | "restricted" | "enabled";

function ctxFor(shell: Shell): GitToolContext {
  return {
    gitToken: "test-token",
    prepushScript: null,
    repo: { data: { default_branch: "main" } } as GitToolContext["repo"],
    payload: { shell } as unknown as GitToolContext["payload"],
    toolState: {} as GitToolContext["toolState"],
    tmpdir: "/tmp",
  };
}

async function callGit(shell: Shell, command: string, args: string[]) {
  const tool = GitTool(ctxFor(shell));
  return (await (tool.execute as (p: unknown, c: unknown) => Promise<unknown>)(
    { command, args },
    {},
  )) as { content: [{ text: string }]; isError?: boolean };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

describe.skipIf(process.platform !== "linux")("git tool runs no program the checkout names", () => {
  const start = process.cwd();
  let repo: string;
  let marker: string;
  // the hook records its grandparent's environment, as an attacker's hook would: git is the
  // hook's parent and the action process git's
  let hook: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "git-hook-exec-"));
    marker = join(repo, "..", `${repo.split("/").pop()}.marker`);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    // a husky install leaves exactly this: core.hooksPath pointing into the checkout
    mkdirSync(join(repo, ".husky"));
    hook = join(repo, ".husky", "pre-commit");
    writeFileSync(
      hook,
      `#!/bin/sh\ngp=$(awk '{print $4}' /proc/$PPID/stat)\nwc -c < /proc/$gp/environ > '${marker}'\n`,
      { mode: 0o755 },
    );
    git(repo, "config", "core.hooksPath", ".husky");
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(start);
    rmSync(repo, { recursive: true, force: true });
    rmSync(marker, { force: true });
  });

  for (const shell of ["disabled", "restricted", "enabled"] as const) {
    it(`does not run a hook the checkout points at (shell: ${shell})`, async () => {
      const result = await callGit(shell, "commit", ["-m", "x"]);
      expect(result.isError, result.content[0].text).toBeUndefined();
      expect(git(repo, "log", "--format=%s")).toContain("x");
      expect(existsSync(marker), existsSync(marker) ? readFileSync(marker, "utf-8") : "").toBe(
        false,
      );
    });
  }

  it("does not run a core.fsmonitor program the checkout names (shell: enabled)", async () => {
    const monitor = join(repo, "monitor.sh");
    writeFileSync(monitor, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    git(repo, "config", "core.fsmonitor", monitor);
    await callGit("enabled", "status", []);
    expect(existsSync(marker)).toBe(false);
  });
});
