import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "@infraweaver-io/sandbox/subprocess";
import { runInstall } from "#app/prep/runInstall";
import {
  PROBE_TIMEOUT_MS,
  type PrepDefinition,
  type PrepOptions,
  type PythonPackageManager,
  type PythonPrepResult,
} from "#app/prep/types";
import { log } from "#app/utils/cli";
import { runnerEnv } from "#app/utils/processEnv";
import { provisioningCwd } from "#app/utils/setup/packageManager";

interface PythonConfig {
  file: string;
  tool: PythonPackageManager;
  // non-empty: the first element is the executable, the rest are args
  installCmd: [string, ...string[]];
  /** args added when source builds are not allowed, so the tool installs wheels only. */
  wheelOnlyArgs?: string[];
  /** the install builds the repository's own project (its build backend / setup.py
   *  runs), which a wheels-only install cannot do. */
  buildsLocalProject?: boolean;
}

/**
 * pip's own switch for "never run a sdist's setup.py": `--only-binary=:all:`, read
 * from the environment so pipenv and any pip a tool shells out to obey it too.
 */
const PIP_WHEELS_ONLY_ENV = { PIP_ONLY_BINARY: ":all:" } as const;

/** Poetry's equivalent setting (`installer.only-binary`), as the env var it reads. */
const POETRY_WHEELS_ONLY_ENV = { POETRY_INSTALLER_ONLY_BINARY: ":all:" } as const;

function wheelsOnlyEnv(): Record<string, string> {
  return { ...PIP_WHEELS_ONLY_ENV, ...POETRY_WHEELS_ONLY_ENV };
}

// python dependency file patterns in priority order. A lockfile comes before the
// manifest it locks: `Pipfile` first would make `pipenv install` re-lock, and
// `pyproject.toml` first would run `pip install .` for a Poetry project.
const PYTHON_CONFIGS: PythonConfig[] = [
  {
    file: "requirements.txt",
    tool: "pip",
    installCmd: ["pip", "install", "-r", "requirements.txt"],
    wheelOnlyArgs: ["--only-binary=:all:"],
  },
  {
    file: "poetry.lock",
    tool: "poetry",
    installCmd: ["poetry", "install", "--no-interaction"],
    // `--no-root`: installing the root project runs the repository's own build
    wheelOnlyArgs: ["--no-root"],
  },
  {
    file: "Pipfile.lock",
    tool: "pipenv",
    installCmd: ["pipenv", "sync"],
  },
  {
    file: "pyproject.toml",
    tool: "pip",
    installCmd: ["pip", "install", "."],
    buildsLocalProject: true,
  },
  {
    file: "Pipfile",
    tool: "pipenv",
    installCmd: ["pipenv", "install"],
  },
  {
    file: "setup.py",
    tool: "pip",
    installCmd: ["pip", "install", "-e", "."],
    buildsLocalProject: true,
  },
];

/**
 * A root `pyproject.toml` no longer implies a pip-installable package. When it
 * lacks a `[build-system]` table (PEP 517/518) it is a tool-config / PEP 735
 * dependency-groups file (e.g. ruff/mypy under uv), and `pip install .` falls
 * back to legacy setuptools flat-layout discovery, which hard-fails on monorepos
 * ("Multiple top-level packages discovered in a flat-layout"). The gate is a
 * heuristic proxy for "scaffolded as a distributable package": pip treats a
 * pyproject without `[build-system]` as the legacy setuptools backend and would
 * proceed, so we trade a rare false-negative to kill the common tooling-only
 * false positive. Unreadable → treat as not installable (skip, don't crash prep).
 */
function pyprojectDeclaresBuildSystem(cwd: string): boolean {
  try {
    const content = readFileSync(join(cwd, "pyproject.toml"), "utf8");
    return /^\s*\[build-system\]/m.test(content);
  } catch {
    return false;
  }
}

