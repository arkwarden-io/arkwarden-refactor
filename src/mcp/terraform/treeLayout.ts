/**
 * Which root module each directory and variable file belongs to.
 *
 * Two jobs need it. trivy and checkov evaluate variables, so a value set in a
 * `.tfvars` file — an open CIDR, a public flag — is a finding only when the
 * scan loads that file, and loads it for the root that uses it rather than for
 * every root in the tree. And a pull-request review only needs to scan the
 * roots a change can reach: a root none of whose files, local modules or
 * variable files changed has the same findings on both sides of the PR.
 *
 * Terraform loads `terraform.tfvars` and `*.auto.tfvars` from the root module's
 * own directory by itself. Any other variable file — `prod.tfvars` next to the
 * root, `envs/prod/vars/prod.tfvars`, `config/staging.tfvars` — is passed with
 * `-var-file`, so its root is not written anywhere a scan can read. It is
 * matched by the variables it sets, then by where it lives; a file that could
 * belong to several roots is left out and reported rather than guessed, and
 * `var_files` names its root explicitly.
 */
import { join, posix } from "node:path";
import { parseModuleBlocks } from "#app/mcp/modules";
import { skipNonCode } from "#app/mcp/terraform/hcl";
import { resolveRoots } from "#app/mcp/terraform/paths";
import { compareText } from "#app/mcp/terraform/text";
import { TreeSnapshot } from "#app/mcp/treeSnapshot";

/** The variable files Terraform loads by itself in a root module, in its order. */
const AUTO_TFVARS = /^(?:terraform\.tfvars|.+\.auto\.tfvars)(?:\.json)?$/;

/** A variable file assigned to a root by the `var_files` setting. */
export interface VarFileMapping {
  /** the root module's directory, relative to the scan directory ("" = itself) */
  root: string;
  /** the variable file, relative to the scan directory */
  file: string;
}

export interface RootLayout {
  /** the root module's directory, relative to the scan directory ("" = itself) */
  dir: string;
  /** the root's directory and every local module directory it calls, transitively */
  closure: string[];
  /** the variable files Terraform loads by itself, in its load order */
  autoVarFiles: string[];
  /** variable files passed with `-var-file`: from `var_files`, or matched to this root */
  varFiles: string[];
  /** the root's configuration and its modules', for finding files it reads by name */
  source: string;
}

export interface TreeLayout {
  roots: RootLayout[];
  /** every directory that holds Terraform configuration */
  tfDirs: string[];
  /** variable files no root could be matched to, and why */
  unmatched: { file: string; reason: string }[];
}

const CONFIG_SUFFIXES = [".tf", ".tf.json", ".tofu"] as const;

function dirOf(file: string): string {
  const d = posix.dirname(file);
  return d === "." ? "" : d;
}

