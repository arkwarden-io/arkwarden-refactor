/**
 * The local `module` calls a Terraform root reaches, followed through every
 * local module it calls in turn, each resolved against the disk.
 *
 * `terraform validate` cannot report a local source that points nowhere: init
 * fails to install the module, and validate's "Module not installed" is
 * indistinguishable from an init that failed for an environmental reason (no
 * network, a private registry), so it is dropped as noise. A local source needs
 * neither — whether `./modules/s3` exists is a fact about the tree — so it is
 * read here instead, and a missing one is reported as the defect it is.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { parseModuleBlocks } from "#app/mcp/modules";

/**
 * The `source` a module block in `fromDir` writes to call the module at
 * `moduleDir`, both repo-relative POSIX paths. A local source is relative to the
 * CALLER's directory, so `./modules/s3` is right only from the repo root; from
 * `env/dev` the same module is `../../modules/s3`.
 */
export function localSourceFrom(fromDir: string, moduleDir: string): string {
  const rel = posix.relative(fromDir || ".", moduleDir || ".") || ".";
  return rel === "." || rel.startsWith("../") || rel === ".." ? rel : `./${rel}`;
}

const CONFIG_SUFFIXES = [".tf", ".tf.json", ".tofu"] as const;

interface LocalModuleCall {
  /** absolute path of the file declaring the call. */
  file: string;
  /** 1-based line of the `module` header; null in JSON configuration. */
  line: number | null;
  name: string;
  source: string;
  /** absolute directory the source resolves to. */
  dir: string;
  /** whether that directory holds any Terraform configuration. */
  exists: boolean;
}

export interface LocalModuleClosure {
  /** every local call reached from the root, missing ones included. */
  calls: LocalModuleCall[];
  /** the root and every existing local module directory it reaches. */
  dirs: string[];
}

/** the configuration files directly in `dir` (not beneath it). */
export function configFilesIn(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => CONFIG_SUFFIXES.some((s) => f.endsWith(s)))
      .map((f) => join(dir, f))
      .filter((f) => statSync(f).isFile())
      .sort();
  } catch {
    return [];
  }
}

function callsIn(file: string): Omit<LocalModuleCall, "dir" | "exists">[] {
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch {
    return [];
  }
  if (file.endsWith(".json")) {
    try {
      const doc = JSON.parse(text) as { module?: Record<string, { source?: unknown }> };
      return Object.entries(doc.module ?? {}).flatMap(([name, block]) =>
        typeof block?.source === "string" && /^\.\.?[\\/]/.test(block.source)
          ? [{ file, line: null, name, source: block.source }]
          : [],
      );
    } catch {
      return [];
    }
  }
  return parseModuleBlocks(text)
    .filter((b) => b.kind === "local")
    .map((b) => {
      const at = text.search(
        new RegExp(`module\\s+"${b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
      );
      return {
        file,
        line: at < 0 ? null : text.slice(0, at).split("\n").length,
        name: b.name,
        source: b.source,
      };
    });
}

export function localModuleClosure(rootDir: string): LocalModuleClosure {
  const calls: LocalModuleCall[] = [];
  const seen = new Set<string>([resolve(rootDir)]);
  const queue = [resolve(rootDir)];
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    for (const file of configFilesIn(dir)) {
      for (const call of callsIn(file)) {
        const target = resolve(dir, call.source);
        const exists = existsSync(target) && configFilesIn(target).length > 0;
        calls.push({ ...call, dir: target, exists });
        if (exists && !seen.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
  }
  return { calls, dirs: [...seen] };
}