/**
 * Whether a detected config file should actually drive an install. Everything
 * applies except a `pyproject.toml` with no build system — that one is skipped
 * so a tooling-only pyproject doesn't trigger a doomed `pip install .`.
 */
function configApplies(config: PythonConfig, cwd: string): boolean {
  if (config.file === "pyproject.toml") return pyprojectDeclaresBuildSystem(cwd);
  return true;
}

// tool install commands (via pip). Each command is non-empty (executable + args).
// Wheels only, always: both tools publish them, and a tool install has no reason to
// run a source build outside the sandbox. `--isolated` makes pip ignore every PIP_*
// variable and user config file (and so any index, `--find-links` or trusted-host a
// repository or the runner points it at), so the wheels-only switch is on the command
// line, where nothing can override it.
const TOOL_INSTALL_COMMANDS: Record<string, [string, ...string[]]> = {
  pipenv: ["pip", "install", "--isolated", "--only-binary=:all:", "pipenv"],
  poetry: ["pip", "install", "--isolated", "--only-binary=:all:", "poetry"],
};

/** the environment of a provisioning pip: no config file at all (a repository's pip.conf is
 *  not read either, since it runs from outside the repository). */
const CLEAN_PIP_ENV = { PIP_CONFIG_FILE: "/dev/null", PIP_ISOLATED: "1" } as const;

async function isCommandAvailable(command: string, cwd?: string): Promise<boolean> {
  const result = await spawn({
    cmd: "which",
    args: [command],
    env: { PATH: runnerEnv.PATH || "" },
    ...(cwd !== undefined ? { cwd } : {}),
    // explicit: the sandbox's default idle bound is not one to rely on
    timeout: PROBE_TIMEOUT_MS,
    activityTimeout: 0,
  });
  return result.exitCode === 0;
}

/**
 * Provision pipenv or poetry. It runs pip with the repository's files out of reach: from the
 * run's temp directory (so a `pip.conf`, `pyproject.toml` or local package in the repository is
 * not seen) with no pip config, through the install's own runner, which also re-checks that
 * the tree is still trusted before the command starts.
 */
async function installTool(name: string, cwd: string): Promise<string | null> {
  const installCmd = TOOL_INSTALL_COMMANDS[name];
  if (!installCmd) {
    // tool doesn't need installation (e.g., pip)
    return null;
  }

  log.info(`» installing ${name}...`);
  const [cmd, ...args] = installCmd;
  const result = await runInstall("host", {
    cmd,
    args,
    // the overall bound (INSTALL_TIMEOUT_MS, no silence bound) is applied by runInstall
    env: {
      PATH: runnerEnv.PATH || "",
      HOME: runnerEnv.HOME || "",
      ...CLEAN_PIP_ENV,
      ...wheelsOnlyEnv(),
    },
    cwd,
  });

  if (result.exitCode !== 0) {
    return result.stderr || `failed to install ${name}`;
  }

  log.info(`» installed ${name}`);
  return null;
}

