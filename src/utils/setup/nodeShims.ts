// SPDX-License-Identifier: AGPL-3.0-only
// The package manager launchers node ships (npm, npx and corepack's), as the repository's
// installs, the lifecycle hooks and the agent's shell start them: by name, through PATH.
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { isCiRun, runnerEnv, setEnvVar } from "#app/utils/processEnv";
import { findBinaryOutsideRoots } from "#app/utils/trustedBinary";

/** launcher name → its script, and what the script requires relative to itself. */
const SHIMS = {
  npm: ["npm/bin/npm-cli.js", "../lib/cli.js"],
  npx: ["npm/bin/npx-cli.js", "../lib/cli.js"],
  corepack: ["corepack/dist/corepack.js", "lib/corepack.cjs"],
  pnpm: ["corepack/dist/pnpm.js", "lib/corepack.cjs"],
  yarn: ["corepack/dist/yarn.js", "lib/corepack.cjs"],
} as const;

function checkoutRoots(): string[] {
  return [runnerEnv.GITHUB_WORKSPACE, process.cwd()].filter(
    (root): root is string => typeof root === "string" && root.startsWith("/"),
  );
}

/**
 * The program an unsandboxed spawn runs for `name`. On a CI run a launcher is the first on
 * `PATH` outside the checkout, as an absolute path, so a file the repository planted in a
 * `PATH` entry is not run with the runner's user. Not `engineProgram`: that prefers a
 * root-owned copy (the wrong npm version when the workflow set one up) and passes over the
 * runner's temp dir, where the engine's own corepack shim directory is. Other names, and
 * runs off CI, are returned as they are.
 */
export function nodeLauncher(name: string): string {
  if (!(name in SHIMS) || !isCiRun() || process.platform === "win32") return name;
  const path = findBinaryOutsideRoots(name, runnerEnv.PATH, checkoutRoots());
  if (path !== undefined) return path;
  if (findBinaryOutsideRoots(name, runnerEnv.PATH, []) === undefined) return name;
  throw new Error(`${name} is on PATH only inside the checkout, so it is not run`);
}

/** Byte for byte the same file; sizes first, so a large standalone binary is not read. */
function sameContent(a: string, b: string): boolean {
  return statSync(a).size === statSync(b).size && readFileSync(a).equals(readFileSync(b));
}

/**
 * Some self-hosted runners hold node's `bin/npm` and the others as copies rather than links:
 * a copy's relative `require` resolves against `bin/` and fails. For each launcher on `PATH`
 * that is such a copy, put a link to the real script in `binDir` and `binDir` first on
 * `PATH`. `binDir` is the engine's shim directory, which the sandbox mounts read-only.
 */
export function relinkCopiedShims(binDir: string): string[] {
  if (process.platform === "win32") return [];
  const relinked: string[] = [];
  for (const [name, [script, required]] of Object.entries(SHIMS)) {
    const found = findBinaryOutsideRoots(name, runnerEnv.PATH, checkoutRoots());
    if (found === undefined || lstatSync(found).isSymbolicLink()) continue;
    const real = join(dirname(found), "../lib/node_modules", script);
    // a copy is the real script's own bytes where its require finds nothing next to it. A
    // standalone pnpm or yarn beside node's corepack differs, and is the version to keep
    if (!existsSync(real) || existsSync(join(dirname(found), required))) continue;
    if (!sameContent(found, real)) continue;
    mkdirSync(binDir, { recursive: true });
    try {
      symlinkSync(real, join(binDir, name));
    } catch (error) {
      // already there (a pinned corepack shim, an earlier call): that one is kept
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    relinked.push(name);
  }
  if (relinked.length > 0) setEnvVar("PATH", `${binDir}${delimiter}${runnerEnv.PATH ?? ""}`);
  return relinked;
}
