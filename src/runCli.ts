import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_BIN, PRODUCT_SLUG } from "#app/brand";
import { bundledNpmCli } from "#app/utils/npmCli";
import { actionEnv, runnerEnv } from "#app/utils/processEnv";
import actionPackageJson from "#package.json" with { type: "json" };

interface RunArkwardenCliParams {
  cliArgs: string[];
  swallowErrors?: boolean;
}

interface RuntimeContext {
  actionRef: string | undefined;
  actionRepository: string | undefined;
  actionRoot: string;
  nodeBinDir: string;
  env: NodeJS.ProcessEnv;
}

const NPM_REGISTRY = "https://registry.npmjs.org";
// Pin the EXACT version baked into this action ref, not a `^` range. A consumer
// who SHA-pins `uses: arkwarden-io/arkwarden-refactor@<sha>` is pinning this file; resolving
// `^x.y.z` at runtime would silently run a newer npm publish than the pinned
// ref, so a single malicious/compromised publish would reach every consumer
// despite their pin. Exact-pinning makes the executed code match the vetted ref.
const FALLBACK_PACKAGE_SPEC = `${actionPackageJson.name}@${actionPackageJson.version}`;

// Deliberately NOT `errorMessage` from `@arkwarden/core/errors`: this file
// is on `src/entry.ts`'s import graph, which GHA runs straight from the action
// checkout before any node_modules exists, so every import here must be stdlib
// or path-relative. `pnpm check:entrypoints` enforces that.
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canAccessExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    if (process.platform !== "win32") {
      return false;
    }
  }

  try {
    accessSync(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// reject PATH entries that an attacker can plausibly write to before arkwarden
// runs. specifically: relative entries (., bin, etc., which resolve against
// cwd), and anything inside the customer's checkout. an attacker who can land
// a malicious `npx` in the repo and prepend `$GITHUB_WORKSPACE/bin` to
// `GITHUB_PATH` from a prior workflow step would otherwise get full code
// execution under our action token.
//
// on Windows the filesystem is case-insensitive but `resolve()` preserves
// input case, so we lowercase both sides before comparing — otherwise an
// attacker can bypass the filter by varying the case of GITHUB_WORKSPACE in
// their injected PATH entry (`d:\a\repo` vs `D:\a\repo`).
function normalizePathForCompare(path: string): string {
  return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
}

function isUntrustedPathEntry(entry: string, untrustedRoots: string[]): boolean {
  if (!isAbsolute(entry)) return true;
  const normalized = normalizePathForCompare(entry);
  for (const root of untrustedRoots) {
    if (normalized === root) return true;
    if (normalized.startsWith(root + sep)) return true;
  }
  return false;
}

function getUntrustedPathRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const workspace = env.GITHUB_WORKSPACE;
  if (workspace && isAbsolute(workspace)) roots.push(normalizePathForCompare(workspace));
  return roots;
}

// the PATH the child CLI runs with: the same entries resolveExecutable() trusts.
// the child inherits the whole action environment (model key, tokens) and spawns
// tar, npm, docker and others by bare name, so an untrusted entry left here would
// run a planted binary with those secrets just as surely as a planted `npx`.
function trustedPath(env: NodeJS.ProcessEnv): string {
  const untrustedRoots = getUntrustedPathRoots(env);
  return (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .filter((entry) => !isUntrustedPathEntry(entry, untrustedRoots))
    .join(delimiter);
}

function resolveExecutable(params: { command: string; env: NodeJS.ProcessEnv }): string | null {
  const pathValue = params.env.PATH ?? "";
  const untrustedRoots = getUntrustedPathRoots(params.env);
  const pathEntries = pathValue
    .split(delimiter)
    .filter(Boolean)
    .filter((entry) => !isUntrustedPathEntry(entry, untrustedRoots));
  const extensions =
    process.platform === "win32"
      ? (params.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];

  for (const pathEntry of pathEntries) {
    for (const extension of extensions) {
      const candidate = join(pathEntry, `${params.command}${extension.toLowerCase()}`);
      if (canAccessExecutable(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function createRuntimeContext(): RuntimeContext {
  const actionRoot = dirname(fileURLToPath(import.meta.url));
  const nodeBinDir = dirname(process.execPath);
  // env-direct: the CLI child inherits the whole environment, with the registry pinned below
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.npm_config_registry = NPM_REGISTRY;
  env.COREPACK_NPM_REGISTRY = NPM_REGISTRY;
  // bypass customer-side release-age gates (npm's `min-release-age`, pnpm's
  // `minimumReleaseAge`) so our bootstrap can resolve the latest publish.
  // arkwarden's npm version is server-stamped from a SHA-pinned action ref the
  // customer already vets at the action layer — not a customer-vetted dep, so
  // the gate is the wrong affordance here. env beats .npmrc in both tools.
  // npm uses `npm_config_*`; pnpm v11+ requires `pnpm_config_*` (the v10→v11
  // migration renamed the prefix). tracked: #713
  env.npm_config_min_release_age = "0";
  env.pnpm_config_minimum_release_age = "0";
  const currentPath = trustedPath(env);
  env.PATH = currentPath ? `${nodeBinDir}${delimiter}${currentPath}` : nodeBinDir;

  return {
    actionRef: runnerEnv.GITHUB_ACTION_REF,
    actionRepository: runnerEnv.GITHUB_ACTION_REPOSITORY,
    actionRoot,
    nodeBinDir,
    env,
  };
}

// $GITHUB_WORKSPACE is the customer's repo. running `npx --yes --package=@arkwarden/refactor@… arkwarden-refactor`
// there makes npm read THEIR `package.json` first, which on npm v11+ enforces
// `devEngines.packageManager` and aborts the bootstrap with EBADDEVENGINES
// before the agent ever boots. our bootstrap doesn't need anything from the
// customer's tree, so it runs in a freshly-created tmpdir with an empty
// package.json of its own. see #837.
//
// `mkdtempSync` (vs raw `tmpdir()`): `$TMPDIR` is overridable from a prior
// `$GITHUB_ENV` step, and a customer-authored or compromised prior step
// could plant `node_modules/arkwarden-refactor/` in the resolved tmpdir to hijack
// `npx --yes --package=@arkwarden/refactor@<version> arkwarden-refactor` resolution. a fresh per-invocation
// subdirectory is mode 0700 and not pre-writable by anything earlier in
// the job.
async function runCommand(params: {
  context: RuntimeContext;
  command: string;
  args: string[];
}): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), `${PRODUCT_SLUG}-bootstrap-`));
  try {
    // a manifest of our own stops the launcher's upward lookup here: without one it takes a
    // parent directory's node_modules and runs what was left there
    writeFileSync(join(cwd, "package.json"), '{"private":true}\n');
    return await runChild(params.command, params.args, { cwd, env: params.context.env });
  } finally {
    // empty by design; one per run would pile up on a self-hosted runner
    rmSync(cwd, { recursive: true, force: true });
  }
}

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM"] as const;

// run a child to completion WITHOUT blocking this process. a process stuck in a
// synchronous spawn runs no JavaScript, so a cancelled job's SIGINT/SIGTERM
// could not be forwarded: the child (and the handlers that persist the usage
// summary and PR summary and kill tracked children) either never
// heard of the cancel or was left running while the post step deleted its temp
// directory. here both signals are passed on and the wait continues, so the
// child's own handlers get to run; the runner's SIGKILL is still the backstop.
// the rejection carries `status` and `signal` like `execFileSync`'s did, so
// `propagateChildExit` is unchanged.
function runChild(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const child = spawn(command, args, { ...options, stdio: "inherit" });
    const handlers = FORWARDED_SIGNALS.map((signal) => {
      const handler = () => {
        try {
          child.kill(signal);
        } catch {
          // the child is already gone: nothing left to tell
        }
      };
      process.on(signal, handler);
      return { signal, handler };
    });
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      for (const { signal, handler } of handlers) process.off(signal, handler);
      if (error) reject(error);
      else resolvePromise();
    };

    child.once("error", (error) => finish(error));
    child.once("exit", (status, signal) => {
      if (status === 0) {
        finish();
        return;
      }
      finish(
        Object.assign(new Error(`Command failed: ${command} ${args.join(" ")}`), {
          status,
          signal,
        }),
      );
    });
  });
}

