// A command in the sandboxed shell can write to any directory on PATH it has write access
// to (on a GitHub-hosted runner `/usr/local/bin` is world-writable and comes before
// `/usr/bin`). These tests plant a program with the name of every launcher the sandbox is
// built from, first on PATH, and check that none of them is ever the one that gets run or
// is where the root-owned part of a launch looks.
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "#app/mcp/server";
import type { ToolResult } from "#app/mcp/shared";
import { findTrustedBinary, TRUSTED_DIRS } from "#app/utils/trustedBinary";

const cp = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: cp.spawn, spawnSync: cp.spawnSync };
});

class FakeProc extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid: number | undefined = 12345;
  unref = vi.fn();
  kill = vi.fn(() => true);
}

const LAUNCHERS = ["sudo", "env", "unshare", "bash", "setpriv", "mount", "umount"] as const;

/** what this machine can build the real sandbox from; the tests below need all of it */
const installed = LAUNCHERS.every((name) => findTrustedBinary(name) !== undefined);

let work: string;
let outside: string;
let planted: string;
let marker: string;

beforeEach(() => {
  vi.resetAllMocks();
  // the run's temp dir, and, outside it and outside the checkout, a directory like
  // /usr/local/bin that the agent may write but the run does not own
  work = realpathSync(mkdtempSync(join(tmpdir(), "iw-plant-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "iw-plant-bin-")));
  planted = join(outside, "usr-local-bin");
  marker = join(work, "ran");
  // a world-writable directory with a program of every launcher's name in it
  mkdirSync777(planted);
  for (const name of LAUNCHERS) {
    const file = join(planted, name);
    writeFileSync(file, `#!/bin/sh\necho ${name} >> ${marker}\nexit 0\n`);
    chmodSync(file, 0o755);
  }
  vi.stubEnv("ARKWARDEN_TEMP_DIR", work);
  vi.stubEnv("CI", "true");
  vi.stubEnv("GITHUB_WORKSPACE", "/work/repo");
  vi.stubEnv("PATH", `${planted}:/usr/local/bin:/usr/bin:/bin`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function mkdirSync777(dir: string): void {
  mkdirSync(dir, { recursive: true });
  // the umask masks the mode given to mkdir, so set it afterwards
  chmodSync(dir, 0o777);
}

type ShellModule = typeof import("#app/mcp/shell") & typeof import("#app/mcp/shellTool");

async function loadShell(): Promise<ShellModule> {
  vi.resetModules();
  const network = await import("#app/mcp/shellNetwork");
  network.configureShellNetwork({ mode: "open", hosts: [] });
  return { ...(await import("#app/mcp/shell")), ...(await import("#app/mcp/shellTool")) };
}

async function runLs(shell: ShellModule): Promise<void> {
  const ctx = {
    payload: { shell: "restricted" },
    toolState: { backgroundProcesses: new Map() },
  } as unknown as ToolContext;
  const proc = new FakeProc();
  cp.spawn.mockReturnValue(proc);
  const exec = shell.ShellTool(ctx).execute as (args: unknown) => Promise<ToolResult>;
  const result = exec({ command: "ls", description: "d" });
  proc.emit("exit", 0);
  await result;
}

describe("a program planted on PATH is never what the sandbox runs", () => {
  it("is never found, for any launcher, even with its directory first", () => {
    for (const name of LAUNCHERS) {
      const found = findTrustedBinary(name, { dirs: [planted, ...TRUSTED_DIRS] });
      expect(found, name).not.toBe(join(planted, name));
      if (found !== undefined) expect(found.startsWith(`${planted}/`)).toBe(false);
    }
  });

  it.skipIf(!installed)(
    "builds the sudo-unshare launch from absolute, root-owned programs only",
    async () => {
      // unprivileged unshare is refused, sudo unshare works
      cp.spawnSync.mockReturnValueOnce({ status: 1 }).mockReturnValueOnce({ status: 0 });
      const shell = await loadShell();
      expect(shell.getSandboxMethod()).toBe("sudo-unshare");
      await runLs(shell);

      const everyCall = [...cp.spawnSync.mock.calls, ...cp.spawn.mock.calls] as [
        string,
        string[],
        { env?: Record<string, string> },
      ][];
      expect(everyCall.length).toBeGreaterThanOrEqual(3);
      for (const [cmd, args, options] of everyCall) {
        // the program is an absolute path in a root-owned directory, not a name left to PATH
        expect(cmd.startsWith("/")).toBe(true);
        expect(cmd.startsWith(planted)).toBe(false);
        expect(TRUSTED_DIRS.some((dir) => cmd.startsWith(`${dir}/`))).toBe(true);
        // and none of its arguments is a program in the planted directory (the script may
        // name the directory itself, to make it read-only; SANDBOX_PATH carries the PATH)
        expect(args.some((arg) => arg.includes(`${planted}/`))).toBe(false);
        expect(Object.values(options?.env ?? {}).some((v) => v === planted)).toBe(false);
      }

      const [cmd, args] = cp.spawn.mock.calls[0] as [string, string[]];
      const launcher = [cmd, ...args.filter((a) => a.startsWith("/") && !a.includes("="))];
      for (const program of launcher) {
        expect(program.startsWith(planted)).toBe(false);
      }
      // the root-owned part runs on a PATH of root-owned directories; the command's own PATH
      // (which does name the planted directory) is carried only as SANDBOX_PATH
      expect(args[1]).toBe("PATH=/usr/sbin:/usr/bin:/sbin:/bin");
      expect(args.filter((a) => a.startsWith("PATH="))).toHaveLength(1);
      const sandboxPath = args.find((a) => a.startsWith("SANDBOX_PATH="));
      expect(sandboxPath).toContain(planted);
      const script = args[args.length - 1] ?? "";
      const rootPhase = script.slice(0, script.indexOf("exec "));
      expect(rootPhase).not.toContain(`${planted}/`);
      expect(rootPhase.startsWith("export PATH='/usr/sbin:/usr/bin:/sbin:/bin';")).toBe(true);
      // the world-writable PATH directory is made read-only inside the namespace, so a
      // command there cannot add a program for a later, unsandboxed spawn to find
      expect(script).toContain(`--bind '${planted}' '${planted}'`);
      expect(script).toContain(`-o remount,bind,ro '${planted}'`);
      // nothing planted ran: the spawns are mocked, so only a bare-name lookup could have
      expect(existsSync(marker)).toBe(false);
    },
  );

  it.skipIf(!installed)("does the same on the unprivileged unshare path", async () => {
    cp.spawnSync.mockReturnValue({ status: 0 });
    const shell = await loadShell();
    expect(shell.getSandboxMethod()).toBe("unshare");
    await runLs(shell);
    const [cmd, args, options] = cp.spawn.mock.calls[0] as [
      string,
      string[],
      { env: Record<string, string> },
    ];
    expect(cmd.startsWith("/")).toBe(true);
    expect(cmd.startsWith(planted)).toBe(false);
    expect(args[3]?.startsWith("/")).toBe(true);
    expect(options.env.PATH).toBe("/usr/sbin:/usr/bin:/sbin:/bin");
    expect(options.env.SANDBOX_PATH).toContain(planted);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses to sandbox at all when no launcher program can be found in a trusted place", async () => {
    // every directory looked in is unusable: the method is "none", and CI refuses the shell
    vi.doMock("#app/utils/trustedBinary", async (importOriginal) => {
      const actual = await importOriginal<typeof import("#app/utils/trustedBinary")>();
      return { ...actual, trustedBinary: () => undefined };
    });
    try {
      const shell = await loadShell();
      expect(shell.getSandboxMethod()).toBe("none");
      expect(cp.spawnSync).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("#app/utils/trustedBinary");
    }
  });
});
