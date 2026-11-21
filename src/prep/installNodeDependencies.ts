import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ProcessRunner } from "@infraweaver-io/core/packageManager";
import { spawn } from "@infraweaver-io/sandbox/subprocess";
import { detect } from "package-manager-detector";
import { resolveCommand } from "package-manager-detector/commands";
import { skippedInstall } from "#app/prep/installPlan";
import { runInstall } from "#app/prep/runInstall";
import {
  type NodePackageManager,
  PROBE_TIMEOUT_MS,
  type PrepDefinition,
  type PrepOptions,
  type PrepResult,
} from "#app/prep/types";
import { isYarnBerry } from "#app/prep/yarnVersion";
import { log } from "#app/utils/cli";
import { readRawEnv, runnerEnv, setEnvVar } from "#app/utils/processEnv";
import {
  ensurePackageManager,
  provisioningCwd,
  resolvePackageManagerSpec,
} from "#app/utils/setup/packageManager";

async function isCommandAvailable(command: string, cwd: string): Promise<boolean> {
  const result = await spawn({
    cmd: "which",
    args: [command],
    env: { PATH: runnerEnv.PATH || "" },
    cwd,
    // explicit: the sandbox's default idle bound is not one to rely on
    timeout: PROBE_TIMEOUT_MS,
    activityTimeout: 0,
  });
  return result.exitCode === 0;
}

/** the managers a declared spec may name; anything else is not provisioned */
const KNOWN_MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun", "deno"]);

/**
 * `X.Y.Z` with an optional prerelease: what a pin looks like. A declared version is repository
 * text, and it reaches a command line (`npm install -g bun@<version>`), so a range, a URL, a
 * path or a `git+` spec (all of which npm resolves) is not accepted.
 */
const PLAIN_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isPlainSemver(version: string): boolean {
  return PLAIN_SEMVER.test(version);
}

/** the environment of a provisioning npm: no user config (a registry, a token, a script setting
 *  of the runner's or the repository's), no scripts. Run from outside the repository, so no
 *  project `.npmrc` is read either. */
const CLEAN_NPM_ENV = {
  NPM_CONFIG_USERCONFIG: "/dev/null",
  NPM_CONFIG_GLOBALCONFIG: "/dev/null",
  NPM_CONFIG_IGNORE_SCRIPTS: "true",
};

/**
 * Escape hatch for the one installer we cannot verify (see `installFallback`).
 * Opt-in by name so enabling it is a deliberate, auditable choice.
 */
const ALLOW_REMOTE_INSTALL_SCRIPT = "INFRAWEAVER_ALLOW_REMOTE_INSTALL_SCRIPT";

// fallback installers for managers corepack doesn't ship shims for.
// pnpm and yarn are handled by `ensurePackageManager` (corepack); bun and
// deno fall through to here because corepack ignores them.
async function installFallback(
  name: NodePackageManager,
  installSpec: string,
  cwd: string,
): Promise<string | null> {
  if (name === "npm") return null;

  // Deno has no npm-installable shim, so upstream's documented path is
  // `curl … | sh` — piping a remote script straight into a shell, with no
  // pinned version and nothing to verify it against. That contradicts the
  // supply-chain posture the rest of the engine holds (the agent CLIs are
  // version-pinned AND digest-verified, see utils/install.ts), so it is
  // fail-closed: we do not execute an unverifiable remote script by default.
  //
  // Pre-installing deno on the runner is the supported path — `isCommandAvailable`
  // above short-circuits before we ever get here.
  if (name === "deno" && readRawEnv(ALLOW_REMOTE_INSTALL_SCRIPT) !== "true") {
    return (
      `refusing to install deno by piping a remote script into a shell ` +
      `(curl https://deno.land/install.sh | sh) — it is neither version-pinned nor ` +
      `integrity-verified. Install deno on the runner before this step (e.g. the ` +
      `denoland/setup-deno action, which pins a version), or set ` +
      `${ALLOW_REMOTE_INSTALL_SCRIPT}=true to accept the risk explicitly.`
    );
  }

  log.info(`» installing ${installSpec} via npm install -g (corepack does not manage ${name})`);
  // --ignore-scripts: the package's own lifecycle scripts do not run either, and the
  // command starts outside the repository with no user config (see CLEAN_NPM_ENV)
  const args =
    name === "deno"
      ? ["-c", "curl -fsSL https://deno.land/install.sh | sh"]
      : ["install", "-g", "--ignore-scripts", installSpec];
  const cmd = name === "deno" ? "sh" : "npm";
  if (name === "deno") {
    log.warning(
      `» ${ALLOW_REMOTE_INSTALL_SCRIPT}=true — executing an unverified remote install script`,
    );
  }
  // provisioning goes through the install's own runner, from a directory outside the repository
  const result = await runInstall("host", {
    cmd,
    args,
    // the overall bound (INSTALL_TIMEOUT_MS, no silence bound) is applied by runInstall
    env: {
      PATH: runnerEnv.PATH || "",
      HOME: runnerEnv.HOME || "",
      ...(name === "deno" ? {} : CLEAN_NPM_ENV),
    },
    cwd,
  });
  if (result.exitCode !== 0) {
    return result.stderr || `failed to install ${name}`;
  }
  if (name === "deno") {
    const denoPath = join(runnerEnv.HOME || "", ".deno", "bin");
    setEnvVar("PATH", `${denoPath}:${runnerEnv.PATH}`);
  }
  log.info(`» installed ${name}`);
  return null;
}

