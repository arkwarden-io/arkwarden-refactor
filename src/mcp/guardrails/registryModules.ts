/**
 * The source of the registry modules this run moves resources into, read by the engine itself.
 *
 * A `moved {}` block into a module is only a relocation when the module declares its target. For
 * a module in the repository the push gates read the directory. A registry module is not in the
 * repository, and a copy under `.terraform/` is no evidence, because the agent can write there. So
 * the engine downloads the module at the version the call pins, in a directory of its own, and
 * keeps the text in memory.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { isTfJsonPath, tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import {
  type ModuleBlock,
  resolveModuleCredentialEnv,
  runTfAsync,
  walkFilesBySuffixDetailed,
} from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { ResolvedPayload } from "#app/utils/config/payload";

interface ConfigFile {
  path: string;
  hcl: string;
}

/** one downloaded module: its files by directory, and the directory the call names */
export interface ModulePackage {
  dirs: ReadonlyMap<string, readonly ConfigFile[]>;
  start: string;
}

/** the most modules one push reads; a change that adopts more needs a plan */
const MAX_MODULES = 10;

/** what a run read from the registry: a module's source, or why it could not be read */
export class RegistryModules {
  private readonly read = new Map<string, ModulePackage | string>();
  private readonly wanted = new Map<string, ModuleBlock>();

  private static key(call: ModuleBlock): string {
    return `${call.source}@${call.version}`;
  }

  /** the module `call` names, why it could not be read, or null when nobody asked for it yet */
  get(call: ModuleBlock): ModulePackage | string | null {
    const known = this.read.get(RegistryModules.key(call));
    if (known === undefined) this.wanted.set(RegistryModules.key(call), call);
    return known ?? null;
  }

  /** Start a push: what could not be read is asked for again, what was read stays. */
  begin(): void {
    this.wanted.clear();
    for (const [key, known] of this.read) if (typeof known === "string") this.read.delete(key);
  }

  /** Download what {@link get} was asked for since {@link begin}. */
  async fetchWanted(
    env: Record<string, string> | undefined,
    runTerraform: typeof runTfAsync = runTfAsync,
  ): Promise<void> {
    await Promise.all(
      [...this.wanted].slice(0, MAX_MODULES).map(async ([key, call]) => {
        this.read.set(key, await download(call, env, runTerraform));
      }),
    );
  }
}

const perRun = new WeakMap<ToolState, RegistryModules>();

export function registryModulesOf(ctx: { toolState: ToolState }): RegistryModules {
  const known = perRun.get(ctx.toolState) ?? new RegistryModules();
  perRun.set(ctx.toolState, known);
  return known;
}

export function moduleCredentials(ctx: { payload: ResolvedPayload; tmpdir: string }) {
  return resolveModuleCredentialEnv(ctx.payload, { sshKeyDir: ctx.tmpdir });
}

async function download(
  call: ModuleBlock,
  env: Record<string, string> | undefined,
  runTerraform: typeof runTfAsync,
): Promise<ModulePackage | string> {
  const root = mkdtempSync(join(tmpdir(), "arkwarden-registry-module-"));
  try {
    writeFileSync(
      join(root, "main.tf"),
      `module "target" {\n  source  = ${JSON.stringify(call.source)}\n  version = ${JSON.stringify(call.version)}\n}\n`,
    );
    const got = await runTerraform(["get", "-no-color"], root, {
      ...env,
      TF_DATA_DIR: join(root, ".terraform"),
    });
    if (got.missing) return "terraform (or tofu) is not installed, so the module could not be read";
    if (got.status !== 0) {
      log.info(`» registry module not read: ${got.stderr.trim().slice(0, 300)}`);
      return "the module could not be downloaded from its registry";
    }
    return packageAt(root) ?? "the downloaded module could not be read";
  } catch (error) {
    log.info(`» registry module not read: ${error instanceof Error ? error.message : error}`);
    return "the module could not be downloaded from its registry";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function packageAt(root: string): ModulePackage | null {
  const manifest: { Modules?: { Key?: string; Dir?: string }[] } = JSON.parse(
    readFileSync(join(root, ".terraform", "modules", "modules.json"), "utf-8"),
  );
  const dirOfTarget = manifest.Modules?.find((m) => m.Key === "target")?.Dir;
  if (dirOfTarget === undefined) return null;
  const top = join(root, ".terraform", "modules", "target");
  // written as an absolute path when TF_DATA_DIR is one
  const start = relative(top, resolve(root, dirOfTarget)).replace(/\\/g, "/") || ".";
  if (start === ".." || start.startsWith("../") || isAbsolute(start)) return null;
  const {
    files,
    truncated,
    symlinks = [],
  } = walkFilesBySuffixDetailed(top, [".tf", ".tofu", ".tf.json", ".tofu.json"]);
  if (truncated) return null;
  const dirs = new Map<string, ConfigFile[]>();
  // a directory with a file this reader cannot follow is left out: it could declare anything
  const unreadable = new Set(symlinks.map((path) => posix.dirname(path)));
  for (const path of files) {
    const text = readFileSync(join(top, path), "utf-8");
    const hcl = isTfJsonPath(path) ? tfJsonToHcl(text) : text;
    const dir = posix.dirname(path);
    if (hcl === null) unreadable.add(dir);
    else dirs.set(dir, [...(dirs.get(dir) ?? []), { path: posix.basename(path), hcl }]);
  }
  for (const dir of unreadable) dirs.delete(dir);
  return { dirs, start };
}
