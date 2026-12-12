import { basename, dirname, join, resolve } from "node:path";
import { resolveWithinCwd } from "@arkwarden/sandbox/pathSafety";

/**
 * Confine `userPath` to `cwd` exactly as `resolveWithinCwd` does (throwing when it, or a link
 * it ends in, leaves the workspace), but return the real parent directory joined with the
 * path's OWN last name rather than the real path of the whole thing.
 *
 * `resolveWithinCwd` follows every link, the last component included, so a caller that opens
 * its result without following links would read or write the link's target instead of refusing
 * the link. The callers here open with `O_NOFOLLOW` (`readRegularFileBounded` with
 * `followSymlinks: false`, `writeHarnessFile`) precisely so that a link planted in the last
 * position, even one pointing inside the workspace, is refused as a swap target. Keeping the
 * last name lexical keeps that refusal, while every directory above it is the verified real one.
 */
export function resolveWithinCwdKeepingName(cwd: string, userPath: string): string {
  const real = resolveWithinCwd(cwd, userPath);
  const lexical = resolve(cwd, userPath);
  if (lexical === resolve(cwd)) return real;
  return join(resolveWithinCwd(cwd, dirname(lexical)), basename(lexical));
}