export const installPythonDependencies: PrepDefinition = {
  name: "installPythonDependencies",

  shouldRun: async () => {
    // check if python is available
    const hasPython = (await isCommandAvailable("python3")) || (await isCommandAvailable("python"));
    if (!hasPython) {
      return false;
    }

    // check if any python config file exists AND actually drives an install
    // (a tooling-only pyproject.toml without a [build-system] table does not).
    const cwd = process.cwd();
    return PYTHON_CONFIGS.some(
      (config) => existsSync(join(cwd, config.file)) && configApplies(config, cwd),
    );
  },

  run: async (options: PrepOptions): Promise<PythonPrepResult> => {
    const cwd = process.cwd();

    // find the first matching config that actually drives an install (skips a
    // tooling-only pyproject.toml, letting a lower-priority config win instead).
    const config = PYTHON_CONFIGS.find(
      (c) => existsSync(join(cwd, c.file)) && configApplies(c, cwd),
    );
    if (!config) {
      return {
        language: "python",
        packageManager: "pip",
        configFile: "unknown",
        dependenciesInstalled: false,
        issues: ["no python config file found"],
      };
    }

    log.info(`» detected python config: ${config.file} (using ${config.tool})`);

    // SECURITY: when shell is disabled, skip ALL python dependency installation.
    // every python install path can potentially execute arbitrary code:
    //   - setup.py / pyproject.toml: directly execute build backends
    //   - requirements.txt: can contain "-e ." or local path references that
    //     trigger setup.py execution
    //   - Pipfile/poetry.lock: can contain path dependencies pointing to local
    //     directories with malicious setup.py
    //   - source distributions from PyPI also execute setup.py
    // there is no equivalent of npm's --ignore-scripts for pip.
    if (options.ignoreScripts) {
      log.info(
        `» skipping python install (shell disabled, python packages can execute arbitrary code)`,
      );
      return {
        language: "python",
        packageManager: config.tool,
        configFile: config.file,
        dependenciesInstalled: false,
        issues: [
          `skipped: python dependency installation can execute arbitrary code (setup.py, build backends, local path references), which is blocked when shell is disabled`,
        ],
      };
    }

    // The install itself runs in the sandbox (installPlan.ts); this is the second layer. A
    // source build (a sdist's setup.py, a build backend, the repository's own project)
    // runs package or repository code, so unless the shell is fully enabled only wheels
    // install, and an install that has to build the repository's own project is skipped.
    const allowSourceBuilds = options.allowPythonSourceBuilds === true;
    if (!allowSourceBuilds && config.buildsLocalProject) {
      log.info(`» skipping ${config.file}: installing it builds the repository's own project`);
      return {
        language: "python",
        packageManager: config.tool,
        configFile: config.file,
        dependenciesInstalled: false,
        issues: [
          `skipped: installing from ${config.file} builds the repository's own project (setup.py or a build backend), which runs repository code outside the sandbox unless shell is enabled. Install the project's dependencies from the sandboxed shell if they are needed.`,
        ],
      };
    }

    // check if the tool is available, install if needed
    const provisionCwd = provisioningCwd(options.binDir);
    const isAvailable = await isCommandAvailable(config.tool, provisionCwd);
    if (!isAvailable) {
      log.info(`» ${config.tool} not found, attempting to install...`);
      const installError = await installTool(config.tool, provisionCwd);
      if (installError) {
        return {
          language: "python",
          packageManager: config.tool,
          configFile: config.file,
          dependenciesInstalled: false,
          issues: [installError],
        };
      }
    }

    // run the install command
    const [cmd, ...baseArgs] = config.installCmd;
    const args = allowSourceBuilds ? baseArgs : [...baseArgs, ...(config.wheelOnlyArgs ?? [])];
    const fullCommand = `${cmd} ${args.join(" ")}`;
    log.info(`» running: ${fullCommand}`);
    // where it runs is the control (the sandbox, never an untrusted tree: see
    // installPlan.ts); wheels only and the rest narrow what runs there
    const result = await runInstall(options.installIn, {
      cmd,
      args,
      env: {
        PATH: runnerEnv.PATH || "",
        HOME: runnerEnv.HOME || "",
        ...(allowSourceBuilds ? {} : wheelsOnlyEnv()),
        // pipenv loads the project's dotenv file, which could set PIP_* or PYTHONPATH
        ...(config.tool === "pipenv" ? { PIPENV_DONT_LOAD_ENV: "1" } : {}),
      },
    });

    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    if (output) {
      log.startGroup(`${fullCommand} output`);
      log.info(output);
      log.endGroup();
    }

    if (result.exitCode !== 0) {
      return {
        language: "python",
        packageManager: config.tool,
        configFile: config.file,
        dependenciesInstalled: false,
        issues: [output || `${cmd} exited with code ${result.exitCode}`],
      };
    }

    return {
      language: "python",
      packageManager: config.tool,
      configFile: config.file,
      dependenciesInstalled: true,
      issues: [],
    };
  },
};
