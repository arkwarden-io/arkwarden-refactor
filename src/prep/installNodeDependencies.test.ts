import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installNodeDependencies } from "#app/prep/installNodeDependencies";
import type { PrepOptions } from "#app/prep/types";

vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => false),
}));

vi.mock("package-manager-detector", () => ({
  detect: vi.fn(async () => null),
}));

vi.mock("package-manager-detector/commands", () => ({
  resolveCommand: vi.fn(),
}));

vi.mock("#app/utils/cli", () => ({
  log: {
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    startGroup: vi.fn(),
    endGroup: vi.fn(),
  },
}));

vi.mock("#app/utils/setup/packageManager", () => ({
  ensurePackageManager: vi.fn(async () => false),
  resolvePackageManagerSpec: vi.fn(async () => null),
  provisioningCwd: (binDir: string) => binDir.replace(/\/[^/]+$/, ""),
}));

vi.mock("#app/prep/yarnVersion", () => ({
  isYarnBerry: vi.fn((): boolean => false),
}));

const runSandboxedMock = vi.hoisted(() => vi.fn());
vi.mock("#app/mcp/shell", () => ({ runSandboxed: runSandboxedMock }));

vi.mock("@infraweaver-io/sandbox/subprocess", () => ({
  spawn: vi.fn(),
}));

import { existsSync } from "node:fs";
import { spawn } from "@infraweaver-io/sandbox/subprocess";
import { detect } from "package-manager-detector";
import { resolveCommand } from "package-manager-detector/commands";
import { isYarnBerry } from "#app/prep/yarnVersion";
import { ensurePackageManager, resolvePackageManagerSpec } from "#app/utils/setup/packageManager";

const existsSyncMock = vi.mocked(existsSync);
const detectMock = vi.mocked(detect);
const resolveCommandMock = vi.mocked(resolveCommand);
const ensurePackageManagerMock = vi.mocked(ensurePackageManager);
const resolveSpecMock = vi.mocked(resolvePackageManagerSpec);
const spawnMock = vi.mocked(spawn);
const isYarnBerryMock = vi.mocked(isYarnBerry);

const options: PrepOptions = {
  ignoreScripts: false,
  installIn: "host",
  binDir: "/tmp/run/pm-bin",
};

type SpawnArg = Parameters<typeof spawn>[0];

function spawnResult(init: { exitCode?: number; stdout?: string; stderr?: string } = {}) {
  return {
    exitCode: init.exitCode ?? 0,
    stdout: init.stdout ?? "",
    stderr: init.stderr ?? "",
    durationMs: 1,
  };
}

/** route spawn calls by command so test setup reads as a behavior table */
function routeSpawn(handlers: Record<string, (call: SpawnArg) => ReturnType<typeof spawnResult>>) {
  spawnMock.mockImplementation(async (call) => {
    const handler = handlers[call.cmd];
    if (!handler) throw new Error(`unexpected spawn: ${call.cmd} ${call.args.join(" ")}`);
    return handler(call);
  });
}

function whichAvailable(available: boolean) {
  return () => spawnResult({ exitCode: available ? 0 : 1 });
}

function declaredSpec(overrides: Partial<{ name: string; version: string }> = {}) {
  return {
    name: "pnpm",
    version: "11.1.1",
    concrete: true,
    source: "packageManager",
    ...overrides,
  } as NonNullable<Awaited<ReturnType<typeof resolvePackageManagerSpec>>>;
}

beforeEach(() => {
  vi.clearAllMocks();
  detectMock.mockResolvedValue(null);
  resolveSpecMock.mockResolvedValue(null);
  ensurePackageManagerMock.mockResolvedValue(false);
  isYarnBerryMock.mockReturnValue(false);
});

describe("installNodeDependencies.shouldRun", () => {
  it("runs only when package.json exists in cwd", () => {
    existsSyncMock.mockReturnValueOnce(true);
    expect(installNodeDependencies.shouldRun()).toBe(true);
    existsSyncMock.mockReturnValueOnce(false);
    expect(installNodeDependencies.shouldRun()).toBe(false);
  });
});

