import { join } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { parseModuleBlocks } from "#app/mcp/modules";
import { execute, tool } from "#app/mcp/shared";
import { BLOCK_LABEL } from "#app/mcp/terraform/hcl";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { TreeSnapshot } from "#app/mcp/treeSnapshot";
import { log } from "#app/utils/cli";
import { pushInto } from "#app/utils/collect";

/**
 * Multi-root awareness. A repo can hold SEVERAL Terraform root modules — the
 * dirs you'd run `terraform init/plan/apply` in — not one. example-estate, for example,
 * has `terraform/` AND `terraform/core/`, plus a child module under
 * `terraform/modules/`. The scanners run recursively, but plan/validate assume a
 * single `cwd`; this surfaces the roots so a run can act per-root.
 *
 * Heuristic (validated against real repos): a ROOT is a dir whose `*.tf`
 * declares a PROVIDER CONFIGURATION (`provider "<name>" { … }`) or a BACKEND
 * (`backend "<type>" { … }`). A CHILD MODULE never configures a provider or a
 * backend (it only declares `required_providers`), so this cleanly separates the
 * two. Pure parsing + a single fs walk; no subprocess.
 */

export interface TerraformRoot {
  /** repo-relative dir (POSIX); "" for the top-level. */
  dir: string;
  hasBackend: boolean;
  hasProviderConfig: boolean;
  tfFileCount: number;
}

// a provider CONFIGURATION block — `provider "aws" {`. Distinct from a
// `required_providers` block (which child modules also have). The negative
// lookbehind avoids matching `required_providers`.
const PROVIDER_CONFIG = new RegExp(String.raw`(?:^|\n)\s*provider\s+${BLOCK_LABEL}\s*\{`);
const BACKEND_BLOCK = /(?:^|\n)\s*backend\s+"[^"]+"\s*\{/;

/** detect whether some concatenated HCL marks a root module. */
export function isRootModuleHcl(hcl: string): { hasBackend: boolean; hasProviderConfig: boolean } {
  return {
    hasBackend: BACKEND_BLOCK.test(hcl),
    hasProviderConfig: PROVIDER_CONFIG.test(hcl),
  };
}

/** the directory of a repo-relative file path ("" for a top-level file). */
function dirOf(file: string): string {
  const i = file.lastIndexOf("/");
  return i === -1 ? "" : file.slice(0, i);
}

/**
 * Discover the Terraform root modules under `cwd`. Walks `*.tf` recursively
 * (skipping cache/VCS dirs via walkTfFiles), groups by directory, and keeps the
 * dirs that configure a provider or a backend. Sorted by dir. An empty result
 * means no obvious root was found — the caller falls back to scanning `cwd`
 * itself as a single root.
 */
export function discoverTerraformRoots(
  cwd: string,
  snap: TreeSnapshot = new TreeSnapshot(),
): TerraformRoot[] {
  const byDir = new Map<string, { files: string[]; hcl: string }>();
  for (const f of snap.walk(cwd, ".tf").files) {
    const dir = dirOf(f);
    const entry = byDir.get(dir) ?? { files: [], hcl: "" };
    entry.files.push(f);
    // unreadable and oversize files are skipped alike
    const text = snap.text(join(cwd, f));
    if (text !== null) entry.hcl += `${text}\n`;
    byDir.set(dir, entry);
  }
  const roots: TerraformRoot[] = [];
  for (const [dir, entry] of byDir) {
    const { hasBackend, hasProviderConfig } = isRootModuleHcl(entry.hcl);
    if (hasBackend || hasProviderConfig) {
      roots.push({ dir, hasBackend, hasProviderConfig, tfFileCount: entry.files.length });
    }
  }
  return roots.sort((a, b) => a.dir.localeCompare(b.dir));
}

// --- one definition of "root", shared by the rule pack -----------------------

/**
 * The same heuristic as {@link discoverTerraformRoots}, over an already-read
 * tree and WITH the fallback the rule pack needs, so that two rules can never
 * disagree about the same directory.
 *
 * That disagreement is not hypothetical: `fixtures/terraform-bad` declares
 * resources and configures no provider. [[versionRequirements]] calls it a root
 * (correctly — nothing else in the tree is one, and the missing provider block
 * is the finding); a rule asking "is this a module?" by testing for the ABSENCE
 * of a provider called the same directory a module, and reported its variables
 * as an undocumented public interface nobody consumes. Both tests were
 * defensible alone. Having one of them is what makes them consistent.
 *
 * THE FALLBACK. The provider/backend test classifies a directory by what it
 * DECLARES, so a root that declares neither is invisible to it — and that
 * absence is precisely what the version-requirement rules exist to report. When
 * no directory in the tree looks like a root, every directory that declares
 * infrastructure and is not called as a module by another directory is treated
 * as one. `via` says which route was taken, because "it configures a provider"
 * is a false sentence about a tree that configures nothing.
 */
