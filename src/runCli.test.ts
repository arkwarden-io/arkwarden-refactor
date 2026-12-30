import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runArkwardenCli } from "#app/runCli";
import { bundledNpmCli } from "#app/utils/npmCli";
import actionPackageJson from "#package.json" with { type: "json" };

vi.mock("#app/utils/npmCli", () => ({ bundledNpmCli: vi.fn(() => undefined) }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    accessSync: vi.fn(),
    existsSync: vi.fn(() => true),
    mkdtempSync: vi.fn(() => "/tmp/arkwarden-bootstrap-xyz"),
    rmSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

const nodeBinDir = dirname(process.execPath);

class FakeChild extends EventEmitter {
  kill = vi.fn((_signal?: NodeJS.Signals) => true);
}

/** every spawned child exits with the next queued outcome (0 when none is queued). */
type Outcome = { status: number | null; signal?: NodeJS.Signals } | Error;
let outcomes: Outcome[] = [];
let children: FakeChild[] = [];

function mockSpawn(): void {
  vi.mocked(spawn).mockImplementation((() => {
    const child = new FakeChild();
    children.push(child);
    const outcome = outcomes.shift() ?? { status: 0 };
    queueMicrotask(() => {
      if (outcome instanceof Error) child.emit("error", outcome);
      else child.emit("exit", outcome.status, outcome.signal ?? null);
    });
    return child;
  }) as never);
}

/** make accessSync succeed only for paths matching the given predicate. */
function allowExecutables(predicate: (path: string) => boolean): void {
  vi.mocked(accessSync).mockImplementation((path) => {
    if (!predicate(String(path))) {
      throw new Error("EACCES");
    }
  });
}

function execCall(index = 0): {
  command: string;
  args: string[];
  options: Record<string, unknown>;
} {
  const call = vi.mocked(spawn).mock.calls[index];
  if (!call) throw new Error(`spawn call ${index} missing`);
  return {
    command: String(call[0]),
    args: (call[1] ?? []) as string[],
    options: (call[2] ?? {}) as Record<string, unknown>,
  };
}

beforeEach(() => {
  outcomes = [];
  children = [];
  mockSpawn();
  allowExecutables(() => true);
  // pin the Windows executable-extension list so candidate paths are deterministic
  vi.stubEnv("PATHEXT", ".CMD");
  vi.stubEnv("GITHUB_WORKSPACE", "");
  vi.stubEnv("GITHUB_ACTION_REF", "");
  vi.stubEnv("GITHUB_ACTION_REPOSITORY", "");
  vi.stubEnv("ARKWARDEN_FORCE_LOCAL_CLI", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("runArkwardenCli – npx bootstrap path", () => {
  it("runs the exact-pinned npm package via npx in a fresh tmpdir", async () => {
    await runArkwardenCli({ cliArgs: ["gha", "token"] });

    const { command, args, options } = execCall();
    expect(command).toContain("npx");
    expect(args).toEqual([
      "--yes",
      "--workspaces=false",
      `--package=${actionPackageJson.name}@${actionPackageJson.version}`,
      "arkwarden-refactor",
      "gha",
      "token",
    ]);
    expect(options.cwd).toBe("/tmp/arkwarden-bootstrap-xyz");
    expect(options.stdio).toBe("inherit");
    expect(mkdtempSync).toHaveBeenCalledWith(expect.stringContaining("arkwarden-bootstrap-"));
    // the empty working directory does not outlive the run
    expect(rmSync).toHaveBeenCalledWith("/tmp/arkwarden-bootstrap-xyz", {
      recursive: true,
      force: true,
    });

    const env = options.env as NodeJS.ProcessEnv;
    expect(env.npm_config_registry).toBe("https://registry.npmjs.org");
    expect(env.COREPACK_NPM_REGISTRY).toBe("https://registry.npmjs.org");
    expect(env.npm_config_min_release_age).toBe("0");
    expect(env.pnpm_config_minimum_release_age).toBe("0");
    expect(env.PATH).toContain(nodeBinDir);
  });

  it("runs node's own npx script rather than the npx on PATH, which may be a broken copy", async () => {
    vi.mocked(bundledNpmCli).mockReturnValueOnce("/node/lib/npx-cli.js");

    await runArkwardenCli({ cliArgs: ["gha"] });

    const { command, args } = execCall();
    expect(command).toBe(process.execPath);
    expect(args.slice(0, 2)).toEqual(["/node/lib/npx-cli.js", "--yes"]);
  });

  it("falls back to corepack pnpm dlx when npx is missing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    allowExecutables((path) => basename(path).startsWith("corepack"));

    await runArkwardenCli({ cliArgs: ["gha"] });

    expect(warnSpy).toHaveBeenCalledWith("» npx not found, using corepack pnpm dlx");
    const { command, args } = execCall();
    expect(command).toContain("corepack");
    expect(args).toEqual([
      "pnpm",
      "dlx",
      `--package=${actionPackageJson.name}@${actionPackageJson.version}`,
      "arkwarden-refactor",
      "gha",
    ]);
  });

  it("throws when neither npx nor corepack can be found", async () => {
    allowExecutables(() => false);

    await expect(runArkwardenCli({ cliArgs: ["gha"] })).rejects.toThrow(
      /could not find npx or corepack on PATH/,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("ignores PATH entries inside the customer workspace and relative entries", async () => {
    const workspace = join(nodeBinDir, "workspace-checkout");
    vi.stubEnv("GITHUB_WORKSPACE", workspace);
    vi.stubEnv("PATH", `${join(workspace, "bin")}${process.platform === "win32" ? ";" : ":"}bin`);
    // every candidate is "accessible" — only the untrusted-path filter can reject
    allowExecutables((path) => path.startsWith(workspace) || !path.includes(nodeBinDir));

    await expect(runArkwardenCli({ cliArgs: ["gha"] })).rejects.toThrow(
      /could not find npx or corepack on PATH/,
    );
  });
});

describe("runArkwardenCli – child PATH", () => {
  it("hands the CLI a PATH without workspace or relative entries", async () => {
    const sep = process.platform === "win32" ? ";" : ":";
    const workspace = join(nodeBinDir, "workspace-checkout");
    const systemBin = join(dirname(nodeBinDir), "system-bin");
    vi.stubEnv("GITHUB_WORKSPACE", workspace);
    vi.stubEnv("PATH", [join(workspace, "bin"), systemBin, "bin", "."].join(sep));

    await runArkwardenCli({ cliArgs: ["gha"] });

    const env = execCall().options.env as NodeJS.ProcessEnv;
    // the child runs tar/npm/docker by bare name with the action's secrets, so
    // a planted binary in the checkout must not be reachable through its PATH
    expect((env.PATH ?? "").split(sep)).toEqual([nodeBinDir, systemBin]);
  });
});

describe("runArkwardenCli – local CLI path", () => {
  it("runs the checked-out cli.ts when ARKWARDEN_FORCE_LOCAL_CLI=1", async () => {
    vi.stubEnv("ARKWARDEN_FORCE_LOCAL_CLI", "1");

    await runArkwardenCli({ cliArgs: ["gha"] });

    const { command, args, options } = execCall();
    expect(command).toBe(process.execPath);
    expect(args).toEqual(["cli.ts", "gha"]);
    expect(String(options.cwd)).toContain("src");
  });

  it("runs locally when the action ref is main on arkwarden-io/arkwarden-refactor", async () => {
    vi.stubEnv("GITHUB_ACTION_REF", "main");
    vi.stubEnv("GITHUB_ACTION_REPOSITORY", "arkwarden-io/arkwarden-refactor");

    await runArkwardenCli({ cliArgs: ["gha"] });

    expect(execCall().command).toBe(process.execPath);
  });

  it("installs action dependencies via corepack pnpm when node_modules is missing", async () => {
    vi.stubEnv("ARKWARDEN_FORCE_LOCAL_CLI", "1");
    vi.mocked(existsSync).mockReturnValue(false);

    await runArkwardenCli({ cliArgs: ["gha"] });

    expect(spawn).toHaveBeenCalledTimes(2);
    const install = execCall(0);
    expect(install.command).toContain("corepack");
    expect(install.args).toEqual(["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"]);
    expect(execCall(1).args).toEqual(["cli.ts", "gha"]);
  });

  it("throws a descriptive error when corepack is required but missing", async () => {
    vi.stubEnv("ARKWARDEN_FORCE_LOCAL_CLI", "1");
    vi.mocked(existsSync).mockReturnValue(false);
    allowExecutables(() => false);

    await expect(runArkwardenCli({ cliArgs: ["gha"] })).rejects.toThrow(
      /could not find corepack on PATH \(needed to install action dependencies via pnpm\)/,
    );
  });
});

function mockProcessExit() {
  return vi.spyOn(process, "exit").mockImplementation(((code?: number | string | null) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
}

describe("runArkwardenCli – child exit propagation", () => {
  let exitSpy: ReturnType<typeof mockProcessExit>;

  beforeEach(() => {
    exitSpy = mockProcessExit();
  });

  it("propagates a numeric child exit status silently", async () => {
    outcomes.push({ status: 3 });

    await expect(runArkwardenCli({ cliArgs: ["gha"] })).rejects.toThrow("process.exit:3");
    expect(exitSpy).toHaveBeenCalledWith(3);
  });

  it("exits 1 when the child was killed by a signal", async () => {
    outcomes.push({ status: null, signal: "SIGTERM" });

    await expect(runArkwardenCli({ cliArgs: ["gha"] })).rejects.toThrow("process.exit:1");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("removes the bootstrap directory even when the child fails", async () => {
    outcomes.push({ status: 3 });

    await expect(runArkwardenCli({ cliArgs: ["gha"] })).rejects.toThrow("process.exit:3");
    expect(rmSync).toHaveBeenCalledWith("/tmp/arkwarden-bootstrap-xyz", {
      recursive: true,
      force: true,
    });
  });

  it("rethrows genuine spawn failures", async () => {
    outcomes.push(new Error("spawn ENOENT"));

    await expect(runArkwardenCli({ cliArgs: ["gha"] })).rejects.toThrow("spawn ENOENT");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("swallows errors and warns when swallowErrors is set", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    outcomes.push(new Error("cleanup blew up"));

    await expect(
      runArkwardenCli({ cliArgs: ["gha"], swallowErrors: true }),
    ).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith("» arkwarden cleanup bootstrap failed: cleanup blew up");
  });
});

describe("runArkwardenCli – cancellation", () => {
  it("does not block, so SIGTERM and SIGINT reach the child while it runs", async () => {
    // the child stays alive until the test lets it exit
    vi.mocked(spawn).mockImplementation((() => {
      const child = new FakeChild();
      children.push(child);
      return child;
    }) as never);
    const termBefore = process.listenerCount("SIGTERM");
    const intBefore = process.listenerCount("SIGINT");

    const run = runArkwardenCli({ cliArgs: ["gha"] });
    await Promise.resolve();
    const child = children[0];
    if (!child) throw new Error("the CLI was not started");

    // the bootstrap listens: a synchronous spawn could not have run this handler
    expect(process.listenerCount("SIGTERM")).toBe(termBefore + 1);
    expect(process.listenerCount("SIGINT")).toBe(intBefore + 1);

    process.emit("SIGTERM");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    process.emit("SIGINT");
    expect(child.kill).toHaveBeenCalledWith("SIGINT");

    // after a cancel the bootstrap keeps waiting, so the child's own handlers can finish
    let settled = false;
    void run.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    child.emit("exit", 0, null);
    await run;
    expect(settled).toBe(true);
    // and it leaves no listener behind
    expect(process.listenerCount("SIGTERM")).toBe(termBefore);
    expect(process.listenerCount("SIGINT")).toBe(intBefore);
  });

  it("passes on the exit status a cancelled child chose", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number | null) => {
      throw new Error(`process.exit:${code}`);
    }) as never);
    vi.mocked(spawn).mockImplementation((() => {
      const child = new FakeChild();
      children.push(child);
      return child;
    }) as never);

    const run = runArkwardenCli({ cliArgs: ["gha"] });
    const assertion = expect(run).rejects.toThrow("process.exit:143");
    await Promise.resolve();
    process.emit("SIGTERM");
    children[0]?.emit("exit", 143, null);

    await assertion;
    expect(exitSpy).toHaveBeenCalledWith(143);
  });
});
