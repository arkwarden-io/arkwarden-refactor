import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveWithinCwd } from "@infraweaver-io/sandbox/pathSafety";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { log } from "#app/utils/cli";

/**
 * Terraform module support (module catalogue). Two related capabilities:
 *
 *  - **Module catalogue** — an operator-curated list of approved modules (a
 *    registry module like `terraform-aws-modules/vpc/aws`, or one of the org's
 *    own/house modules at a local path) that a fix/generation should PREFER over
 *    hand-rolling raw resources. Surfaced by `list_modules`.
 *  - **Module-source-aware fixes** — parse the repo's `module "x" { source = … }`
 *    blocks into a call-graph so a concern inside a *local* module is fixed at
 *    its SOURCE once (not patched at every call site), while a concern that would
 *    require editing a *registry/remote* module is flagged as out-of-repo.
 *    Surfaced by `terraform_module_graph`.
 *
 * The parsing is pure (no subprocess) and unit-tested; the tools just read files.
 */

// --- module catalogue ------------------------------------------------------

export interface ModuleCatalogueEntry {
  /** the local name to use in a `module "<name>"` block. */
  name: string;
  /** the `source` value, e.g. `terraform-aws-modules/vpc/aws` or `./modules/vpc`. */
  source: string;
  /** optional version constraint for a registry module. */
  version: string | null;
  /** classification of the source (registry / local / git / remote). */
  kind: ModuleSourceKind;
}

/** a version-looking token: `~> 5.0`, `>= 1.2`, `1.0.0`, `v2`, `< 4`. */
function looksLikeVersion(token: string): boolean {
  return /^[v~^]?[<>=]*\s*\d/.test(token) || /^[<>=]/.test(token);
}

/** derive a stable module name from a source when none was given. The most
 * meaningful name is the `//subdir`'s last segment when present
 * (`…/modules.git//aws/kms` → `kms`, `terraform-aws-modules/cloudwatch/aws//modules/log-group`
 * → `log-group`); else the registry module name; else the last path segment. */
