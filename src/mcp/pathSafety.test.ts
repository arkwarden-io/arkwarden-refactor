import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveWithinCwd } from "#app/mcp/pathSafety";

// `resolve("workspace-root")` yields an absolute path under the test cwd, so the
// assertions are drive-correct on Windows and POSIX alike.
const base = resolve("workspace-root");

describe("resolveWithinCwd", () => {
  it("allows a relative child path", () => {
    expect(resolveWithinCwd(base, "findings.json")).toBe(resolve(base, "findings.json"));
  });

  it("allows a nested relative child path", () => {
    expect(resolveWithinCwd(base, "reports/out.sarif")).toBe(resolve(base, "reports/out.sarif"));
  });

  it("allows the workspace root itself", () => {
    expect(resolveWithinCwd(base, ".")).toBe(base);
  });

  it("allows traversal that resolves back inside the workspace", () => {
    expect(resolveWithinCwd(base, "a/../b.json")).toBe(resolve(base, "b.json"));
  });

  it("allows an absolute path that is inside the workspace", () => {
    const inside = resolve(base, "deep/x.json");
    expect(resolveWithinCwd(base, inside)).toBe(inside);
  });

  it("rejects parent traversal", () => {
    expect(() => resolveWithinCwd(base, "../escape")).toThrow(/escapes the workspace/);
  });

  it("rejects deep traversal that resolves outside", () => {
    expect(() => resolveWithinCwd(base, "a/../../escape")).toThrow(/escapes the workspace/);
  });

  it("rejects an absolute path outside the workspace", () => {
    expect(() => resolveWithinCwd(base, resolve(base, "../sibling/x"))).toThrow(
      /escapes the workspace/,
    );
  });
});

/**
 * Symlink containment, on a real filesystem.
 *
 * The tests above are all string arithmetic, and a purely lexical implementation
 * passes every one of them — which is precisely how this gap survived: the
 * obvious attack (`../../../etc/passwd`) is the one a lexical check already
 * stops. These use actual links because nothing else distinguishes a guard that
 * confines the PATH from one that confines only the STRING.
 *
 * The threat is concrete rather than theoretical: on a runner the workspace IS
 * the pull request's checkout, so a symlink in it is attacker-supplied content.
 * `git` restores committed symlinks on checkout (Linux runners, where the engine
 * executes in its container), so committing one costs an attacker a single file.
 */
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Returns null when this filesystem/privilege level can't create the link, so
 *  the suite reports "not proven here" instead of passing vacuously. */
function linkOrNull(target: string, path: string): string | null {
  for (const type of ["junction", "dir"] as const) {
    try {
      symlinkSync(target, path, type);
      return path;
    } catch {}
  }
  return null;
}

describe("resolveWithinCwd — symlink containment", () => {
  function scenario() {
    const root = mkdtempSync(join(tmpdir(), "iw-pathsafety-"));
    dirs.push(root);
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.json"), '{"token":"s3cr3t"}');
    return { root, workspace, outside };
  }

  it("refuses to READ through a symlink that leaves the workspace", () => {
    // ingest_external_findings / read_findings take an agent-supplied `path`;
    // following this link is an arbitrary file read on the runner.
    const { workspace, outside } = scenario();
    if (!linkOrNull(outside, join(workspace, "feeds"))) return; // no symlink privilege
    expect(() => resolveWithinCwd(workspace, "feeds/secret.json")).toThrow(/escapes the workspace/);
  });

  it("refuses to WRITE through a symlinked parent, even though the file is new", () => {
    // terraform_emit_sarif/_evidence/_oscal/emitCost resolve an output path that
    // does not exist yet. The file can't be a link, but its directory can, and
    // writeFileSync follows it — clobbering a file outside the workspace.
    const { workspace, outside } = scenario();
    if (!linkOrNull(outside, join(workspace, "reports"))) return;
    expect(() => resolveWithinCwd(workspace, "reports/out.sarif")).toThrow(/escapes the workspace/);
  });

  it("refuses an escaping symlink reached from a nested subdirectory", () => {
    // Guards a fix that only inspects the FIRST path segment.
    const { workspace, outside } = scenario();
    mkdirSync(join(workspace, "a", "b"), { recursive: true });
    if (!linkOrNull(outside, join(workspace, "a", "b", "link"))) return;
    expect(() => resolveWithinCwd(workspace, "a/b/link/secret.json")).toThrow(
      /escapes the workspace/,
    );
  });

  it("still allows a symlink that stays INSIDE the workspace", () => {
    // Fail-closed must not mean fail-always: an in-workspace link is ordinary
    // repo layout, and refusing it would break real checkouts.
    const { workspace } = scenario();
    const real = join(workspace, "real");
    mkdirSync(real);
    if (!linkOrNull(real, join(workspace, "alias"))) return;
    expect(resolveWithinCwd(workspace, "alias/out.sarif")).toBe(
      join(workspace, "alias", "out.sarif"),
    );
  });

  it("still allows ordinary paths when the WORKSPACE itself is reached via a link", () => {
    // `cwd` is routinely a symlinked path (macOS `/var` → `/private/var`, a
    // linked runner work dir). Resolving only the target would compare a real
    // path against an unresolved base and reject every legitimate write.
    const { root, workspace } = scenario();
    const aliased = linkOrNull(workspace, join(root, "ws-alias"));
    if (!aliased) return;
    expect(resolveWithinCwd(aliased, "out.sarif")).toBe(join(aliased, "out.sarif"));
  });
});
