// Validation for paths the post hook reads back out of `$GITHUB_STATE`. Runs from the `post:`
// hook (entryPost.ts), so imports here MUST stay stdlib-only —
// `entryPost.stdlibOnly.test.ts` walks the transitive graph.
//
// The main step saves those paths for the post hook to read or delete. The saved value is only
// as trustworthy as the process that wrote it, so the post hook checks it again before use:
// a path counts only when its REAL path (symlinks followed) sits strictly inside one of a few
// roots. Anything else is ignored, never read, written or deleted.

import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/** Engine-owned data dir (Codex auth.json, scanner config), fenced off from the agent. */
export const ARKWARDEN_DATA_DIR = "/var/lib/arkwarden";

export type Inside =
  | { ok: true; real: string }
  /** inside a root, but nothing is there (an `ENOENT`): the caller decides what that means */
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "outside" };

function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function strictlyUnder(real: string, rootReal: string): boolean {
  const rel = relative(rootReal, real);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve `path` and require it to lie strictly inside one of `roots` (unset, empty or
 * non-existent roots count for nothing). A path that does not exist is judged by its parent,
 * so a path that is already gone is told apart from one that sits somewhere it should not.
 */
export function resolveInside(path: string, roots: ReadonlyArray<string | undefined>): Inside {
  if (!path || !isAbsolute(path)) return { ok: false, reason: "outside" };
  const rootReals = roots.flatMap((r) => (r ? [realOrUndefined(r)] : [])).filter((r) => !!r);
  const real = realOrUndefined(path);
  if (real !== undefined) {
    return rootReals.some((r) => strictlyUnder(real, r as string))
      ? { ok: true, real }
      : { ok: false, reason: "outside" };
  }
  const parent = realOrUndefined(dirname(path));
  if (parent === undefined) return { ok: false, reason: "outside" };
  const candidate = join(parent, path.slice(dirname(path).length + 1));
  return rootReals.some((r) => strictlyUnder(candidate, r as string))
    ? { ok: false, reason: "missing" }
    : { ok: false, reason: "outside" };
}