describe("installNodeDependencies.run", () => {
  it("skips install when no lockfile is detected (default npm path)", async () => {
    routeSpawn({ which: whichAvailable(true) });

    const result = await installNodeDependencies.run(options);

    expect(result).toEqual({
      language: "node",
      packageManager: "npm",
      dependenciesInstalled: false,
      issues: [],
    });
    // only the availability probe ran — no installer
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("fails fast when the manager is missing and shell is disabled", async () => {
    detectMock.mockResolvedValue({ name: "pnpm", agent: "pnpm" });
    routeSpawn({ which: whichAvailable(false) });

    const result = await installNodeDependencies.run({
      ...options,
      ignoreScripts: true,
    });

    expect(result.dependenciesInstalled).toBe(false);
    expect(result.issues[0]).toContain("cannot be installed when shell is disabled");
  });

  it("provisions a declared manager via corepack and runs the frozen install", async () => {
    resolveSpecMock.mockResolvedValue(declaredSpec());
    detectMock.mockResolvedValue({ name: "pnpm", agent: "pnpm" });
    ensurePackageManagerMock.mockResolvedValue(true);
    resolveCommandMock.mockReturnValue({
      command: "pnpm",
      args: ["install", "--frozen-lockfile"],
    });
    routeSpawn({
      which: whichAvailable(false),
      pnpm: () => spawnResult({ stdout: "done" }),
    });

    const result = await installNodeDependencies.run(options);

    expect(ensurePackageManagerMock).toHaveBeenCalledWith({
      spec: declaredSpec(),
      binDir: options.binDir,
      run: expect.any(Function),
    });
    expect(result).toEqual({
      language: "node",
      packageManager: "pnpm",
      dependenciesInstalled: true,
      issues: [],
    });
  });

  it("re-pins an already-available declared manager before installing", async () => {
    resolveSpecMock.mockResolvedValue(declaredSpec());
    detectMock.mockResolvedValue({ name: "pnpm", agent: "pnpm" });
    resolveCommandMock.mockReturnValue({
      command: "pnpm",
      args: ["install", "--frozen-lockfile"],
    });
    routeSpawn({
      which: whichAvailable(true),
      pnpm: () => spawnResult(),
    });

    const result = await installNodeDependencies.run(options);

    expect(ensurePackageManagerMock).toHaveBeenCalledTimes(1);
    expect(result.dependenciesInstalled).toBe(true);
  });

  it("falls back to npm install -g when corepack cannot provision", async () => {
    resolveSpecMock.mockResolvedValue(declaredSpec({ name: "bun", version: "1.3.0" }));
    detectMock.mockResolvedValue({ name: "bun", agent: "bun" });
    ensurePackageManagerMock.mockResolvedValue(false);
    resolveCommandMock.mockReturnValue({
      command: "bun",
      args: ["install", "--frozen-lockfile"],
    });
    const npmCalls: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(false),
      npm: (call) => {
        npmCalls.push(call);
        return spawnResult();
      },
      bun: () => spawnResult(),
    });

    const result = await installNodeDependencies.run(options);

    // no lifecycle scripts, started outside the repository with no user or global npm config
    expect(npmCalls[0]?.args).toEqual(["install", "-g", "--ignore-scripts", "bun@1.3.0"]);
    expect(npmCalls[0]?.cwd).toBe("/tmp/run");
    expect(npmCalls[0]?.env).toMatchObject({
      NPM_CONFIG_USERCONFIG: "/dev/null",
      NPM_CONFIG_GLOBALCONFIG: "/dev/null",
      NPM_CONFIG_IGNORE_SCRIPTS: "true",
    });
    expect(result.dependenciesInstalled).toBe(true);
  });

  it("surfaces fallback installer failures as issues", async () => {
    detectMock.mockResolvedValue({ name: "yarn", agent: "yarn" });
    routeSpawn({
      which: whichAvailable(false),
      npm: () => spawnResult({ exitCode: 1, stderr: "registry down" }),
    });

    const result = await installNodeDependencies.run(options);

    expect(result).toEqual({
      language: "node",
      packageManager: "yarn",
      dependenciesInstalled: false,
      issues: ["registry down"],
    });
  });

  it("REFUSES to install deno by piping a remote script into a shell", async () => {
    detectMock.mockResolvedValue({ name: "deno", agent: "deno" });
    resolveCommandMock.mockReturnValue({
      command: "deno",
      args: ["install", "--frozen"],
    });
    const shCalls: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(false),
      sh: (call) => {
        shCalls.push(call);
        return spawnResult();
      },
      deno: () => spawnResult(),
    });

    const result = await installNodeDependencies.run(options);

    // the point of the control: no shell is spawned at all
    expect(shCalls).toHaveLength(0);
    expect(result.issues?.[0]).toMatch(/refusing to install deno by piping a remote script/);
    expect(result.issues?.[0]).toMatch(/INFRAWEAVER_ALLOW_REMOTE_INSTALL_SCRIPT/);
  });

  it("installs deno via curl and prepends its bin dir to PATH when explicitly opted in", async () => {
    const originalPath = process.env.PATH;
    const originalHome = process.env.HOME;
    vi.stubEnv("HOME", "/home/runner");
    vi.stubEnv("PATH", "/usr/bin");
    vi.stubEnv("INFRAWEAVER_ALLOW_REMOTE_INSTALL_SCRIPT", "true");
    try {
      detectMock.mockResolvedValue({ name: "deno", agent: "deno" });
      resolveCommandMock.mockReturnValue({
        command: "deno",
        args: ["install", "--frozen"],
      });
      const shCalls: SpawnArg[] = [];
      routeSpawn({
        which: whichAvailable(false),
        sh: (call) => {
          shCalls.push(call);
          return spawnResult();
        },
        deno: () => spawnResult(),
      });

      const result = await installNodeDependencies.run(options);

      expect(shCalls[0]?.args).toEqual(["-c", "curl -fsSL https://deno.land/install.sh | sh"]);
      const denoBin = join("/home/runner", ".deno", "bin");
      expect(process.env.PATH?.startsWith(`${denoBin}:`)).toBe(true);
      expect(result.dependenciesInstalled).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      process.env.PATH = originalPath;
      process.env.HOME = originalHome;
    }
  });

  it("reports an issue when no frozen-install command exists for the agent", async () => {
    detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
    resolveCommandMock.mockReturnValue(null);
    routeSpawn({ which: whichAvailable(true) });

    const result = await installNodeDependencies.run(options);

    expect(result.issues).toEqual(["no frozen-install command available for npm"]);
  });

  it("appends --ignore-scripts when shell is disabled", async () => {
    detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
    resolveCommandMock.mockReturnValue({ command: "npm", args: ["ci"] });
    const npmCalls: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(true),
      npm: (call) => {
        npmCalls.push(call);
        return spawnResult();
      },
    });

    const result = await installNodeDependencies.run({
      ...options,
      ignoreScripts: true,
    });

    expect(npmCalls[0]?.args).toEqual(["ci", "--ignore-scripts"]);
    expect(result.dependenciesInstalled).toBe(true);
  });

  it("appends --ignore-scripts unless the shell is fully enabled", async () => {
    detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
    resolveCommandMock.mockReturnValue({ command: "npm", args: ["ci"] });
    const npmCalls: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(true),
      npm: (call) => {
        npmCalls.push(call);
        return spawnResult();
      },
    });

    await installNodeDependencies.run({ ...options, ignoreNodeScripts: true });

    expect(npmCalls[0]?.args).toEqual(["ci", "--ignore-scripts"]);
  });

  describe("keeping repository code out of the install", () => {
    const installWith = async (
      manager: "npm" | "pnpm" | "yarn" | "bun" | "deno",
      opts: Partial<PrepOptions> = { ignoreNodeScripts: true },
      frozen: string[] = ["install", "--frozen-lockfile"],
    ) => {
      detectMock.mockResolvedValue({ name: manager, agent: manager });
      resolveCommandMock.mockReturnValue({ command: manager, args: [...frozen] });
      const calls: SpawnArg[] = [];
      routeSpawn({
        which: whichAvailable(true),
        [manager]: (call) => {
          calls.push(call);
          return spawnResult();
        },
      });
      const result = await installNodeDependencies.run({ ...options, ...opts });
      return { calls, result };
    };

    it("ignores the repository's .pnpmfile.cjs as well as its scripts", async () => {
      const { calls } = await installWith("pnpm");
      expect(calls[0]?.args).toEqual([
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
      ]);
    });

    it("keeps the pnpmfile when the shell is enabled", async () => {
      const { calls } = await installWith("pnpm", {});
      expect(calls[0]?.args).toEqual(["install", "--frozen-lockfile"]);
    });

    it("gives Yarn 1 --ignore-scripts and the scripts switch in the environment", async () => {
      const { calls } = await installWith("yarn");
      expect(calls[0]?.args).toEqual(["install", "--frozen-lockfile", "--ignore-scripts"]);
      expect(calls[0]?.env?.YARN_ENABLE_SCRIPTS).toBe("0");
    });

    it("installs Yarn 2+ with --immutable, --mode=skip-build and enableScripts off, and no --ignore-scripts flag", async () => {
      isYarnBerryMock.mockReturnValue(true);
      const { calls, result } = await installWith("yarn", { ignoreNodeScripts: true }, [
        "install",
        "--immutable",
      ]);
      expect(resolveCommandMock).toHaveBeenCalledWith("yarn@berry", "frozen", []);
      expect(calls[0]?.args).toEqual(["install", "--immutable", "--mode=skip-build"]);
      expect(calls[0]?.env?.YARN_ENABLE_SCRIPTS).toBe("0");
      expect(result.dependenciesInstalled).toBe(true);
    });

    it("does not touch Yarn's scripts setting when the shell is enabled", async () => {
      const { calls } = await installWith("yarn", {});
      expect(calls[0]?.args).toEqual(["install", "--frozen-lockfile"]);
      expect(calls[0]?.env?.YARN_ENABLE_SCRIPTS).toBeUndefined();
    });

    it("runs the install in the sandbox, not on the host, when asked to", async () => {
      detectMock.mockResolvedValue({ name: "pnpm", agent: "pnpm" });
      resolveCommandMock.mockReturnValue({
        command: "pnpm",
        args: ["install", "--frozen-lockfile"],
      });
      const hostCalls: SpawnArg[] = [];
      routeSpawn({
        which: whichAvailable(true),
        pnpm: (call) => {
          hostCalls.push(call);
          return spawnResult();
        },
      });
      runSandboxedMock.mockResolvedValue({ output: "Done", exitCode: 0, timedOut: false });

      const result = await installNodeDependencies.run({
        ...options,
        installIn: "sandbox",
        ignoreNodeScripts: true,
      });

      expect(hostCalls).toHaveLength(0);
      expect(runSandboxedMock).toHaveBeenCalledTimes(1);
      const call = runSandboxedMock.mock.calls[0]?.[0];
      expect(call.command).toBe(
        "'pnpm' 'install' '--frozen-lockfile' '--ignore-scripts' '--ignore-pnpmfile'",
      );
      expect(call.timeout).toBe(15 * 60_000);
      expect(call.cwd).toBe(process.cwd());
      expect(result.dependenciesInstalled).toBe(true);
    });

    it("reports a sandboxed install that timed out or failed to start as a failure", async () => {
      detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
      resolveCommandMock.mockReturnValue({ command: "npm", args: ["ci"] });
      routeSpawn({ which: whichAvailable(true) });
      runSandboxedMock.mockResolvedValue({ output: "[timed out]", exitCode: 124, timedOut: true });
      const result = await installNodeDependencies.run({ ...options, installIn: "sandbox" });
      expect(result.dependenciesInstalled).toBe(false);
      expect(result.issues[0]).toContain("failed");

      runSandboxedMock.mockResolvedValue({
        output: "",
        exitCode: -1,
        timedOut: false,
        spawnError: "spawn sudo ENOENT",
      });
      const second = await installNodeDependencies.run({ ...options, installIn: "sandbox" });
      expect(second.dependenciesInstalled).toBe(false);
      expect(second.issues[0]).toContain("ENOENT");
    });

    it("passes no scripts flag to deno, which runs none unless allowed", async () => {
      const { calls } = await installWith("deno", { ignoreNodeScripts: true }, ["install"]);
      expect(calls[0]?.args).toEqual(["install"]);
    });
  });

  it("bounds the install overall and does not kill it for being quiet", async () => {
    detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
    resolveCommandMock.mockReturnValue({ command: "npm", args: ["ci"] });
    const npmCalls: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(true),
      npm: (call) => {
        npmCalls.push(call);
        return spawnResult();
      },
    });

    await installNodeDependencies.run(options);

    expect(npmCalls[0]?.timeout).toBe(15 * 60_000);
    expect(npmCalls[0]?.activityTimeout).toBe(0);
  });

  it("gives the which probe and the fallback installer explicit bounds too", async () => {
    resolveSpecMock.mockResolvedValue(declaredSpec({ name: "bun", version: "1.3.0" }));
    detectMock.mockResolvedValue({ name: "bun", agent: "bun" });
    ensurePackageManagerMock.mockResolvedValue(false);
    resolveCommandMock.mockReturnValue({ command: "bun", args: ["install", "--frozen-lockfile"] });
    const calls: SpawnArg[] = [];
    routeSpawn({
      which: (call) => {
        calls.push(call);
        return spawnResult({ exitCode: 1 });
      },
      npm: (call) => {
        calls.push(call);
        return spawnResult();
      },
      bun: () => spawnResult(),
    });

    await installNodeDependencies.run(options);

    const probe = calls.find((c) => c.cmd === "which");
    const installer = calls.find((c) => c.cmd === "npm");
    expect(probe?.timeout).toBe(30_000);
    expect(probe?.activityTimeout).toBe(0);
    expect(installer?.timeout).toBe(15 * 60_000);
    expect(installer?.activityTimeout).toBe(0);
  });

  it("returns the command output as an issue when the install fails", async () => {
    detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
    resolveCommandMock.mockReturnValue({ command: "npm", args: ["ci"] });
    routeSpawn({
      which: whichAvailable(true),
      npm: () =>
        spawnResult({
          exitCode: 1,
          stdout: "npm ERR!",
          stderr: "lockfile out of sync",
        }),
    });

    const result = await installNodeDependencies.run(options);

    expect(result.dependenciesInstalled).toBe(false);
    expect(result.issues[0]).toContain("`npm ci` failed:");
    expect(result.issues[0]).toContain("npm ERR!");
    expect(result.issues[0]).toContain("lockfile out of sync");
  });

  it("reports the exit code when a failing install produces no output", async () => {
    detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
    resolveCommandMock.mockReturnValue({ command: "npm", args: ["ci"] });
    routeSpawn({
      which: whichAvailable(true),
      npm: () => spawnResult({ exitCode: 7 }),
    });

    const result = await installNodeDependencies.run(options);

    expect(result.issues[0]).toContain("exited with code 7");
  });
});