export interface RootClassification {
  /** the directories judged to be Terraform roots. */
  roots: ReadonlySet<string>;
  via: "provider-or-backend" | "no-root-found";
}

/** a dir that declares infrastructure — resources or module calls. Used only by
 *  the fallback, where the question is "is this a place someone runs terraform",
 *  not "what kind of module is it". */
const DECLARES_INFRA = /(?:^|\n)\s*(?:resource|module)\s+(?:"|[A-Za-z_])/;

/** normalize a POSIX path, resolving `.`/`..` segments. */
function normalizeRel(path: string): string {
  const parts: string[] = [];
  for (const seg of path.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Directories called as LOCAL modules by another directory in this tree.
 *
 * Resolved relative to the DECLARING dir, not to the repo root, so a
 * `./modules/x` written inside `env/dev` lands on `env/dev/modules/x`.
 */
export function localModuleTargets(byDir: FilesByDir): Set<string> {
  const out = new Set<string>();
  for (const [dir, files] of byDir) {
    for (const { hcl } of files) {
      for (const block of parseModuleBlocks(hcl)) {
        if (block.kind !== "local") continue;
        const raw = block.source.replace(/\\/g, "/");
        out.add(normalizeRel(dir ? `${dir}/${raw}` : raw));
      }
    }
  }
  return out;
}

/** an already-read tree grouped by directory, sorted by dir. */
export type FilesByDir = [string, SourceFile[]][];

/** group an already-read tree by directory, sorted by dir. */
export function groupFilesByDir(files: readonly SourceFile[]): FilesByDir {
  const byDir = new Map<string, SourceFile[]>();
  for (const entry of files) pushInto(byDir, dirOf(entry.path), entry);
  return [...byDir.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/** Classify every directory in an already-read tree as root or not. Pure. */
export function classifyRootDirs(byDir: FilesByDir): RootClassification {
  const combinedOf = new Map(byDir.map(([dir, f]) => [dir, f.map((s) => s.hcl).join("\n")]));

  const declared = byDir
    .filter(([dir]) => {
      const r = isRootModuleHcl(combinedOf.get(dir) ?? "");
      return r.hasProviderConfig || r.hasBackend;
    })
    .map(([dir]) => dir);
  if (declared.length > 0) {
    return { roots: new Set(declared), via: "provider-or-backend" };
  }

  const moduleTargets = localModuleTargets(byDir);
  const fallback = byDir
    .filter(([dir]) => !moduleTargets.has(dir) && DECLARES_INFRA.test(combinedOf.get(dir) ?? ""))
    .map(([dir]) => dir);
  return { roots: new Set(fallback), via: "no-root-found" };
}

// --- environment / region fan-out --------------------------------------

// tokens that mark an environment twin when they appear as a whole path segment
// or a `<token>.tfvars` filename. Lowercased; matched exactly against a segment.
const ENV_TOKENS = new Set([
  "dev",
  "develop",
  "development",
  "stg",
  "stage",
  "staging",
  "prod",
  "prd",
  "production",
  "test",
  "testing",
  "qa",
  "uat",
  "sandbox",
  "sbx",
  "preprod",
  "pre-prod",
  "preproduction",
  "demo",
  "nonprod",
  "non-prod",
]);

// AWS-style region segment, e.g. `eu-west-2`, `eu-west-1` — the other common
// fan-out axis (the same stack replicated per region).
const REGION_RE = /^[a-z]{2}-[a-z]+-\d$/;

export interface EnvironmentTwinGroup {
  /** the shared path shape with the env/region segment replaced by `{env}`. */
  pattern: string;
  /** the matched twins: each a dir + the environment/region token it carries. */
  members: { dir: string; environment: string }[];
}

/**
 * Detect environment/region TWINS among a set of repo-relative paths (root dirs
 * and/or `*.tfvars` files): parallel stacks that differ only by an environment
 * (`dev`/`staging`/`prod`/…) or region (`eu-west-2`) segment. A fix applied to
 * one should usually be offered for its twins too (backport / fan-out).
 *
 * For each path, finds the LAST segment that is an env token or a region (a
 * `<env>.tfvars` file counts via its basename), replaces it with `{env}` to form
 * a pattern, and groups by that pattern. Only groups with ≥2 DISTINCT
 * environments are returned (a single match isn't a twin set). Pure +
 * deterministic (sorted).
 *
 * PATH NAMES ONLY — IT NEVER READS THE FILES. Two directories called `dev` and
 * `prod` are twins here even when they contain entirely unrelated stacks, and
 * `tenants/acme` / `tenants/globex` are not twins however identical they are,
 * because neither carries a token from [[ENV_TOKENS]]. That is the right
 * reading for its own job — offering a fix to the sibling stacks a human
 * NAMED as environments — but it is a claim about naming, never about content.
 * Where the question is "do these directories actually declare the same
 * thing?", the answer comes from [[findConsolidationGroups]], which derives its
 * groups from the resources themselves and attaches a twin pattern only as a
 * corroborating label.
 */
export function detectEnvironmentTwins(paths: string[]): EnvironmentTwinGroup[] {
  const byPattern = new Map<string, Map<string, string>>(); // pattern → env → dir
  for (const raw of paths) {
    const path = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    const segments = path.split("/").filter(Boolean);
    // a `<env>.tfvars` filename: treat the basename (sans .tfvars) as a segment.
    const last = segments[segments.length - 1] ?? "";
    if (last.endsWith(".tfvars")) {
      segments[segments.length - 1] = last.slice(0, -".tfvars".length);
    }
    // find the LAST env/region segment (so `infra/prod/network` keys on `prod`).
    let idx = -1;
    let token = "";
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i]!.toLowerCase();
      if (ENV_TOKENS.has(seg) || REGION_RE.test(seg)) {
        idx = i;
        token = seg;
        break;
      }
    }
    if (idx === -1) continue;
    const patternSegs = [...segments];
    patternSegs[idx] = "{env}";
    const pattern = patternSegs.join("/") + (last.endsWith(".tfvars") ? ".tfvars" : "");
    const map = byPattern.get(pattern) ?? new Map<string, string>();
    if (!map.has(token)) map.set(token, path);
    byPattern.set(pattern, map);
  }
  const groups: EnvironmentTwinGroup[] = [];
  for (const [pattern, envMap] of byPattern) {
    if (envMap.size < 2) continue;
    const members = [...envMap.entries()]
      .map(([environment, dir]) => ({ dir, environment }))
      .sort((a, b) => a.environment.localeCompare(b.environment));
    groups.push({ pattern, members });
  }
  return groups.sort((a, b) => a.pattern.localeCompare(b.pattern));
}

const TerraformRootsParams = type({});

export function TerraformRootsTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_roots",
    description:
      "Discover the Terraform ROOT modules in the repo — the dirs you'd run `terraform init/plan/apply` in " +
      "(they configure a `provider` or a `backend`), as opposed to child modules under `modules/`. A repo " +
      "can have several (e.g. `terraform/` and `terraform/core/`). `terraform_scan` already scans the whole " +
      "tree, but `terraform_plan`/`terraform_validate` act on one dir — run them once PER ROOT (set the " +
      "`cwd` accordingly) when there is more than one, so each root's real-world effect is checked. Returns " +
      "an empty list when no root is detected (then treat the scan `cwd` as the single root).",
    parameters: TerraformRootsParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const roots = discoverTerraformRoots(cwd);
      // parallel per-environment/region stacks among the roots; a fix to
      // one twin should usually be offered for the others.
      const twins = detectEnvironmentTwins(roots.map((r) => r.dir).filter(Boolean));
      log.info(
        `» terraform_roots: ${roots.length} root(s) [${roots.map((r) => r.dir || ".").join(", ")}]` +
          (twins.length ? `, ${twins.length} env-twin group(s)` : ""),
      );
      return {
        ok: true,
        root_count: roots.length,
        roots: roots.map((r) => ({
          dir: r.dir || ".",
          has_backend: r.hasBackend,
          has_provider_config: r.hasProviderConfig,
          tf_file_count: r.tfFileCount,
        })),
        // environment/region twin groups (≥2 stacks differing only by an
        // env/region segment). Empty when there are none.
        environment_twins: twins,
        note:
          roots.length > 1
            ? "Multiple roots — terraform_plan/terraform_validate run per root automatically. " +
              (twins.length
                ? "Detected environment twins: a fix to one stack should usually be offered for its twins."
                : "")
            : "Single root (or none detected) — the scan cwd is the root.",
      };
    }),
  });
}