/**
 * The flags that narrow what an install runs: a second layer, since the install itself
 * runs in the sandbox (or not at all, see `installPlan.ts`). `--ignore-scripts` covers
 * lifecycle scripts for npm, pnpm, bun and Yarn 1; Yarn 2+ has no such flag, it reads
 * `enableScripts` (set through the environment) and takes `--mode=skip-build`; Deno runs
 * no scripts unless allowed. pnpm also loads the repository's `.pnpmfile.cjs`, whose
 * hooks run on every install, unless told to ignore it.
 */
function codeSuppressionArgs(packageManager: NodePackageManager, berry: boolean): string[] {
  if (packageManager === "deno") return [];
  if (berry) return ["--mode=skip-build"];
  if (packageManager === "pnpm") return ["--ignore-scripts", "--ignore-pnpmfile"];
  return ["--ignore-scripts"];
}

export const installNodeDependencies: PrepDefinition = {
  name: "installNodeDependencies",

  shouldRun: () => {
    const packageJsonPath = join(process.cwd(), "package.json");
    return existsSync(packageJsonPath);
  },

  run: async (options: PrepOptions): Promise<PrepResult> => {
    // prefer the project's declared spec (devEngines.packageManager wins over
    // packageManager). fall back to lockfile detection when nothing is declared.
    // restrict detect() to the lockfile strategy: `detected` here doubles as
    // the lockfile-presence gate below, and the default strategy set also
    // returns positives off `packageManager`/`devEngines` fields (which would
    // mask the very case we're trying to detect — declared manager but no
    // lockfile committed).
    const declaredRaw = await resolvePackageManagerSpec(process.cwd());
    // the spec is repository text: only a known manager at a plain semver is provisioned
    // (a range or a URL would reach `npm install -g <name>@<version>`). A spec that fails the
    // check still says which manager the project uses, but is never pinned or installed.
    const declared =
      declaredRaw && KNOWN_MANAGERS.has(declaredRaw.name) && isPlainSemver(declaredRaw.version)
        ? declaredRaw
        : null;
    if (declaredRaw && !declared) {
      log.warning(
        `» ignoring package manager spec ${declaredRaw.name}@${declaredRaw.version} from package.json (${declaredRaw.source}): not a known manager at a plain version, so it is not provisioned`,
      );
    }
    const detected = await detect({
      cwd: process.cwd(),
      strategies: ["lockfile"],
    });

    const declaredName =
      declaredRaw && KNOWN_MANAGERS.has(declaredRaw.name) ? declaredRaw.name : undefined;
    const packageManager: NodePackageManager =
      declaredName ?? (detected?.name as NodePackageManager) ?? "npm";
    const agent = detected?.agent ?? packageManager;

    if (declared) {
      log.info(
        `» using ${packageManager}@${declared.version} from package.json (${declared.source})`,
      );
    } else if (detected) {
      log.info(`» detected package manager: ${packageManager} (${agent})`);
    } else {
      log.info(`» no package manager declared, defaulting to npm`);
    }

    // provisioning (corepack for pnpm/yarn, `npm install -g` for bun/deno) executes code of its
    // own and reads the working tree it is started in, so it never starts inside the repository:
    // it runs from the run's temp directory, through the install's own runner (`runInstall`),
    // which also re-checks the tree's trust. The sandbox cannot do it: the shim directory is
    // read-only there and the engine's data dir is fenced off, so in the sandbox a manager has
    // to be on the runner already, or the install is reported as not run.
    const cwd = provisioningCwd(options.binDir);
    const provisionOnHost = options.installIn === "host";
    const run: ProcessRunner = async (call) => {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(call.env ?? {})) {
        if (value !== undefined) env[key] = value;
      }
      const result = await runInstall("host", { cmd: call.cmd, args: call.args, env, cwd });
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    };

    if (!(await isCommandAvailable(packageManager, cwd))) {
      if (options.ignoreScripts) {
        return {
          language: "node",
          packageManager,
          dependenciesInstalled: false,
          issues: [
            `${packageManager} is not available and cannot be installed when shell is disabled (would execute code)`,
          ],
        };
      }
      if (!provisionOnHost) {
        return skippedInstall(
          `${packageManager} is not installed on the runner, and installing it would run code outside the sandbox (install it before this step, e.g. with the setup action for ${packageManager})`,
        );
      }

      let provisioned = false;
      if (declared)
        provisioned = await ensurePackageManager({
          spec: declared,
          binDir: options.binDir,
          run,
        });
      if (!provisioned) {
        const fallbackSpec = declared ? `${declared.name}@${declared.version}` : packageManager;
        const installError = await installFallback(packageManager, fallbackSpec, cwd);
        if (installError) {
          return {
            language: "node",
            packageManager,
            dependenciesInstalled: false,
            issues: [installError],
          };
        }
      }
    } else if (declared && provisionOnHost) {
      // PATH already has the binary — but it may be the wrong version.
      // ensurePackageManager is idempotent (caches on `--version` match) so
      // this is cheap when main.ts already activated it.
      await ensurePackageManager({ spec: declared, binDir: options.binDir, run });
    }

    // frozen-lockfile install only. eager prep is non-mutating by contract:
    // we run it before the agent starts and any artifact it leaves in the
    // tree (e.g. a generated `package-lock.json`) trips the dirty-tree
    // post-run gate and produces a spurious PR. `frozen` commands
    // (`npm ci`, `pnpm install --frozen-lockfile`, etc.) were assumed to
    // fail cleanly without a lockfile — that assumption is false for
    // pnpm 11.1.1 against a no-deps `package.json` (it silently writes an
    // empty `pnpm-lock.yaml` despite the flag). gate on `detect()` having
    // found a lockfile; it walks up the tree (so monorepo subpackages
    // resolve to the workspace-root lockfile) and recognizes every
    // manager's accepted lockfile variants (`bun.lockb` + `bun.lock`,
    // `npm-shrinkwrap.json` + `package-lock.json`, etc.). when none is
    // present, the project either has no installable dependencies or
    // opts into install via a `setup` lifecycle hook
    // (`src/utils/run/lifecycle.ts`); either way, eager prep should skip.
    if (!detected) {
      log.info(
        `» skipping ${packageManager} install: no lockfile found (would otherwise risk lockfile drift)`,
      );
      return {
        language: "node",
        packageManager,
        dependenciesInstalled: false,
        issues: [],
      };
    }

    // Yarn 2+ has its own agent: its frozen install is `--immutable`, and the
    // lockfile-only detection above reports it as plain `yarn`
    const berry = packageManager === "yarn" && isYarnBerry(declared?.version, process.cwd());
    const resolved = resolveCommand(berry ? "yarn@berry" : agent, "frozen", []);
    if (!resolved) {
      return {
        language: "node",
        packageManager,
        dependenciesInstalled: false,
        issues: [`no frozen-install command available for ${agent}`],
      };
    }

    // SECURITY: when shell is disabled, suppress lifecycle scripts to prevent
    // agents from injecting arbitrary code execution via package.json scripts
    const env: Record<string, string> = {
      PATH: runnerEnv.PATH || "",
      HOME: runnerEnv.HOME || "",
    };
    if (options.ignoreScripts || options.ignoreNodeScripts) {
      // Yarn 2+'s `--ignore-scripts`; Yarn 1 reads the flag instead and ignores this
      if (packageManager === "yarn") env.YARN_ENABLE_SCRIPTS = "0";
      const flags = codeSuppressionArgs(packageManager, berry);
      resolved.args.push(...flags);
      log.info(
        flags.length > 0
          ? `» ${flags.join(" ")} enabled (shell not enabled)`
          : "» no lifecycle-script flag for this package manager (shell not enabled)",
      );
    }

    const fullCommand = `${resolved.command} ${resolved.args.join(" ")}`;
    log.info(`» running: ${fullCommand}`);
    // where it runs is the control (the sandbox, never an untrusted tree: see installPlan.ts);
    // the switches above only narrow what runs there
    const result = await runInstall(options.installIn, {
      cmd: resolved.command,
      args: resolved.args,
      env,
    });

    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    if (output) {
      log.startGroup(`${fullCommand} output`);
      log.info(output);
      log.endGroup();
    }

    if (result.exitCode !== 0) {
      const errorMessage = output || `exited with code ${result.exitCode}`;
      return {
        language: "node",
        packageManager,
        dependenciesInstalled: false,
        issues: [`\`${fullCommand}\` failed:\n${errorMessage}`],
      };
    }

    return {
      language: "node",
      packageManager,
      dependenciesInstalled: true,
      issues: [],
    };
  },
};
