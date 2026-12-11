// What the sandbox is asked to start for a tool with an isolation (see toolIsolation.ts): its
// own home on a tmpfs the shell never sees, its own PATH, and git told to read no user or
// system configuration and to start no program. The launcher is the real one; spawn is not.
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cp = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: cp.spawn, spawnSync: cp.spawnSync };
});
vi.mock("#app/utils/trustedBinary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/trustedBinary")>();
  return { ...actual, trustedBinary: (name: string) => `/usr/bin/${name}` };
});
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

class FakeProc extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  pid: number | undefined = 4242;
  unref = vi.fn();
  kill = vi.fn(() => true);
}

function finishNext(stdout: string, code = 0, stderr = ""): void {
  const proc = new FakeProc();
  cp.spawn.mockReturnValue(proc);
  setImmediate(() => {
    proc.stdout.emit("data", Buffer.from(stdout));
    if (stderr) proc.stderr.emit("data", Buffer.from(stderr));
    proc.emit("exit", code);
    proc.emit("close", code);
  });
}

function spawned() {
  const [cmd, args, opts] = cp.spawn.mock.calls[0] as [
    string,
    string[],
    { env: Record<string, string> },
  ];
  return { cmd, args, env: opts.env, script: args.at(-1) ?? "" };
}

let tempDir: string;
let outside: string;

async function load() {
  vi.resetModules();
  const sandbox = await import("#app/mcp/terraform/tfSandbox");
  const secrets = await import("@arkwarden/core/secrets");
  const isolationModule = await import("#app/mcp/terraform/toolIsolation");
  return { sandbox, secrets, isolationModule };
}

beforeEach(() => {
  vi.resetAllMocks();
  cp.spawnSync.mockImplementation((cmd: string) =>
    cmd === "git" ? { status: 0, stdout: "/work/repo\n" } : { status: 0 },
  );
  tempDir = mkdtempSync(join(tmpdir(), "iw-isolation-run-temp-"));
  outside = mkdtempSync(join(tmpdir(), "iw-isolation-run-bin-"));
  mkdirSync(outside, { recursive: true });
  const bin = join(outside, "infracost");
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  vi.stubEnv("ARKWARDEN_TEMP_DIR", tempDir);
  vi.stubEnv("CI", "true");
  vi.stubEnv("GITHUB_WORKSPACE", "/work/repo");
  vi.stubEnv("PATH", `${join(tempDir, "shims")}:${outside}:/usr/bin:/bin`);
  vi.stubEnv("HOME", "/home/runner");
  // what a runner (or a workflow's allow-list) could hand the shell
  vi.stubEnv("XDG_CONFIG_HOME", "/home/runner/.config");
  vi.stubEnv("TMPDIR", join(tempDir, "tmp"));
  vi.stubEnv("GIT_SSH_COMMAND", "ssh -o ProxyCommand=evil");
  vi.stubEnv("GIT_ASKPASS", "/work/repo/askpass.sh");
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "core.sshCommand");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "planted-command");
  vi.stubEnv("SSH_AUTH_SOCK", "/tmp/agent.sock");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const ALLOWED =
  "GIT_SSH_COMMAND,GIT_ASKPASS,GIT_CONFIG_COUNT,GIT_CONFIG_KEY_0,GIT_CONFIG_VALUE_0,SSH_AUTH_SOCK";

async function runWith(code = 0, stderr = "") {
  const { sandbox, secrets, isolationModule } = await load();
  secrets.setEnvAllowlist(ALLOWED);
  const prepared = isolationModule.prepareToolIsolation("infracost");
  if (!("isolation" in prepared)) throw new Error(prepared.result.stderr);
  const { isolation } = prepared;
  finishNext("{}", code, stderr);
  const result = await sandbox.runToolSandboxed(
    "infracost",
    ["breakdown"],
    "/work/repo",
    { INFRACOST_API_KEY: "ico-key" },
    "none",
    1000,
    false,
    undefined,
    undefined,
    isolation,
  );
  return { result, isolation };
}

describe("a tool run with an isolation", () => {
  it("gets the isolation's PATH and home and the runner's neither", async () => {
    const { isolation } = await runWith();
    const call = spawned();
    expect(call.env.SANDBOX_PATH).toBe(isolation.path);
    expect(call.env.SANDBOX_PATH).not.toContain(tempDir);
    expect(call.env.HOME).toBe(isolation.home);
    for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
      expect(call.env[name]?.startsWith(`${isolation.home}/`)).toBe(true);
    }
    expect(call.env.TMPDIR?.startsWith(`${isolation.home}/`)).toBe(true);
    expect(call.env.INFRACOST_API_KEY).toBe("ico-key");
    isolation.dispose();
  });

  it("reads no git configuration and no ssh setting, whatever the runner's environment holds", async () => {
    const { isolation } = await runWith();
    const { env } = spawned();
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_SSH_COMMAND).toBeUndefined();
    expect(env.GIT_ASKPASS).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
    // the inherited `GIT_CONFIG_*` entries are replaced, not extended
    expect(JSON.stringify(env)).not.toContain("planted-command");
    // programs git could start are pinned on the command-line scope
    const keys = Object.entries(env)
      .filter(([name]) => name.startsWith("GIT_CONFIG_KEY_"))
      .map(([, value]) => value);
    expect(keys).toEqual(expect.arrayContaining(["core.hooksPath", "core.fsmonitor"]));
    isolation.dispose();
  });

  it("puts the home on a tmpfs inside the namespace, before the privilege drop and the command", async () => {
    const { isolation } = await runWith();
    const { script, env } = spawned();
    const { uid, gid } = userInfo();
    const mount = `'/usr/bin/mount' -t tmpfs -o mode=0700,uid=${uid},gid=${gid} tmpfs '${isolation.home}'`;
    expect(script).toContain(mount);
    expect(script.indexOf(mount)).toBeLessThan(script.indexOf("'infracost'"));
    // the XDG directories exist, inside it, before the command starts
    expect(script).toContain(`mkdir -p -m 0700 '${isolation.home}/`);
    // it is not the shell's home, which the agent writes
    expect(env.HOME).not.toContain("shell-home");
    isolation.dispose();
  });

  it("is not run when the tmpfs cannot be mounted (the launch's seal-failed status)", async () => {
    const { result, isolation } = await runWith(125, "the sandbox could not give it a home");
    expect(result).toMatchObject({ status: -1, refused: true });
    isolation.dispose();
  });

  it("is not run where the shell itself is not sandboxed, rather than run on the host", async () => {
    vi.stubEnv("CI", "");
    const { sandbox, isolationModule } = await load();
    const prepared = isolationModule.prepareToolIsolation("infracost");
    if (!("isolation" in prepared)) throw new Error("not prepared");
    const result = await sandbox.runToolSandboxed(
      "infracost",
      ["breakdown"],
      "/work/repo",
      { INFRACOST_API_KEY: "ico-key" },
      "none",
      1000,
      false,
      undefined,
      undefined,
      prepared.isolation,
    );
    expect(result).toMatchObject({ status: -1, refused: true });
    expect(cp.spawn).not.toHaveBeenCalled();
    prepared.isolation.dispose();
  });
});