// resolve a launcher binary by walking PATH (which already has the action
// runtime's nodeBinDir prepended). some hosted Node 24 runner pools ship
// `node` at `externals/node24/bin/node` without the sibling `npx`/`corepack`,
// so a hardcoded sibling path can't be relied on — fall back to whatever the
// runner image provides on PATH.
function requireExecutable(params: {
  context: RuntimeContext;
  command: string;
  purpose: string;
}): string {
  const resolved = resolveExecutable({
    command: params.command,
    env: params.context.env,
  });
  if (!resolved) {
    throw new Error(
      `could not find ${params.command} on PATH (needed to ${params.purpose}); ` +
        `runtime PATH was: ${params.context.env.PATH ?? "<empty>"}`,
    );
  }
  return resolved;
}

async function runPackageCli(
  context: RuntimeContext,
  packageSpec: string,
  cliArgs: string[],
): Promise<void> {
  const npxCli = bundledNpmCli("npx");
  const npxPath = npxCli
    ? process.execPath
    : resolveExecutable({ command: "npx", env: context.env });
  if (npxPath) {
    // --workspaces=false: a parent package.json must not claim the bootstrap directory
    await runCommand({
      context,
      command: npxPath,
      args: [
        ...(npxCli ? [npxCli] : []),
        "--yes",
        "--workspaces=false",
        `--package=${packageSpec}`,
        CLI_BIN,
        ...cliArgs,
      ],
    });
    return;
  }

  const corepackPath = resolveExecutable({
    command: "corepack",
    env: context.env,
  });
  if (corepackPath) {
    console.warn("» npx not found, using corepack pnpm dlx");
    await runCommand({
      context,
      command: corepackPath,
      args: ["pnpm", "dlx", `--package=${packageSpec}`, CLI_BIN, ...cliArgs],
    });
    return;
  }

  throw new Error(
    `could not find npx or corepack on PATH to run ${packageSpec}; ` +
      `runtime PATH was: ${context.env.PATH ?? "<empty>"}`,
  );
}