function deriveName(source: string): string {
  const parsed = splitModuleSource(source);
  if (parsed.subdir) {
    const seg = parsed.subdir.split("/").filter(Boolean).pop();
    if (seg) return seg.replace(/[^A-Za-z0-9_-]/g, "_");
  }
  const cleaned = parsed.base.replace(/\.git$/, "").replace(/\/+$/, "");
  const registry = cleaned.match(
    /^(?:[^/]+\/)?([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/,
  );
  if (registry) return registry[2]!;
  const seg = cleaned.split(/[/]/).filter(Boolean).pop() ?? source;
  return seg.replace(/[^A-Za-z0-9_-]/g, "_");
}

// "dynamic" = the `source` is an EXPRESSION, not a string literal (Terraform
// 1.15 allows const variables in module source/version; OpenTofu has had early
// evaluation since 1.8). We cannot know what it resolves to without init-time
// values, so it must never be matched against the catalogue, never classified
// as external, and never silently dropped — it degrades to "dynamic —
// unresolved", stated rather than guessed.
export type ModuleSourceKind = "local" | "registry" | "git" | "remote" | "unknown" | "dynamic";

export interface ParsedModuleSource {
  /** the full original source string. */
  raw: string;
  /** the source with the `//subdir` selector and `?query` stripped. */
  base: string;
  /** the `//subdir` path within the module repo/package, or null. */
  subdir: string | null;
  /** the `?ref=` revision (git tag/branch/commit), or null. This is how git
   * modules PIN a version — Terraform has no `version` attribute for them. */
  ref: string | null;
  kind: ModuleSourceKind;
}

/**
 * Split a Terraform module `source` into its base, `//subdir` selector, and
 * `?ref=` revision — the three parts Terraform's go-getter syntax composes
 * (`git::https://host/repo.git//subdir?ref=v1`,
 * `terraform-aws-modules/cloudwatch/aws//modules/log-group`). The `//` separator
 * is the one NOT part of a `://` scheme. Pure; underpins classification + the
 * version a git module is pinned at.
 */
export function splitModuleSource(raw: string): ParsedModuleSource {
  let rest = raw.trim();

  // `?query` → pull out ref=.
  let ref: string | null = null;
  const q = rest.indexOf("?");
  if (q >= 0) {
    const query = rest.slice(q + 1);
    rest = rest.slice(0, q);
    const refMatch = query.match(/(?:^|&)ref=([^&]+)/);
    if (refMatch) {
      try {
        ref = decodeURIComponent(refMatch[1]!);
      } catch {
        ref = refMatch[1]!;
      }
    }
  }

  // `//subdir` — the first `//` that isn't the `://` of a scheme.
  let subdir: string | null = null;
  const sep = rest.match(/(?<!:)\/\//);
  if (sep && sep.index !== undefined) {
    subdir = rest.slice(sep.index + 2) || null;
    rest = rest.slice(0, sep.index);
  }

  return { raw, base: rest, subdir, ref, kind: classifyBase(rest) };
}

/** classify a source's BASE (no subdir/query). */
function classifyBase(base: string): ModuleSourceKind {
  const s = base.trim();
  if (!s) return "unknown";
  if (s.startsWith("./") || s.startsWith("../") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s)) {
    return "local";
  }
  if (
    s.startsWith("git::") ||
    s.startsWith("git@") ||
    /(?:^|\/)github\.com\//.test(s) ||
    /\.git$/.test(s) ||
    s.includes("bitbucket.org") ||
    s.startsWith("hg::")
  ) {
    return "git";
  }
  if (/^(?:s3|gcs|http|https|mercurial|oci)[:]/.test(s)) {
    return "remote";
  }
  // host-prefixed or bare registry shorthand: [host/]namespace/name/provider
  if (/^(?:[A-Za-z0-9.-]+\/)?[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(s)) {
    return "registry";
  }
  return "unknown";
}

/**
 * Classify a Terraform module `source` string (the full value, including any
 * `//subdir` / `?ref=`). Mirrors Terraform's own source resolution: a
 * `./`/`../`/absolute path is LOCAL; a `git::`/`github.com`/`.git`/`bitbucket.org`
 * source is GIT; an `s3::`/`gcs::`/`http(s)` archive is REMOTE; a bare
 * `namespace/name/provider` (optionally host-prefixed, optionally with a
 * `//submodule` path) is a REGISTRY ref.
 */
export function classifyModuleSource(source: string): ModuleSourceKind {
  return splitModuleSource(source).kind;
}

/**
 * Parse the operator's `module_catalogue` input into structured entries. Accepts
 * newline- and/or comma-separated entries, each:
 *   `[name=]<source>[ <version>]`
 * e.g. `vpc=terraform-aws-modules/vpc/aws ~> 5.0`, `terraform-aws-modules/s3-bucket/aws`,
 * `./modules/networking`. Name is optional (derived from the source when absent);
 * version applies to registry sources.
 */
export function parseModuleCatalogue(raw: string | undefined): ModuleCatalogueEntry[] {
  if (!raw) return [];
  const out: ModuleCatalogueEntry[] = [];
  const seen = new Set<string>();
  for (const piece of raw.split(/[\n,]+/)) {
    const entry = piece.trim();
    if (!entry) continue;
    // optional `name=` prefix: the part before `=` must be a bare identifier
    // (no `/`, so a registry source's slashes aren't mistaken for a name split).
    let body = entry;
    let name: string | null = null;
    const eq = entry.indexOf("=");
    if (eq > 0) {
      const lhs = entry.slice(0, eq).trim();
      if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(lhs)) {
        name = lhs;
        body = entry.slice(eq + 1).trim();
      }
    }
    // split source and optional trailing version constraint on whitespace.
    const parts = body.split(/\s+/);
    let source = parts[0] ?? "";
    let version: string | null = null;
    if (parts.length > 1 && looksLikeVersion(parts.slice(1).join(" "))) {
      version = parts.slice(1).join(" ");
    } else if (parts.length > 1) {
      source = parts.join(" ");
    }
    if (!source) continue;
    const parsed = splitModuleSource(source);
    // a git module pins its version via `?ref=` (no `version` attribute), so
    // fall back to the ref when no explicit version token was given.
    const effectiveVersion = version ?? parsed.ref;
    const finalName = name ?? deriveName(source);
    const dedupeKey = `${finalName}|${source}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ name: finalName, source, version: effectiveVersion, kind: parsed.kind });
  }
  return out;
}

// --- module call-graph ---------------------------------------------

export interface ModuleBlock {
  /** the local name in `module "<name>" { … }`. */
  name: string;
  source: string;
  /** the pinned version — the `version` attribute (registry) or the git `?ref=`
   * (git), whichever is present; null when unpinned. */
  version: string | null;
  /** the `//subdir` selector within the module package, or null. */
  subdir: string | null;
  kind: ModuleSourceKind;
  /** the file the `module` block was declared in (repo-relative). */
  declaredIn: string;
}

/**
 * Parse every `module "<name>" { … }` block in some HCL into its name, source,
 * pinned version, and subdir. Brace-matched so nested blocks (e.g. a
 * `providers = { … }` map inside the module block) don't confuse it. The version
 * comes from the `version` attribute (registry modules) OR the source's `?ref=`
 * (git modules), so a git-pinned module isn't reported as unpinned. `declaredIn`
 * is filled by the caller; here it's "".
 */
export function parseModuleBlocks(hcl: string): ModuleBlock[] {
  const out: ModuleBlock[] = [];
  const re = /module\s+"([^"]+)"\s*\{/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const name = m[1]!;
    const braceStart = re.lastIndex - 1;
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < hcl.length; i++) {
      if (hcl[i] === "{") depth++;
      else if (hcl[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    const body = hcl.slice(braceStart + 1, end);
    const source = body.match(/(?:^|\n)\s*source\s*=\s*"([^"]+)"/)?.[1] ?? "";
    const versionAttr = body.match(/(?:^|\n)\s*version\s*=\s*"([^"]+)"/)?.[1] ?? null;
    re.lastIndex = end + 1;
    if (!source) {
      // TF 1.15 / OpenTofu: `source` may be an expression (a const variable).
      // A block with a NON-literal source used to vanish from the graph here —
      // invisible to the catalogue, the call-graph and the fix router. Degrade
      // to an explicit "dynamic" entry instead: the expression text is carried
      // as the source so a reader can see WHAT didn't resolve.
      const dynamic = body.match(/(?:^|\n)\s*source\s*=\s*([^\s"][^\n]*)/)?.[1]?.trim();
      if (dynamic) {
        out.push({
          name,
          source: dynamic,
          version: versionAttr,
          subdir: null,
          kind: "dynamic",
          declaredIn: "",
        });
      }
      continue;
    }
    const parsed = splitModuleSource(source);
    out.push({
      name,
      source,
      version: versionAttr ?? parsed.ref,
      subdir: parsed.subdir,
      kind: parsed.kind,
      declaredIn: "",
    });
  }
  return out;
}

export interface ModuleGraph {
  /** every `module` block found, with its classified source. */
  modules: ModuleBlock[];
  /** local module source dirs (repo-relative), each with the caller files that
   * reference it — fix a concern in one of these dirs ONCE at the source. */
  localModuleDirs: { dir: string; callers: string[] }[];
  /** count of registry/git/remote module references — concerns that live inside
   * one of these are NOT editable in this repo (open an issue instead). */
  externalCount: number;
}

// per-file byte cap for HCL reads. real .tf files are a few KB; anything this
// large is generated or hostile, and concatenating unbounded files risks V8's
// ~1 GiB string limit — an OOM-crash vector on attacker-supplied repos. an
// oversize file is skipped exactly like an unreadable one.
export const MAX_TF_FILE_BYTES = 5 * 1024 * 1024;
// aggregate cap for call sites that concatenate many files into one string.
export const MAX_TF_TOTAL_BYTES = 50 * 1024 * 1024;

/** read a text file, returning null for unreadable OR oversize (> cap bytes)
 * files — the byte-cap complement of the walk's "unreadable ⇒ skip". */
export function readTextCapped(path: string, cap = MAX_TF_FILE_BYTES): string | null {
  try {
    if (statSync(path).size > cap) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// directories never worth descending into when walking for `.tf` (caches, VCS,
// venvs, deps). Keeps the recursive walk fast and noise-free.
const SKIP_DIRS = new Set([
  ".git",
  ".terraform",
  ".terragrunt-cache",
  ".venv",
  "venv",
  "node_modules",
  ".idea",
  ".vscode",
]);

/**
 * Recursively list `*.tf` files under `cwd`, repo-relative (POSIX), skipping
 * cache/VCS/dep dirs. Bounded by depth and a file cap so a huge monorepo can't
 * stall the walk. Real Terraform repos (e.g. example-estate) keep their root config in
 * a subdir (`terraform/`) with house modules in `terraform/modules/` and even a
 * second root (`terraform/core/`) — a single-level read misses all of that, so
 * we walk the tree.
 */
export function walkTfFiles(cwd: string, maxDepth = 8, cap = 2000): string[] {
  return walkFilesBySuffix(cwd, ".tf", maxDepth, cap);
}

/**
 * The same bounded walk for any file suffix. `.tfquery.hcl` (Terraform 1.14
 * query files) lives outside `*.tf` deliberately — it is discovery input, not
 * managed configuration — so it needs its own walk rather than a widened `.tf`
 * one, which would sweep query files into every path that assumes "`.tf` ⇒
 * remediable".
 */
export function walkFilesBySuffix(cwd: string, suffix: string, maxDepth = 8, cap = 2000): string[] {
  const out: string[] = [];
  const visit = (dir: string, rel: string, depth: number): void => {
    if (depth > maxDepth || out.length >= cap) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= cap) return;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        visit(join(dir, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1);
      } else if (e.isFile() && e.name.endsWith(suffix)) {
        out.push(rel ? `${rel}/${e.name}` : e.name);
      }
    }
  };
  visit(cwd, "", 0);
  return out;
}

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
 * Walk `cwd` recursively and build the module call-graph across every Terraform
 * file (root + subdir roots + nested modules). A local module's dir is resolved
 * RELATIVE TO THE DECLARING FILE (`./modules/x` in `core/main.tf` → `core/modules/x`),
 * not to `cwd`, so the graph is correct for multi-root repos.
 */
export function collectModuleGraph(cwd: string): ModuleGraph {
  const modules: ModuleBlock[] = [];
  const files = walkTfFiles(cwd);
  for (const f of files) {
    const text = readTextCapped(join(cwd, f));
    if (text === null) continue;
    for (const block of parseModuleBlocks(text)) {
      modules.push({ ...block, declaredIn: f });
    }
  }
  // group local module dirs → caller files. Resolve the source against the
  // declaring file's directory so relative paths from a subdir root land right.
  const byDir = new Map<string, Set<string>>();
  let externalCount = 0;
  for (const mod of modules) {
    if (mod.kind === "local") {
      const callerDir = mod.declaredIn.includes("/")
        ? mod.declaredIn.slice(0, mod.declaredIn.lastIndexOf("/"))
        : "";
      const raw = mod.source.replace(/\\/g, "/");
      const dir = normalizeRel(callerDir ? `${callerDir}/${raw}` : raw);
      const set = byDir.get(dir) ?? new Set<string>();
      set.add(mod.declaredIn);
      byDir.set(dir, set);
    } else if (mod.kind !== "unknown" && mod.kind !== "dynamic") {
      // "dynamic" is deliberately NOT external: we don't know where it points,
      // and counting a maybe-local module as external would mis-route its fix.
      externalCount++;
    }
  }
  const localModuleDirs = [...byDir.entries()]
    .map(([dir, callers]) => ({ dir, callers: [...callers].sort() }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
  return { modules, localModuleDirs, externalCount };
}

/**
 * dependency-aware fix ordering. Order the repo's LOCAL module dirs so a
 * module that others depend on is fixed BEFORE its dependents — sequencing
 * remediation PRs so they don't conflict (a fix at a shared module source
 * propagates to callers; fixing the caller first would be redundant or clash).
 *
 * Builds edges among local module dirs: a `module` block declared inside local
 * dir A whose source resolves to local dir B means "A depends on B", so B must
 * come first. Returns a stable topological order (Kahn's algorithm, ties broken
 * by path) of the local module dirs; cycle-safe (any leftover nodes are appended
 * in sorted order). Pure. The remaining non-module (root) files are fixed after
 * every local module they call — the caller dirs are in each entry's `callers`.
 */
export function dependencyOrderedModuleDirs(graph: ModuleGraph): string[] {
  const dirs = graph.localModuleDirs.map((d) => d.dir);
  const dirSet = new Set(dirs);
  // dependsOn[A] = set of local dirs A depends on (A's blocks point at them).
  const dependsOn = new Map<string, Set<string>>();
  for (const d of dirs) dependsOn.set(d, new Set());
  for (const mod of graph.modules) {
    if (mod.kind !== "local") continue;
    // which local module dir does the DECLARING file live in? (else it's a root)
    const declDir = mod.declaredIn.includes("/")
      ? mod.declaredIn.slice(0, mod.declaredIn.lastIndexOf("/"))
      : "";
    // the MOST-SPECIFIC (longest) containing local module dir — not just the
    // first match, or a block in a nested module (`modules/net/subnet`) would be
    // mis-attributed to an outer one (`modules/net`), corrupting the order.
    const ownerDir = [...dirSet]
      .filter((d) => declDir === d || declDir.startsWith(`${d}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!ownerDir) continue; // declared in a root, not inside a local module
    // resolve the block's source dir (relative to the declaring file's dir).
    const callerDir = declDir;
    const raw = mod.source.replace(/\\/g, "/");
    const targetDir = normalizeRel(callerDir ? `${callerDir}/${raw}` : raw);
    if (dirSet.has(targetDir) && targetDir !== ownerDir) {
      dependsOn.get(ownerDir)?.add(targetDir);
    }
  }
  // Kahn: emit a dir once all dirs it depends on are emitted. Ties by path.
  const emitted: string[] = [];
  const done = new Set<string>();
  const remaining = new Set(dirs);
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((d) => [...(dependsOn.get(d) ?? [])].every((dep) => done.has(dep)))
      .sort((a, b) => a.localeCompare(b));
    if (ready.length === 0) {
      // a cycle — append the rest deterministically and stop.
      for (const d of [...remaining].sort((a, b) => a.localeCompare(b))) emitted.push(d);
      break;
    }
    for (const d of ready) {
      emitted.push(d);
      done.add(d);
      remaining.delete(d);
    }
  }
  return emitted;
}

/** true when `file` sits under one of the graph's local module dirs — i.e. a
 * concern there should be fixed at the module SOURCE (it propagates to callers). */
export function isInLocalModule(
  file: string,
  graph: ModuleGraph,
): { dir: string; callers: string[] } | null {
  const f = file.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const entry of graph.localModuleDirs) {
    if (f === entry.dir || f.startsWith(`${entry.dir}/`)) return entry;
  }
  return null;
}

// --- module interface introspection ----------------------------------------

export interface ModuleVariable {
  name: string;
  /** the `type` expression as written (`string`, `list(string)`, …), or null. */
  type: string | null;
  description: string | null;
  /** true when the variable has NO `default` (the caller must set it). */
  required: boolean;
}

export interface ModuleOutput {
  name: string;
  description: string | null;
}

export interface ModuleInterface {
  variables: ModuleVariable[];
  outputs: ModuleOutput[];
}

/** collapse every nested `{…}` span (to a fixpoint) so a `default`/`source`
 * etc. token INSIDE an object type or a nested block isn't mistaken for a
 * top-level attribute of the enclosing block. */
function stripNestedBraces(s: string): string {
  let prev: string;
  let cur = s;
  do {
    prev = cur;
    cur = cur.replace(/\{[^{}]*\}/g, " ");
  } while (cur !== prev);
  return cur;
}

/** brace-match the body of the first `<kw> "<name>" {` block at/after `from`. */
function blockBody(hcl: string, kw: string): { name: string; body: string; end: number }[] {
  const out: { name: string; body: string; end: number }[] = [];
  const re = new RegExp(`${kw}\\s+"([^"]+)"\\s*\\{`, "g");
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const name = m[1]!;
    const braceStart = re.lastIndex - 1;
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < hcl.length; i++) {
      if (hcl[i] === "{") depth++;
      else if (hcl[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    out.push({ name, body: hcl.slice(braceStart + 1, end), end });
    re.lastIndex = end + 1;
  }
  return out;
}

/**
 * Parse a module's `variable`/`output` blocks into its public interface — the
 * real names, types, descriptions, and which variables are REQUIRED (no
 * `default`). Used so a generated `module` block (or a Terratest/example
 * fixture) sets the module's ACTUAL variables instead of guessed ones. Pure;
 * brace-matched so a nested `type = object({…})` or `validation {…}` doesn't
 * confuse it.
 */
export function parseModuleInterface(hcl: string): ModuleInterface {
  const variables: ModuleVariable[] = [];
  for (const { name, body } of blockBody(hcl, "variable")) {
    // `type = <expr>` up to end-of-line (the expr can contain braces/parens).
    const typeMatch = body.match(/(?:^|\n)\s*type\s*=\s*([^\n]+)/);
    const description = body.match(/(?:^|\n)\s*description\s*=\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
    // a TOP-LEVEL `default` attribute makes the variable optional. Strip nested
    // `{…}` spans first so an object-type FIELD named `default`
    // (`type = object({ default = string })`) or a `validation {}` block isn't
    // mistaken for the attribute — that would wrongly mark a REQUIRED var optional.
    const hasDefault = /(?:^|\n)\s*default\s*=/.test(stripNestedBraces(body));
    variables.push({
      name,
      type: typeMatch ? typeMatch[1]!.trim() : null,
      description,
      required: !hasDefault,
    });
  }
  const outputs: ModuleOutput[] = [];
  for (const { name, body } of blockBody(hcl, "output")) {
    const description = body.match(/(?:^|\n)\s*description\s*=\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
    outputs.push({ name, description });
  }
  return { variables, outputs };
}

/** read a module DIR's `*.tf` (non-recursive — a module is a single dir) and
 * parse its interface. */
export function collectModuleInterface(cwd: string, moduleDir: string): ModuleInterface {
  let text = "";
  let full: string;
  if (moduleDir) {
    // Confine to the workspace so a `..`/absolute moduleDir can't read `*.tf`
    // outside the repo; an escape degrades to an empty interface, not a throw.
    try {
      full = resolveWithinCwd(cwd, moduleDir);
    } catch {
      return { variables: [], outputs: [] };
    }
  } else {
    full = cwd;
  }
  try {
    for (const f of readdirSync(full)) {
      if (!f.endsWith(".tf")) continue;
      if (text.length >= MAX_TF_TOTAL_BYTES) break;
      const t = readTextCapped(join(full, f));
      if (t !== null) text += `${t}\n`;
    }
  } catch {
    return { variables: [], outputs: [] };
  }
  return parseModuleInterface(text);
}

// --- the tools -------------------------------------------------------------

export const ListModulesParams = type({});

export function ListModulesTool(ctx: LocalToolContext) {
  return tool({
    name: "list_modules",
    description:
      "List the modules to PREFER over hand-rolling raw resources. Combines the operator-approved " +
      "`module_catalogue` input (registry modules like `terraform-aws-modules/vpc/aws` or house modules at " +
      "a local path) with `discovered_house_modules` — local modules already used in THIS repo (e.g. " +
      "`modules/cloudwatch_logs`), auto-detected from the call-graph so an existing house module is reused " +
      "with its real interface rather than re-implemented. Use a module's exact variable names and pin its " +
      "`version` (a git module's pin is its `?ref=`). When nothing is configured or discovered, fall back to " +
      "a well-maintained public registry module (pinned) or well-formed raw resources.",
    parameters: ListModulesParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const entries = parseModuleCatalogue(ctx.payload.moduleCatalogue);
      // auto-discover house modules already used in this repo (the convention
      // example-estate-style repos follow: `modules/<name>` referenced from the root).
      const graph = collectModuleGraph(cwd);
      const discovered = graph.localModuleDirs.map((d) => ({
        name: d.dir.split("/").pop() ?? d.dir,
        path: d.dir,
        callers: d.callers,
        exists: moduleDirExists(cwd, d.dir),
      }));
      log.info(
        `» list_modules: ${entries.length} catalogue module(s), ${discovered.length} discovered house module(s)`,
      );
      return toolOk({
        configured: entries.length > 0,
        modules: entries,
        discovered_house_modules: discovered,
        note:
          entries.length > 0 || discovered.length > 0
            ? "Prefer these modules (exact variable names; pin the version). Reuse a discovered house module with its real interface rather than re-implementing it."
            : "No catalogue or house modules. Prefer a well-maintained public registry module (pinned) or well-formed raw resources.",
      });
    }),
  });
}

export const TerraformModuleGraphParams = type({});

export function TerraformModuleGraphTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_graph",
    description:
      "Build the repo's module call-graph so a fix lands in the right place. Parses every " +
      '`module "x" { source = … }` block and classifies each source as local / registry / git / remote — or ' +
      "`dynamic` when the source is an expression (a Terraform 1.15 const variable): unresolvable statically, " +
      "so it is reported as such rather than matched against the catalogue or assumed external. " +
      "Returns `local_module_dirs` (each with the caller files that use it) — a concern INSIDE one of these " +
      "dirs should be fixed ONCE at the module source (the fix propagates to every caller), not patched at " +
      "each call site. A concern whose fix would require editing a registry/git/remote module is NOT " +
      "editable in this repo — open an issue naming the upstream module + version instead of attempting it.",
    parameters: TerraformModuleGraphParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const graph = collectModuleGraph(cwd);
      log.info(
        `» terraform_module_graph: ${graph.modules.length} module block(s), ` +
          `${graph.localModuleDirs.length} local dir(s), ${graph.externalCount} external`,
      );
      return toolOk({
        modules: graph.modules.map((m) => ({
          name: m.name,
          source: m.source,
          version: m.version,
          subdir: m.subdir,
          kind: m.kind,
          declared_in: m.declaredIn,
        })),
        local_module_dirs: graph.localModuleDirs,
        external_module_count: graph.externalCount,
        // fix shared/depended-on modules BEFORE their dependents so
        // sequenced remediation PRs don't conflict; advisory ordering of the
        // local module dirs (a module others depend on comes first).
        dependency_order: dependencyOrderedModuleDirs(graph),
      });
    }),
  });
}

export const TerraformModuleInterfaceParams = type({
  module_dir: type.string.describe(
    "the module's repo-relative dir (e.g. 'modules/cloudwatch_logs' or a discovered house module's path).",
  ),
});

export function TerraformModuleInterfaceTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_interface",
    description:
      "Parse a module's PUBLIC INTERFACE — its `variable`s (name, type, description, and whether each is " +
      "REQUIRED, i.e. has no default) and its `output`s — so a `module` block you write (or a Terratest " +
      "scaffold) uses the module's REAL variable names and sets every required input, instead of " +
      "guessing. Point it at a local/house module dir (from `list_modules` / `terraform_module_graph`).",
    parameters: TerraformModuleInterfaceParams,
    execute: execute(async ({ module_dir }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied module dir to the workspace so it
      // can't read `*.tf` files from outside the repo (e.g. '../../etc').
      resolveWithinCwd(cwd, module_dir);
      const iface = collectModuleInterface(cwd, module_dir);
      log.info(
        `» terraform_module_interface(${module_dir}): ${iface.variables.length} var(s), ${iface.outputs.length} output(s)`,
      );
      return {
        ok: true,
        module_dir,
        required_variables: iface.variables.filter((v) => v.required).map((v) => v.name),
        variables: iface.variables,
        outputs: iface.outputs,
      };
    }),
  });
}

/** best-effort existence check used by tests/tools — exported for reuse. */
export function moduleDirExists(cwd: string, dir: string): boolean {
  try {
    const full = join(cwd, dir);
    return existsSync(full) && statSync(full).isDirectory();
  } catch {
    return false;
  }
}