/** `dir/rel` resolved; null when it climbs out of the scan directory. */
function joinRel(dir: string, rel: string): string | null {
  const joined = posix.normalize(dir ? `${dir}/${rel}` : rel);
  if (joined === "." || joined === "./") return "";
  if (joined === ".." || joined.startsWith("../")) return null;
  return joined.replace(/^\.\//, "").replace(/\/$/, "");
}

function read(snap: TreeSnapshot, cwd: string, rel: string): string {
  // capped: an oversize file reads as empty, the same as an unreadable one
  return snap.text(join(cwd, rel)) ?? "";
}

/** True when `dir` is `ancestor` or lies beneath it. */
export function isWithin(dir: string, ancestor: string): boolean {
  return ancestor === "" || dir === ancestor || dir.startsWith(`${ancestor}/`);
}

/** Local module sources and declared variable names of one directory's configuration. */
function dirFacts(
  snap: TreeSnapshot,
  cwd: string,
  files: string[],
): { modules: string[]; variables: Set<string> } {
  const modules: string[] = [];
  const variables = new Set<string>();
  for (const file of files) {
    const text = read(snap, cwd, file);
    if (file.endsWith(".json")) {
      try {
        const doc = JSON.parse(text) as Record<string, unknown>;
        for (const name of Object.keys((doc.variable as object | undefined) ?? {})) {
          variables.add(name);
        }
        for (const block of Object.values((doc.module as object | undefined) ?? {})) {
          const source = (block as { source?: unknown }).source;
          if (typeof source === "string" && /^\.\.?\//.test(source)) modules.push(source);
        }
      } catch {
        // configuration that does not parse declares nothing we can use
      }
      continue;
    }
    for (const block of parseModuleBlocks(text)) {
      if (block.kind === "local") modules.push(block.source);
    }
    for (const m of text.matchAll(/(?:^|\n)\s*variable\s+"?([A-Za-z0-9_-]+)"?/g)) {
      if (m[1]) variables.add(m[1]);
    }
  }
  return { modules, variables };
}

/** The names a variable file assigns at its top level. */
export function varFileKeys(text: string, json: boolean): string[] {
  if (json) {
    try {
      const doc = JSON.parse(text) as unknown;
      return doc && typeof doc === "object" && !Array.isArray(doc) ? Object.keys(doc) : [];
    } catch {
      return [];
    }
  }
  const keys: string[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const skip = skipNonCode(text, i);
    if (skip) {
      i = skip.end;
      continue;
    }
    const ch = text[i] as string;
    if ("{[(".includes(ch)) depth++;
    else if ("}])".includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[A-Za-z_]/.test(ch) && !/[\w-]/.test(text[i - 1] ?? "")) {
      const m = /^([A-Za-z_][\w-]*)[ \t]*=(?!=)/.exec(text.slice(i, i + 200));
      if (m?.[1]) {
        keys.push(m[1]);
        i += m[0].length - 1;
      }
    }
  }
  return keys;
}

const tokens = (path: string): string[] =>
  path
    .replace(/\.auto\.tfvars(?:\.json)?$|\.tfvars(?:\.json)?$/, "")
    .toLowerCase()
    .split(/[-_./]+/)
    .filter(Boolean);

/**
 * The root a `-var-file` file belongs to, or why none could be chosen. A
 * candidate declares at least half of the variables the file sets. Among
 * several, the deepest one the file lives inside wins, then the one whose path
 * shares the most words with the file's (`config/staging.tfvars` and
 * `envs/staging`), then a root at the top of the tree.
 */
function matchRoot(
  file: string,
  keys: string[],
  roots: { dir: string; variables: Set<string> }[],
): { root: string } | { reason: string } {
  if (keys.length === 0) return { reason: "it sets no variables" };
  const candidates = roots.filter((r) => {
    const declared = keys.filter((k) => r.variables.has(k)).length;
    return declared > 0 && declared * 2 >= keys.length;
  });
  if (candidates.length === 0) return { reason: "no root module declares its variables" };
  if (candidates.length === 1) return { root: (candidates[0] as { dir: string }).dir };
  const dir = dirOf(file);
  const inside = candidates
    .filter((r) => r.dir !== "" && isWithin(dir, r.dir))
    .sort((a, b) => b.dir.length - a.dir.length);
  if (inside[0]) return { root: inside[0].dir };
  const words = new Set(tokens(file));
  const scored = candidates
    .map((r) => ({ dir: r.dir, score: tokens(r.dir).filter((t) => words.has(t)).length }))
    .sort((a, b) => b.score - a.score);
  if (scored[0] && scored[0].score > 0 && scored[0].score !== scored[1]?.score) {
    return { root: scored[0].dir };
  }
  const top = candidates.find((r) => r.dir === "");
  if (top) return { root: "" };
  return {
    reason: `it fits several root modules (${candidates.map((r) => r.dir).join(", ")}) — name its root in var_files`,
  };
}

/** Terraform's load order: terraform.tfvars, terraform.tfvars.json, then *.auto.tfvars by name. */
function autoOrder(files: string[]): string[] {
  const first = files.filter((f) => posix.basename(f).startsWith("terraform.tfvars")).sort();
  const rest = files.filter((f) => !posix.basename(f).startsWith("terraform.tfvars"));
  return [...first, ...rest.sort((a, b) => compareText(posix.basename(a), posix.basename(b)))];
}

/** The tree's root modules, what each reaches, and the variable files each loads. */
export function treeLayout(
  cwd: string,
  explicit: readonly VarFileMapping[] = [],
  snap: TreeSnapshot = new TreeSnapshot(),
): TreeLayout {
  const filesByDir = new Map<string, string[]>();
  for (const suffix of CONFIG_SUFFIXES) {
    for (const file of snap.walk(cwd, suffix).files) {
      const dir = dirOf(file);
      filesByDir.set(dir, [...(filesByDir.get(dir) ?? []), file]);
    }
  }
  const tfDirs = [...filesByDir.keys()].sort();
  const facts = new Map(tfDirs.map((d) => [d, dirFacts(snap, cwd, filesByDir.get(d) ?? [])]));
  const modulesOf = (dir: string): string[] =>
    (facts.get(dir)?.modules ?? [])
      .map((source) => joinRel(dir, source))
      .filter((d): d is string => d !== null && facts.has(d));

  const rootDirs = resolveRoots(cwd, snap).map((r) => r.relDir);
  const closures = new Map<string, string[]>();
  for (const root of rootDirs) {
    const seen = new Set<string>([root]);
    const queue = [root];
    for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
      for (const next of modulesOf(dir)) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    closures.set(root, [...seen].sort());
  }
  const rootSet = new Set(rootDirs);
  const moduleDirs = new Set([...closures.values()].flat().filter((d) => !rootSet.has(d)));

  const varFiles = [
    ...snap.walk(cwd, ".tfvars").files,
    ...snap.walk(cwd, ".tfvars.json").files,
  ].sort();
  const auto = new Map<string, string[]>();
  const passed = new Map<string, string[]>();
  const unmatched: TreeLayout["unmatched"] = [];
  const add = (m: Map<string, string[]>, root: string, file: string) => {
    const list = m.get(root) ?? [];
    if (!list.includes(file)) m.set(root, [...list, file]);
  };

  const named = new Set<string>();
  for (const { root, file } of explicit) {
    const r = joinRel("", root);
    const f = joinRel("", file);
    if (r === null || f === null || !rootSet.has(r)) {
      unmatched.push({
        file,
        reason: `var_files names ${root || "."}, which is not a root module`,
      });
      continue;
    }
    named.add(f);
    add(passed, r, f);
  }

  const variablesOf = rootDirs.map((dir) => ({
    dir,
    variables: facts.get(dir)?.variables ?? new Set<string>(),
  }));
  for (const file of varFiles) {
    if (named.has(file)) continue;
    const dir = dirOf(file);
    if (rootSet.has(dir) && AUTO_TFVARS.test(posix.basename(file))) {
      add(auto, dir, file);
      continue;
    }
    // a module's own example values are not any root's
    if (moduleDirs.has(dir)) continue;
    const match = matchRoot(
      file,
      varFileKeys(read(snap, cwd, file), file.endsWith(".json")),
      variablesOf,
    );
    if ("root" in match) add(passed, match.root, file);
    else unmatched.push({ file, reason: match.reason });
  }

  const roots = rootDirs.map((dir) => {
    const closure = closures.get(dir) ?? [dir];
    return {
      dir,
      closure,
      autoVarFiles: autoOrder(auto.get(dir) ?? []),
      varFiles: passed.get(dir) ?? [],
      source: closure
        .flatMap((d) => filesByDir.get(d) ?? [])
        .map((f) => read(snap, cwd, f))
        .join("\n"),
    };
  });
  return { roots, tfDirs, unmatched };
}

/** `root=file` lines (the `var_files` setting) as mappings; malformed lines are reported. */
export function parseVarFileMappings(raw: string | undefined): {
  mappings: VarFileMapping[];
  invalid: string[];
} {
  const mappings: VarFileMapping[] = [];
  const invalid: string[] = [];
  for (const entry of (raw ?? "").split(/[\n,]/)) {
    const line = entry.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    const root = line.slice(0, eq).trim();
    const file = line.slice(eq + 1).trim();
    if (eq === -1 || !file) invalid.push(line);
    else mappings.push({ root: root === "." ? "" : root, file });
  }
  return { mappings, invalid };
}

/** Settings files that can change any finding in the tree. */
const SCANNER_SETTINGS =
  /^(?:\.checkov\.ya?ml|\.trivyignore(?:\.yaml)?|trivy\.ya?ml|\.tflint\.hcl|\.arkwarden(?:\.baseline)?\.(?:ya?ml|json)|\.terraformrc|terraform\.rc)$/;

/**
 * The directories a pull request's scan must cover, from the layouts of both
 * sides and the files it changed (relative to the scan directory). A root is
 * reached when a changed file lies in a directory of its closure, is one of
 * its variable files, or is named in its configuration (a policy read with
 * `file()`, wherever it lives); every directory of a reached root's closure is kept.
 * A changed configuration file no root reaches keeps its own directory, as a
 * whole-tree scan would have scanned it. Null — scan everything — when a
 * scanner or ArkWarden settings file changed.
 */
export function scopeFor(
  layouts: readonly TreeLayout[],
  changed: Iterable<string>,
): string[] | null {
  const keep = new Set<string>();
  const tfDirs = new Set(layouts.flatMap((l) => l.tfDirs));
  for (const raw of changed) {
    const file = raw.replace(/\\/g, "/");
    const dir = dirOf(file);
    const name = posix.basename(file);
    const isConfig = CONFIG_SUFFIXES.some((s) => name.endsWith(s));
    let reached = false;
    for (const layout of layouts) {
      for (const root of layout.roots) {
        // a closure directory itself, not what lies beneath it: a module at the
        // top of the tree would otherwise reach every root for any file at all
        const hit =
          root.closure.includes(dir) ||
          root.autoVarFiles.includes(file) ||
          root.varFiles.includes(file) ||
          (!isConfig && root.source.includes(name));
        if (hit) {
          for (const d of root.closure) keep.add(d);
          reached = true;
        }
      }
    }
    if (reached) continue;
    if (isConfig && tfDirs.has(dir)) keep.add(dir);
    else if (SCANNER_SETTINGS.test(name)) return null;
  }
  return [...keep].sort();
}

/**
 * The directories to leave out of a scan that should cover only `keep`: every
 * configuration directory that is neither kept nor above a kept one, and only
 * the topmost of those, since skipping a directory skips what is beneath it.
 */
export function skipDirsFor(tfDirs: readonly string[], keep: readonly string[]): string[] {
  const kept = new Set(keep);
  const skip = tfDirs.filter((d) => d !== "" && !kept.has(d) && !keep.some((k) => isWithin(k, d)));
  return skip.filter((d) => !skip.some((o) => o !== d && isWithin(d, o))).sort();
}
