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

import { existsSync, readFileSync } from "node:fs";
import { spawn } from "@infraweaver-io/sandbox/subprocess";
import type { PythonPrepResult } from "#app/prep/types";

const existsSyncMock = vi.mocked(existsSync);
const readFileSyncMock = vi.mocked(readFileSync);
const spawnMock = vi.mocked(spawn);

/** set the pyproject.toml contents the [build-system] gate reads. */
function setPyproject(content: string) {
  readFileSyncMock.mockReturnValue(content);
}

const options: PrepOptions = { ignoreScripts: false, binDir: "/tmp/run/pm-bin" };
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

    expect(pipCalls[0]?.args).toEqual(["install", "--only-binary=:all:", "pipenv"]);
    expect(pipenvCalls[0]?.args).toEqual(["install"]);
    // pipenv runs pip itself, which reads the switch from the environment
    expect(pipenvCalls[0]?.env?.PIP_ONLY_BINARY).toBe(":all:");
    expect(result.packageManager).toBe("pipenv");
    expect(result.dependenciesInstalled).toBe(true);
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