async function ensureActionDependencies(context: RuntimeContext): Promise<void> {
  const nodeModulesPath = join(context.actionRoot, "node_modules");
  if (existsSync(nodeModulesPath)) {
    return;
  }

  const corepackPath = requireExecutable({
    context,
    command: "corepack",
    purpose: "install action dependencies via pnpm",
  });
  const adjacentCorepack = join(
    context.nodeBinDir,
    process.platform === "win32" ? "corepack.cmd" : "corepack",
  );
  if (corepackPath !== adjacentCorepack) {
    // bad-runner case: GitHub's externals/node24/bin/ is missing the corepack
    // sibling, so we resolved via PATH instead. logging this lets us correlate
    // bootstrap path to runner pool when validating the fix.
    console.warn(
      `» nodeBinDir corepack missing (${adjacentCorepack}); using PATH-resolved ${corepackPath}`,
    );
  }
  await runChild(corepackPath, ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: context.actionRoot,
    env: context.env,
  });
}

async function runLocalCli(context: RuntimeContext, cliArgs: string[]): Promise<void> {
  await ensureActionDependencies(context);
  await runChild(process.execPath, ["cli.ts", ...cliArgs], {
    cwd: context.actionRoot,
    env: context.env,
  });
}

async function runArkwardenCliInner(context: RuntimeContext, cliArgs: string[]): Promise<void> {
  if (actionEnv.ARKWARDEN_FORCE_LOCAL_CLI === "1") {
    await runLocalCli(context, cliArgs);
    return;
  }

  if (
    context.actionRef === "main" &&
    context.actionRepository === "arkwarden-io/arkwarden-refactor"
  ) {
    await runLocalCli(context, cliArgs);
    return;
  }

  await runPackageCli(context, FALLBACK_PACKAGE_SPEC, cliArgs);
}

// the inner CLI and the bootstrap install run with `stdio: "inherit"`, so on a
// non-zero exit they've already printed their own `##[error]` line. node turns
// that exit into a thrown `Error: Command failed…`; letting it bubble crashes
// the outer bootstrap with a `node:internal/errors` stack trace that buries the
// real failure (#862, #867). propagate the child's exit code silently instead;
// only genuine spawn failures (ENOENT, missing npx, …) still surface.
function propagateChildExit(error: unknown): never {
  if (error instanceof Error && "status" in error && typeof error.status === "number") {
    process.exit(error.status);
  }
  if (error instanceof Error && "signal" in error && error.signal != null) {
    process.exit(1);
  }
  throw error;
}

export async function runArkwardenCli(params: RunArkwardenCliParams): Promise<void> {
  const context = createRuntimeContext();

  if (params.swallowErrors) {
    try {
      await runArkwardenCliInner(context, params.cliArgs);
    } catch (error) {
      console.warn(`» ${PRODUCT_SLUG} cleanup bootstrap failed: ${getErrorMessage(error)}`);
      // best-effort cleanup
    }
    return;
  }

  try {
    await runArkwardenCliInner(context, params.cliArgs);
  } catch (error) {
    propagateChildExit(error);
  }
}
