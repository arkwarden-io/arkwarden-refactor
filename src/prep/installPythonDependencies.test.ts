import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installPythonDependencies } from "#app/prep/installPythonDependencies";
import type { PrepOptions } from "#app/prep/types";

vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => '[build-system]\nrequires = ["setuptools"]\n'),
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

vi.mock("@infraweaver-io/sandbox/subprocess", () => ({
  spawn: vi.fn(),
}));

const runSandboxedMock = vi.hoisted(() => vi.fn());
vi.mock("#app/mcp/shell", () => ({ runSandboxed: runSandboxedMock }));

import { existsSync, readFileSync } from "node:fs";
import { spawn } from "@infraweaver-io/sandbox/subprocess";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";
import { InstallNotRunError } from "#app/prep/treeGuard";
import type { PythonPrepResult } from "#app/prep/types";

const existsSyncMock = vi.mocked(existsSync);
const readFileSyncMock = vi.mocked(readFileSync);
const spawnMock = vi.mocked(spawn);

/** set the pyproject.toml contents the [build-system] gate reads. */
function setPyproject(content: string) {
  readFileSyncMock.mockReturnValue(content);
}

const options: PrepOptions = {
  ignoreScripts: false,
  installIn: "host",
  binDir: "/tmp/run/pm-bin",
};
/** `shell: enabled`: the only setting under which prep may build from source. */
const sourceBuildOptions: PrepOptions = { ...options, allowPythonSourceBuilds: true };

type SpawnArg = Parameters<typeof spawn>[0];

function spawnResult(init: { exitCode?: number; stdout?: string; stderr?: string } = {}) {
  return {
    exitCode: init.exitCode ?? 0,
    stdout: init.stdout ?? "",
    stderr: init.stderr ?? "",
    durationMs: 1,
  };
}

/** make only the given files exist in cwd */
function filesPresent(...names: string[]) {
  const paths = new Set(names.map((name) => join(process.cwd(), name)));
  existsSyncMock.mockImplementation((path) => paths.has(String(path)));
}