describe("package manager provisioning stays out of the repository", () => {
  const bunDeclared = (version: string) => declaredSpec({ name: "bun", version });

  function bunInstall() {
    detectMock.mockResolvedValue({ name: "bun", agent: "bun" });
    resolveCommandMock.mockReturnValue({ command: "bun", args: ["install", "--frozen-lockfile"] });
  }

  it.each([
    ["a range", "^1.3.0"],
    ["a git URL", "github:evil/bun"],
    ["a path", "file:../x"],
    ["a tag", "latest"],
    ["trailing text", "1.3.0 --registry=https://evil"],
  ])("does not pass %s from package.json to npm install -g", async (_label, version) => {
    resolveSpecMock.mockResolvedValue(bunDeclared(version));
    bunInstall();
    const npmCalls: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(false),
      npm: (call) => {
        npmCalls.push(call);
        return spawnResult();
      },
      bun: () => spawnResult(),
    });

    await installNodeDependencies.run(options);

    expect(ensurePackageManagerMock).not.toHaveBeenCalled();
    expect(npmCalls[0]?.args).toEqual(["install", "-g", "--ignore-scripts", "bun"]);
  });

  it("accepts a plain semver, prerelease included", async () => {
    resolveSpecMock.mockResolvedValue(bunDeclared("1.3.0-rc.1"));
    bunInstall();
    ensurePackageManagerMock.mockResolvedValue(false);
    const npmCalls: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(false),
      npm: (call) => {
        npmCalls.push(call);
        return spawnResult();
      },
      bun: () => spawnResult(),
    });

    await installNodeDependencies.run(options);

    expect(npmCalls[0]?.args).toEqual(["install", "-g", "--ignore-scripts", "bun@1.3.0-rc.1"]);
  });

  it("never provisions a manager name it does not know", async () => {
    resolveSpecMock.mockResolvedValue(declaredSpec({ name: "evil", version: "1.0.0" }));
    detectMock.mockResolvedValue({ name: "npm", agent: "npm" });
    resolveCommandMock.mockReturnValue({ command: "npm", args: ["ci"] });
    routeSpawn({ which: whichAvailable(true), npm: () => spawnResult() });

    const result = await installNodeDependencies.run(options);

    expect(ensurePackageManagerMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ packageManager: "npm", dependenciesInstalled: true });
  });

  it("runs the corepack and version probes through the install runner, from outside the repository", async () => {
    resolveSpecMock.mockResolvedValue(declaredSpec());
    detectMock.mockResolvedValue({ name: "pnpm", agent: "pnpm" });
    resolveCommandMock.mockReturnValue({ command: "pnpm", args: ["install", "--frozen-lockfile"] });
    ensurePackageManagerMock.mockImplementation(async ({ run }) => {
      await run?.({
        cmd: "pnpm",
        args: ["--version"],
        env: { PATH: "/usr/bin", UNSET: undefined },
      });
      return true;
    });
    const probes: SpawnArg[] = [];
    routeSpawn({
      which: whichAvailable(true),
      pnpm: (call) => {
        if (call.args[0] === "--version") probes.push(call);
        return spawnResult();
      },
    });

    await installNodeDependencies.run(options);

    expect(probes).toHaveLength(1);
    expect(probes[0]?.cwd).toBe("/tmp/run");
    expect(probes[0]?.env).toEqual({ PATH: "/usr/bin" });
  });

  it("checks that a manager is on PATH from outside the repository too", async () => {
    routeSpawn({ which: whichAvailable(true) });
    await installNodeDependencies.run(options);
    expect(spawnMock.mock.calls[0]?.[0].cwd).toBe("/tmp/run");
  });

  describe("in the sandbox", () => {
    const sandboxOptions: PrepOptions = { ...options, installIn: "sandbox" };

    it("reports not run when the manager is missing, without provisioning it on the host", async () => {
      resolveSpecMock.mockResolvedValue(declaredSpec());
      detectMock.mockResolvedValue({ name: "pnpm", agent: "pnpm" });
      routeSpawn({ which: whichAvailable(false) });

      const result = await installNodeDependencies.run(sandboxOptions);

      expect(result.dependenciesInstalled).toBe(false);
      expect(result.issues[0]).toMatch(/^not run: .*pnpm is not installed on the runner/);
      expect(ensurePackageManagerMock).not.toHaveBeenCalled();
      // only the availability probe ran: no npm, no corepack
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(runSandboxedMock).not.toHaveBeenCalled();
    });

    it("does not re-pin a manager that is already on PATH", async () => {
      resolveSpecMock.mockResolvedValue(declaredSpec());
      detectMock.mockResolvedValue({ name: "pnpm", agent: "pnpm" });
      resolveCommandMock.mockReturnValue({
        command: "pnpm",
        args: ["install", "--frozen-lockfile"],
      });
      routeSpawn({ which: whichAvailable(true) });
      runSandboxedMock.mockResolvedValue({ output: "", exitCode: 0, timedOut: false });

      const result = await installNodeDependencies.run(sandboxOptions);

      expect(ensurePackageManagerMock).not.toHaveBeenCalled();
      expect(result.dependenciesInstalled).toBe(true);
      expect(runSandboxedMock).toHaveBeenCalledTimes(1);
    });
  });
});
