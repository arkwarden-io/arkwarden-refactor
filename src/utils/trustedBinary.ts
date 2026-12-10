// Finding the programs the sandbox is built from, without trusting PATH.
//
// A launcher found by name runs whatever PATH names first. On a GitHub-hosted runner
// `/usr/local/bin` is world-writable and sits ahead of `/usr/bin`, so a command the
// sandboxed shell runs can write its own `sudo`, `unshare`, `setpriv` or `mount` there,
// and the next launch executes it: as root before the privilege drop, or as the action's
// own user, with the run's secrets, outside the namespace. The programs the sandbox needs
// are therefore resolved once, from directories only root can change, and run by absolute
// path.
//
// Imports are node built-ins only: the post step reaches this module and has no
// node_modules (see entryPost.stdlibOnly.test.ts).

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** The directories the sandbox's launcher programs are looked up in, in order. */
export const TRUSTED_DIRS: readonly string[] = ["/usr/sbin", "/usr/bin", "/sbin", "/bin"];

/** PATH for the part of a sandbox launch that runs before the privilege drop. */
export const TRUSTED_PATH = TRUSTED_DIRS.join(":");

type FileStat = { uid: number; mode: number; isFile(): boolean; isDirectory(): boolean };

/** The file system and the owner the checks use; replaceable so a test can build its own tree. */
export type TrustProbe = {
  /** the uid that owns what is trusted (root). */
  rootUid?: number;
  realpath?: (path: string) => string;
  stat?: (path: string) => FileStat;
  isExecutable?: (path: string) => boolean;
};

const GROUP_OR_OTHER_WRITE = 0o022;

function defaults(probe: TrustProbe | undefined): Required<TrustProbe> {
  return {
    rootUid: probe?.rootUid ?? 0,
    realpath: probe?.realpath ?? ((path) => realpathSync(path)),
    stat: probe?.stat ?? ((path) => statSync(path)),
    isExecutable:
      probe?.isExecutable ??
      ((path) => {
        try {
          accessSync(path, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
  };
}

/** `/a/b/c` → `/a/b/c`, `/a/b`, `/a`, `/`: the path and every directory above it. */
function lineage(path: string): string[] {
  const out: string[] = [];
  let current = path;
  for (;;) {
    out.push(current);
    const parent = dirname(current);
    if (parent === current) return out;
    current = parent;
  }
}

/**
 * Is `path` (following symlinks) owned by root with no group or other write bit, in every
 * directory above it too? That is what makes it something an unprivileged process cannot
 * replace, rename or edit. A path that cannot be examined is not trusted.
 */
export function isRootControlled(path: string, probe?: TrustProbe): boolean {
  const { rootUid, realpath, stat } = defaults(probe);
  try {
    const real = realpath(path);
    return lineage(real).every((entry) => {
      const info = stat(entry);
      return info.uid === rootUid && (info.mode & GROUP_OR_OTHER_WRITE) === 0;
    });
  } catch {
    return false;
  }
}

/**
 * The absolute path of the real executable called `name` in the first trusted directory
 * that has one, or undefined. A candidate must be a regular executable that
 * {@link isRootControlled}, so a directory that is only listed in the right place but
 * writable (or a file someone else owns) is passed over.
 */
export function findTrustedBinary(
  name: string,
  options: { dirs?: readonly string[]; probe?: TrustProbe } = {},
): string | undefined {
  if (name.includes("/") || name === "" || name === "." || name === "..") return undefined;
  const { realpath, stat, isExecutable } = defaults(options.probe);
  for (const dir of options.dirs ?? TRUSTED_DIRS) {
    const candidate = join(dir, name);
    try {
      const real = realpath(candidate);
      if (!stat(real).isFile() || !isExecutable(real)) continue;
      if (!isRootControlled(real, options.probe)) continue;
      // the path to run is the one that was looked up, not a symlink target elsewhere
      return candidate;
    } catch {
      // not in this directory
    }
  }
  return undefined;
}

const resolved = new Map<string, string | undefined>();

/** {@link findTrustedBinary} in the standard directories, once per name for the process. */
export function trustedBinary(name: string): string | undefined {
  if (!resolved.has(name)) resolved.set(name, findTrustedBinary(name));
  return resolved.get(name);
}

/**
 * {@link trustedBinary}, or an error naming the program. For the engine's own unsandboxed
 * spawns, where a program that cannot be found in a root-owned directory must stop the step
 * rather than be looked up on a `PATH` that can hold a directory inside the checkout.
 */
export function requireTrustedBinary(name: string): string {
  const path = trustedBinary(name);
  if (path === undefined) {
    throw new Error(
      `${name} was not found in a root-owned directory (${TRUSTED_DIRS.join(", ")}), and is not looked up on PATH`,
    );
  }
  return path;
}

function isWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/**
 * The absolute path of a program the workflow installs (terraform, conftest: not root-owned, so
 * {@link findTrustedBinary} cannot name it) found on `pathValue`, skipping every entry that is
 * relative, or that is, holds or resolves into one of `roots` (the checkout and the run's temp
 * dir, which the agent's shell can write). Such an entry is how a command planted in
 * `node_modules/.bin` would be picked over the real tool. A program that resolves into a root
 * is passed over too. Undefined when no other entry has it.
 */
export function findBinaryOutsideRoots(
  name: string,
  pathValue: string | undefined,
  roots: readonly string[],
  probe?: TrustProbe,
): string | undefined {
  if (name.includes("/") || name === "" || name === "." || name === "..") return undefined;
  const { realpath, stat, isExecutable } = defaults(probe);
  const realRoots = roots.flatMap((root) => {
    try {
      return [realpath(root)];
    } catch {
      return [root];
    }
  });
  for (const entry of (pathValue ?? "").split(":")) {
    if (!entry.startsWith("/")) continue;
    const candidate = join(entry, name);
    try {
      const realEntry = realpath(entry);
      if (realRoots.some((root) => isWithin(realEntry, root) || isWithin(root, realEntry)))
        continue;
      const real = realpath(candidate);
      if (realRoots.some((root) => isWithin(real, root))) continue;
      if (!stat(real).isFile() || !isExecutable(real)) continue;
      return candidate;
    } catch {
      // not in this directory
    }
  }
  return undefined;
}