/** answer `which <name>` probes by availability; everything else by handler */
function routeSpawn(params: {
  available?: string[];
  handlers?: Record<string, (call: SpawnArg) => ReturnType<typeof spawnResult>>;
}) {
  const available = new Set(params.available ?? []);
  spawnMock.mockImplementation(async (call) => {
    if (call.cmd === "which") {
      return spawnResult({ exitCode: available.has(call.args[0] ?? "") ? 0 : 1 });
    }
    const handler = params.handlers?.[call.cmd];
    if (!handler) throw new Error(`unexpected spawn: ${call.cmd} ${call.args.join(" ")}`);
    return handler(call);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // restore the default installable-pyproject content (a prior test may have
  // overridden it via setPyproject; clearAllMocks doesn't reset implementations).
  setPyproject('[build-system]\nrequires = ["setuptools"]\n');
});

/** run() is typed as the PrepResult union; narrow to the python shape */
async function runPython(opts: PrepOptions): Promise<PythonPrepResult> {
  const result = await installPythonDependencies.run(opts);
  if (result.language !== "python") {
    throw new Error(`expected a python prep result, got ${result.language}`);
  }
  return result;
}

describe("installPythonDependencies.shouldRun", () => {
  it("is false when no python interpreter is available", async () => {
    routeSpawn({ available: [] });
    await expect(installPythonDependencies.shouldRun()).resolves.toBe(false);
    expect(existsSyncMock).not.toHaveBeenCalled();
  });

  it("is false with python but no config file", async () => {
    routeSpawn({ available: ["python3"] });
    filesPresent();
    await expect(installPythonDependencies.shouldRun()).resolves.toBe(false);
  });

  it("is true with a fallback `python` binary and a requirements.txt", async () => {
    routeSpawn({ available: ["python"] });
    filesPresent("requirements.txt");
    await expect(installPythonDependencies.shouldRun()).resolves.toBe(true);
  });

  it("is false when the only config is a tooling-only pyproject.toml (no [build-system])", async () => {
    routeSpawn({ available: ["python3"] });
    filesPresent("pyproject.toml");
    setPyproject('[tool.ruff]\nline-length = 100\n\n[dependency-groups]\ndev = ["mypy"]\n');
    await expect(installPythonDependencies.shouldRun()).resolves.toBe(false);
  });

  it("is true for a pyproject.toml that declares a [build-system]", async () => {
    routeSpawn({ available: ["python3"] });
    filesPresent("pyproject.toml");
    setPyproject('[build-system]\nrequires = ["hatchling"]\n');
    await expect(installPythonDependencies.shouldRun()).resolves.toBe(true);
  });
});

describe("installPythonDependencies.run", () => {
  it("reports an issue when no config file is found", async () => {
    filesPresent();
    const result = await runPython(options);
    expect(result).toEqual({
      language: "python",
      packageManager: "pip",
      configFile: "unknown",
      dependenciesInstalled: false,
      issues: ["no python config file found"],
    });
  });

  it("skips installation entirely when shell is disabled", async () => {
    filesPresent("requirements.txt");
    const result = await runPython({ ...options, ignoreScripts: true });
    expect(result.dependenciesInstalled).toBe(false);
    expect(result.configFile).toBe("requirements.txt");
    expect(result.issues[0]).toContain("can execute arbitrary code");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("installs requirements.txt via pip when pip is available", async () => {
    filesPresent("requirements.txt");
    const pipCalls: SpawnArg[] = [];
    routeSpawn({
      available: ["pip"],
      handlers: {
        pip: (call) => {
          pipCalls.push(call);
          return spawnResult({ stdout: "installed" });
        },
      },
    });

    const result = await runPython(options);

    expect(pipCalls[0]?.args).toEqual(["install", "-r", "requirements.txt", "--only-binary=:all:"]);
    expect(pipCalls[0]?.env?.PIP_ONLY_BINARY).toBe(":all:");
    expect(result).toEqual({
      language: "python",
      packageManager: "pip",
      configFile: "requirements.txt",
      dependenciesInstalled: true,
      issues: [],
    });
  });

  it("prefers requirements.txt over later configs in priority order", async () => {
    filesPresent("requirements.txt", "pyproject.toml", "Pipfile");
    routeSpawn({ available: ["pip"], handlers: { pip: () => spawnResult() } });
    const result = await runPython(options);
    expect(result.configFile).toBe("requirements.txt");
  });

  it("prefers a lockfile over the manifest it locks", async () => {
    // `Pipfile` first would make `pipenv install` re-lock; `pyproject.toml`
    // first would run `pip install .` for a Poetry project
    routeSpawn({
      available: ["pip", "pipenv", "poetry"],
      handlers: { pipenv: () => spawnResult(), poetry: () => spawnResult() },
    });

    filesPresent("Pipfile", "Pipfile.lock");
    expect((await runPython(options)).configFile).toBe("Pipfile.lock");

    filesPresent("pyproject.toml", "poetry.lock");
    expect((await runPython(options)).configFile).toBe("poetry.lock");
  });

  it("skips a tooling-only pyproject.toml and falls through to Pipfile", async () => {
    // pyproject has higher priority than Pipfile, but without a [build-system]
    // it must not drive `pip install .` — the lower-priority Pipfile wins.
    filesPresent("pyproject.toml", "Pipfile");
    setPyproject("[tool.mypy]\nstrict = true\n");
    routeSpawn({ available: ["pipenv"], handlers: { pipenv: () => spawnResult() } });
    const result = await runPython(options);
    expect(result.configFile).toBe("Pipfile");
    expect(result.packageManager).toBe("pipenv");
  });

  it("reports no-config when the only file is a non-installable pyproject.toml", async () => {
    filesPresent("pyproject.toml");
    setPyproject("[tool.ruff]\nline-length = 100\n");
    const result = await runPython(options);
    expect(result.configFile).toBe("unknown");
    expect(result.dependenciesInstalled).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("installs a missing tool (pipenv) before running its install command", async () => {
    filesPresent("Pipfile");
    const pipCalls: SpawnArg[] = [];
    const pipenvCalls: SpawnArg[] = [];
    routeSpawn({
      available: [],
      handlers: {
        pip: (call) => {
          pipCalls.push(call);
          return spawnResult();
        },
        pipenv: (call) => {
          pipenvCalls.push(call);
          return spawnResult();
        },
      },
    });

    const result = await runPython(options);

    expect(pipCalls[0]?.args).toEqual(["install", "--isolated", "--only-binary=:all:", "pipenv"]);
    expect(pipenvCalls[0]?.args).toEqual(["install"]);
    // pipenv runs pip itself, which reads the switch from the environment
    expect(pipenvCalls[0]?.env?.PIP_ONLY_BINARY).toBe(":all:");
    expect(result.packageManager).toBe("pipenv");
    expect(result.dependenciesInstalled).toBe(true);
  });

  it("runs the install itself in the sandbox, with a scrubbed environment, when asked to", async () => {
    filesPresent("requirements.txt");
    const hostCalls: SpawnArg[] = [];
    routeSpawn({
      available: ["pip"],
      handlers: {
        pip: (call) => {
          hostCalls.push(call);
          return spawnResult();
        },
      },
    });
    runSandboxedMock.mockResolvedValue({ output: "installed", exitCode: 0, timedOut: false });

    const result = await runPython({ ...options, installIn: "sandbox" });

    expect(hostCalls).toHaveLength(0);
    expect(runSandboxedMock).toHaveBeenCalledTimes(1);
    const call = runSandboxedMock.mock.calls[0]?.[0];
    expect(call.command).toBe("'pip' 'install' '-r' 'requirements.txt' '--only-binary=:all:'");
    expect(call.env.PIP_ONLY_BINARY).toBe(":all:");
    expect(call.cwd).toBe(process.cwd());
    expect(result.dependenciesInstalled).toBe(true);
  });

  it("reports a sandboxed install that failed, with its output", async () => {
    filesPresent("requirements.txt");
    routeSpawn({ available: ["pip"] });
    runSandboxedMock.mockResolvedValue({ output: "boom", exitCode: 2, timedOut: false });
    const result = await runPython({ ...options, installIn: "sandbox" });
    expect(result.dependenciesInstalled).toBe(false);
    expect(result.issues).toEqual(["boom"]);
  });

  it("gives the which probe and the tool installer explicit bounds", async () => {
    filesPresent("Pipfile");
    const calls: SpawnArg[] = [];
    spawnMock.mockImplementation(async (call) => {
      calls.push(call);
      return spawnResult({ exitCode: call.cmd === "which" ? 1 : 0 });
    });

    await runPython(options);

    const probe = calls.find((c) => c.cmd === "which");
    const toolInstall = calls.find((c) => c.cmd === "pip");
    expect(probe?.timeout).toBe(30_000);
    expect(probe?.activityTimeout).toBe(0);
    expect(toolInstall?.timeout).toBe(15 * 60_000);
    expect(toolInstall?.activityTimeout).toBe(0);
  });

  it("does not attempt to install pip itself when missing", async () => {
    filesPresent("setup.py");
    const pipCalls: SpawnArg[] = [];
    routeSpawn({
      available: [],
      handlers: {
        pip: (call) => {
          pipCalls.push(call);
          return spawnResult();
        },
      },
    });

    const result = await runPython(sourceBuildOptions);

    // only the editable install ran — no `pip install pip` bootstrap
    expect(pipCalls).toHaveLength(1);
    expect(pipCalls[0]?.args).toEqual(["install", "-e", "."]);
    expect(pipCalls[0]?.env?.PIP_ONLY_BINARY).toBeUndefined();
    expect(result.dependenciesInstalled).toBe(true);
  });

  it("builds nothing from source unless the shell is enabled", async () => {
    // `pip install .` and `pip install -e .` run the repository's own build
    // backend / setup.py, outside the sandbox
    for (const file of ["setup.py", "pyproject.toml"]) {
      filesPresent(file);
      routeSpawn({ available: ["pip"], handlers: { pip: () => spawnResult() } });
      spawnMock.mockClear();
      const result = await runPython(options);
      expect(result.dependenciesInstalled).toBe(false);
      expect(result.configFile).toBe(file);
      expect(result.issues[0]).toContain("builds the repository's own project");
      expect(spawnMock).not.toHaveBeenCalled();
    }
  });

  it("installs a poetry lockfile without the root project and wheels only", async () => {
    filesPresent("poetry.lock");
    const poetryCalls: SpawnArg[] = [];
    routeSpawn({
      available: ["pip", "poetry"],
      handlers: {
        poetry: (call) => {
          poetryCalls.push(call);
          return spawnResult();
        },
      },
    });

    await runPython(options);
    expect(poetryCalls[0]?.args).toEqual(["install", "--no-interaction", "--no-root"]);
    expect(poetryCalls[0]?.env?.POETRY_INSTALLER_ONLY_BINARY).toBe(":all:");

    poetryCalls.length = 0;
    await runPython(sourceBuildOptions);
    expect(poetryCalls[0]?.args).toEqual(["install", "--no-interaction"]);
  });

  it("surfaces tool installation failures as issues", async () => {
    filesPresent("poetry.lock");
    routeSpawn({
      available: [],
      handlers: {
        pip: (call) => {
          // exercise the stderr-forwarding callback
          call.onStderr?.("");
          return spawnResult({ exitCode: 1, stderr: "no network" });
        },
      },
    });

    const result = await runPython(options);

    expect(result).toEqual({
      language: "python",
      packageManager: "poetry",
      configFile: "poetry.lock",
      dependenciesInstalled: false,
      issues: ["no network"],
    });
  });

  it("falls back to a generic message when tool install fails silently", async () => {
    filesPresent("Pipfile.lock");
    routeSpawn({
      available: [],
      handlers: {
        pip: () => spawnResult({ exitCode: 1 }),
      },
    });

    const result = await runPython(options);

    expect(result.issues).toEqual(["failed to install pipenv"]);
  });

  it("reports install command failures with combined output", async () => {
    filesPresent("pyproject.toml");
    routeSpawn({
      available: ["pip"],
      handlers: {
        pip: () => spawnResult({ exitCode: 2, stdout: "resolving...", stderr: "conflict" }),
      },
    });

    const result = await runPython(sourceBuildOptions);

    expect(result.dependenciesInstalled).toBe(false);
    expect(result.issues).toEqual(["resolving...\nconflict"]);
  });

  it("reports the exit code when a failing install produces no output", async () => {
    filesPresent("pyproject.toml");
    routeSpawn({
      available: ["pip"],
      handlers: {
        pip: () => spawnResult({ exitCode: 3 }),
      },
    });

    const result = await runPython(sourceBuildOptions);

    expect(result.issues).toEqual(["pip exited with code 3"]);
  });
});

describe("provisioning pipenv and poetry", () => {
  const provisionDir = "/tmp/run";

  it.each([
    ["Pipfile", "pipenv"],
    ["poetry.lock", "poetry"],
  ])("runs pip for %s from outside the repository with no pip config", async (file, tool) => {
    filesPresent(file);
    const pipCalls: SpawnArg[] = [];
    routeSpawn({
      available: [],
      handlers: {
        pip: (call) => {
          pipCalls.push(call);
          return spawnResult();
        },
        [tool]: () => spawnResult(),
      },
    });

    await runPython(options);

    expect(pipCalls).toHaveLength(1);
    const call = pipCalls[0];
    // the directory above the shim dir: the run's temp directory, never the repository
    expect(call?.cwd).toBe(provisionDir);
    expect(call?.cwd).not.toBe(process.cwd());
    // wheels only, on the command line, and no pip config of any kind
    expect(call?.args).toEqual(["install", "--isolated", "--only-binary=:all:", tool]);
    expect(call?.env?.PIP_CONFIG_FILE).toBe("/dev/null");
    expect(call?.env?.PIP_ISOLATED).toBe("1");
    expect(call?.env?.PIP_ONLY_BINARY).toBe(":all:");
    // nothing else of the runner's environment (tokens, PYTHONPATH, PIP_INDEX_URL) is passed
    expect(Object.keys(call?.env ?? {}).sort()).toEqual(
      [
        "HOME",
        "PATH",
        "PIP_CONFIG_FILE",
        "PIP_ISOLATED",
        "PIP_ONLY_BINARY",
        "POETRY_INSTALLER_ONLY_BINARY",
      ].sort(),
    );
    // bounded like every other install command
    expect(call?.timeout).toBeGreaterThan(0);
  });

  it("probes for the tool from outside the repository too", async () => {
    filesPresent("Pipfile");
    routeSpawn({ available: ["pipenv"], handlers: { pipenv: () => spawnResult() } });

    await runPython(options);

    const probes = spawnMock.mock.calls.filter(([call]) => call.args[0] === "pipenv");
    expect(probes[0]?.[0].cwd).toBe(provisionDir);
  });
});

describe("a tree that became untrusted after the plan", () => {
  it("does not start the tool install", async () => {
    filesPresent("Pipfile");
    routeSpawn({ available: [], handlers: { pip: () => spawnResult() } });
    markTreeUntrusted("pull request #2 comes from a fork");
    try {
      await expect(runPython(options)).rejects.toThrow(InstallNotRunError);
      // only the availability probes ran: no `pip install pipenv`
      expect(spawnMock.mock.calls.every(([call]) => call.cmd === "which")).toBe(true);
    } finally {
      resetTreeTrust();
    }
  });

  it("does not start the tool install when the tree turns untrusted between probe and install", async () => {
    filesPresent("Pipfile");
    routeSpawn({ available: [], handlers: { pip: () => spawnResult() } });
    const baseline = spawnMock.getMockImplementation();
    spawnMock.mockImplementation(async (call) => {
      const result = await baseline?.(call);
      if (call.cmd === "which" && call.args[0] === "pipenv") {
        markTreeUntrusted("pull request #2 comes from a fork");
      }
      return result as Awaited<ReturnType<typeof spawn>>;
    });
    try {
      await expect(runPython(options)).rejects.toThrow(InstallNotRunError);
      expect(spawnMock.mock.calls.some(([call]) => call.cmd === "pip")).toBe(false);
    } finally {
      resetTreeTrust();
    }
  });
});
