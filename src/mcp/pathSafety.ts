import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Resolve symlinks for as much of `target` as actually exists on disk, then
 * re-append the tail that does not exist yet.
 *
 * Output paths (SARIF, evidence, OSCAL, cost) legitimately name a file that has
 * not been created — `realpathSync` throws on those — but every ANCESTOR of that
 * file can still be a symlink, and so can the final component when the file does
 * already exist. Resolving the deepest existing prefix covers both: what doesn't
 * exist can't be a link, and everything that does is followed.
 *
 * Falls back to the input when nothing resolves (a wholly imaginary path), which
 * keeps the lexical containment check below meaningful in unit tests and on
 * filesystems that refuse the call.
 */
function realpathDeepest(target: string): string {
  const tail: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(current);
      // reached the filesystem root without resolving anything
      if (parent === current) return target;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve an agent-supplied path against `cwd` and confine it to that workspace.
 *
 * Returns the absolute path when it stays inside `cwd`; throws otherwise. Blocks
 * `..` traversal, absolute paths pointing outside `cwd` (including a different
 * drive on Windows, where `relative` returns an absolute path), AND paths that
 * leave the workspace by way of a symlink.
 *
 * Infraweaver treats the agent as semi-trusted (attacker-controlled PR content can
 * prompt-inject it), so any tool that reads or writes a file path the agent
 * controls — read_findings, terraform_emit_sarif, terraform_module_interface —
 * must confine that path to the workspace. Without it the agent has an arbitrary
 * file read (findings) or write (SARIF) primitive on the runner.
 *
 * SYMLINKS ARE PART OF THE THREAT MODEL, not an edge case: the workspace IS the
 * pull request's checkout, so its entire contents — including any symlink — are
 * written by whoever opened the PR. A lexical check alone (`resolve` + `relative`)
 * accepts `feeds/secret.json` when `feeds` is a symlink the PR author committed
 * pointing at the runner's filesystem, which hands back exactly the arbitrary
 * read/write primitive the guard exists to prevent. Both sides are resolved
 * because `cwd` itself is often reached through a link (macOS `/var` →
 * `/private/var`, a symlinked runner work dir), and comparing a resolved target
 * against an unresolved base would then reject legitimate in-workspace paths.
 * `src/mcp/upload.ts` and `src/agents/writeGateSource.ts` already guard this way.
 *
 * The trade-off is deliberate: a symlink pointing OUT of the workspace is now
 * refused even when it was innocent (a module dir linked to a shared cache).
 * That direction is indistinguishable from the attack, so it fails closed.
 */
export function resolveWithinCwd(cwd: string, userPath: string): string {
  const base = resolve(cwd);
  const target = resolve(base, userPath);
  const rel = relative(realpathDeepest(base), realpathDeepest(target));
  // rel === "" means target IS the workspace root; a child path neither starts
  // with ".." nor is absolute. Anything else escaped the workspace.
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    // the lexical path is returned, not the resolved one: it is what the operator
    // asked for and what every log line and error message quotes back. Writing to
    // it traverses the same links that were just proven to stay inside.
    return target;
  }
  throw new Error(
    `path '${userPath}' escapes the workspace; only paths inside the working directory are allowed.`,
  );
}
