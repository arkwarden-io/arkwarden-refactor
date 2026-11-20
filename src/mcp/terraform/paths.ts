import { join } from "node:path";
import { discoverTerraformRoots } from "#app/mcp/roots";
import { run } from "#app/mcp/terraform/subprocess";
import type { TreeSnapshot } from "#app/mcp/treeSnapshot";

/**
 * Normalize a scanner-reported path to a repo-relative POSIX path. Each scanner
 * reports the file differently — tflint gives `main.tf` (relative), trivy a
 * scan-dir-relative `Target`, terraform an absolute path (`/repo/main.tf` or
 * `D:\repo\main.tf`), checkov a leading-slash path (`/main.tf`). Left
 * unnormalized, these leak into `location.file` AND the
 * content-derived `concernId`, making the id (and the `remediate/<id>` branch)
 * machine-dependent and breaking the ✗→✓ re-scan id match across environments.
 * So normalize BEFORE building any Concern.
 */
export function toRepoRelative(raw: string | undefined, cwd: string): string {
  if (!raw) return "(unknown)";
  const posix = raw.replace(/\\/g, "/");
  const cwdPosix = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  let rel = posix;
  if (cwdPosix && posix.toLowerCase().startsWith(`${cwdPosix.toLowerCase()}/`)) {
    rel = posix.slice(cwdPosix.length + 1);
  }
  // strip any leading "./" or "/" (checkov reports paths relative to its -d root
  // with a leading separator).
  rel = rel.replace(/^(?:\.\/|\/)+/, "");
  return rel || "(unknown)";
}

export interface ResolvedRoot {
  /** absolute dir the per-root command (init/plan/validate) runs in. */
  absDir: string;
  /** that root's path relative to the scan `cwd` ("" when the root IS cwd) —
   * prepended to per-root concern files so they stay cwd-relative. */
  relDir: string;
}

/**
 * The Terraform root modules to operate on under `cwd`. A repo can hold several
 * roots (example-estate: `terraform/` + `terraform/core/`); `terraform validate` /
 * `plan` are per-root, so they must run in EACH. Falls back to `cwd` itself as a
 * single root when none is detected — so a normal single-root repo behaves
 * exactly as before (no rebasing, one iteration).
 */
export function resolveRoots(cwd: string, snap?: TreeSnapshot): ResolvedRoot[] {
  const discovered = discoverTerraformRoots(cwd, snap);
  if (discovered.length === 0) return [{ absDir: cwd, relDir: "" }];
  return discovered.map((r) => ({ absDir: r.dir ? join(cwd, r.dir) : cwd, relDir: r.dir }));
}

/** the repo's base ref for diff-scope, or null when one can't be determined. */
export function resolveBaseRef(cwd: string): string | null {
  const head = run("git", ["rev-parse", "--abbrev-ref", "origin/HEAD"], cwd);
  if (head.status === 0 && head.stdout.trim()) return head.stdout.trim();
  for (const ref of ["origin/main", "origin/master"]) {
    const verify = run("git", ["rev-parse", "--verify", "--quiet", ref], cwd);
    if (verify.status === 0 && verify.stdout.trim()) return ref;
  }
  return null;
}
