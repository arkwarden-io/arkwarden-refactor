/**
 * Getting the two trees the proof compares: the BEFORE tree out of git, and the
 * AFTER tree off disk.
 *
 * This is the only part of the refactor engine that touches the filesystem or
 * runs a subprocess, and it is deliberately the thinnest part. Everything it
 * returns is a plain `SourceFile[]`, so every layer above it is pure and can be
 * tested against a literal tree with no repository at all.
 *
 * DEGRADING IS THE CONTRACT. A missing ref, an unavailable git, a base sha that
 * cannot be resolved — each returns null or an empty tree rather than throwing.
 * The caller then reports that it has no baseline, which is a true statement;
 * a thrown error inside a scan would lose the findings that had already been
 * gathered.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { LocalToolContext } from "#app/mcp/localContext";
import { splitModuleSource, walkTfFiles } from "#app/mcp/modules";
import { run, runWithInput } from "#app/mcp/terraform/subprocess";
import type { SourceFile } from "#app/mcp/terraform/tree";

/** read the `.tf`/`.tfvars` tree at a git ref into memory (the before-state).
 * Returns null when the ref or git is unavailable (degrade to "no baseline"). */
export function readTreeAtRef(cwd: string, ref: string): SourceFile[] | null {
  // `ls-tree` prints paths relative to `cwd` (and only the subtree under it), so
  // a run started in a subdirectory gets that subdirectory's own files. It also
  // names each blob, so the contents are read by object id, not by path: that
  // sidesteps the root-versus-cwd path rules of `git show <ref>:<path>`, and
  // `-z` keeps a non-ASCII name unquoted.
  const list = run("git", ["ls-tree", "-r", "-z", ref], cwd);
  if (list.status !== 0) return null;
  const wanted: { path: string; id: string }[] = [];
  for (const entry of list.stdout.split("\0")) {
    // `<mode> SP <type> SP <object> TAB <path>`; only the first tab splits, a
    // path may hold another
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, type, id] = entry.slice(0, tab).split(" ");
    const path = entry
      .slice(tab + 1)
      .trim()
      .replace(/\\/g, "/");
    if (type !== "blob" || !id) continue;
    if (!path.endsWith(".tf") && !path.endsWith(".tfvars")) continue;
    wanted.push({ path, id });
  }
  if (wanted.length === 0) return [];
  // one process for the whole tree, not one `git show` per file: a large estate
  // holds hundreds to thousands of files, read again for every proof
  const contents = readBlobs(
    cwd,
    wanted.map((w) => w.id),
  );
  if (!contents) return null;
  const files: SourceFile[] = [];
  wanted.forEach((w, i) => {
    const hcl = contents[i];
    if (hcl !== undefined) files.push({ path: w.path, hcl });
  });
  return files;
}

/** the text of each blob, in order (undefined for one git cannot read), from a
 * single `git cat-file --batch`; null when git itself failed. Its answer is, per
 * id, `<id> blob <bytes>\n<content>\n`, or `<id> missing\n`. */
function readBlobs(cwd: string, ids: string[]): (string | undefined)[] | null {
  const batch = runWithInput("git", ["cat-file", "--batch"], cwd, `${ids.join("\n")}\n`);
  if (batch.status !== 0) return null;
  const out = batch.stdout;
  const contents: (string | undefined)[] = [];
  let at = 0;
  for (let i = 0; i < ids.length; i++) {
    const eol = out.indexOf(0x0a, at);
    if (eol < 0) return null;
    const header = out.toString("utf8", at, eol).split(" ");
    at = eol + 1;
    if (header[1] !== "blob") {
      // `<id> missing` has no body; anything else is not a blob we asked for
      contents.push(undefined);
      continue;
    }
    const size = Number(header[2]);
    if (!Number.isInteger(size) || size < 0 || at + size > out.length) return null;
    contents.push(out.toString("utf8", at, at + size));
    // the body is followed by one newline of its own
    at += size + 1;
  }
  return contents;
}

/** read the working-tree `.tf`/`.tfvars` files on disk (the after-state) —
 * the working tree, including the agent's uncommitted edits. */
export function readWorkingTree(cwd: string): SourceFile[] {
  const files: SourceFile[] = [];
  for (const rel of walkTfFiles(cwd)) {
    if (!rel.endsWith(".tf") && !rel.endsWith(".tfvars")) continue;
    try {
      files.push({
        path: rel.replace(/\\/g, "/"),
        hcl: readFileSync(join(cwd, rel), "utf8"),
      });
    } catch {
      /* skip unreadable file */
    }
  }
  return files;
}

/**
 * A stable digest of the Terraform tree, so a reading taken by one tool can be
 * recognised as stale by another.
 *
 * `terraform_plan` and `terraform_equivalence_check` both read the WORKING TREE,
 * and the agent edits between them. A commit sha cannot express that — the
 * uncommitted state is the point — so the fingerprint is over the file set the
 * proof actually compares. Both directions of staleness mislead: pairs derived
 * from a since-fixed tree would decline a correct refactor, and pairs from a
 * since-broken one would report the proof as plan-corroborated when the plan
 * never saw the code being proven.
 */
export function workingTreeFingerprint(files: SourceFile[]): string {
  const h = createHash("sha256");
  // NUL delimits, for the same reason [[qualify]] uses it: it is the one byte a
  // path or an HCL body cannot contain, so two different trees can never hash
  // the same by running one field into the next.
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path, "en"))) {
    h.update(f.path);
    h.update("\u0000");
    h.update(f.hcl);
    h.update("\u0000");
  }
  return h.digest("hex");
}

/** the mode that remediates AND refactors on one branch — its refactor half is
 * measured against the COMMITTED fix, not the run-start commit (see below). */
const REMEDIATE_AND_REFACTOR_MODE = "RemediateAndRefactor";

/** resolve the commit the refactor's equivalence is measured against. Normally
 * the run-start commit (mirrors guardrails.runStartSha), so the before-tree is
 * exactly the state this run began from. In the combined Remediate+Refactor mode
 * the remediation fix is COMMITTED before the refactor begins, so the baseline is
 * that post-fix commit (the current HEAD): the fix's argument changes are the
 * refactor's starting point and must NOT be counted against its equivalence. */
export function resolveBaseSha(ctx: LocalToolContext, cwd: string): string | null {
  if (ctx.toolState.selectedMode === REMEDIATE_AND_REFACTOR_MODE) {
    const r = run("git", ["rev-parse", "HEAD"], cwd);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  const head = ctx.toolState.initialHead;
  if (!head) return null;
  const ref = ctx.toolState.initialSha ?? (head.kind === "branch" ? head.name : head.sha);
  const r = run("git", ["rev-parse", ref], cwd);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** files changed (tracked) between the base commit and the working tree. */
export function changedFilesSinceBase(cwd: string, base: string): string[] {
  // `--relative` so the list is relative to `cwd`, like the `fmt` output it is
  // compared with; `-z` so a non-ASCII path is not quoted.
  const r = run("git", ["diff", "--name-only", "--relative", "-z", base], cwd);
  if (r.status !== 0) return [];
  return r.stdout
    .split("\0")
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter(Boolean);
}

// --- fetched module content ---------------------------------------------------
//
// A `git::`-sourced module has no `.tf` files in the working tree, so a static
// read cannot attribute its resources — which made adopting an org-repo module
// (the mode's b.1 path) unprovable by the proof the mode itself demands: the
// conversion always read as the cluster being DELETED. But by the time the
// proof runs, `terraform init -backend=false` has already fetched the module at
// its pinned ref into `.terraform/modules/`, and `modules.json` records which
// directory holds which source. Reading that back gives the proof the module's
// real resources without any network of its own: the fetch already happened,
// authenticated by the same credentials validate used.
//
// GIT SOURCES ONLY, deliberately — plus the local modules nested INSIDE a
// fetched git package, which the manifest lists as their own entries. A
// registry module resolves during init too, but adopting a third-party module
// is the b.4 path — behaviour-altering by construction, proven by a reviewed
// plan delta or shipped `proposed — unproven`, never by this equivalence
// claim. Widening the static proof to registry content would quietly change
// that contract, so it is not done here.
//
// FAIL-SAFE BY ABSENCE. No `.terraform` (init never ran, or fetch failed —
// offline, bad credentials, deleted repo) simply means no entries: the git
// call stays unattributable, the conversion reads as a resource-set change,
// and the proof declines exactly as it always did.

/** fetched module content, keyed for the attribution walk. */
export interface FetchedModules {
  /** every fetched git module's `.tf` files, repo-relative posix paths under
   *  `.terraform/modules/` — injected into BOTH attribution trees so a call
   *  present on either side resolves to the same content. */
  files: SourceFile[];
  /** verbatim module source string (ref included) → the repo-relative dir
   *  holding its fetched content. Matching on the FULL string is the point: a
   *  ref change between the two trees must NOT silently resolve to one side's
   *  content and wash out as "no change". */
  bySource: Map<string, string>;
  /** every fetched dir — treated as a module dir, never a root, even in a tree
   *  where nothing calls it (the before tree of an adoption). */
  dirs: Set<string>;
}

const NO_FETCHED: FetchedModules = { files: [], bySource: new Map(), dirs: new Set() };

/** how deep to look for roots carrying a `.terraform` dir. Mirrors the tf-file
 *  walk bound: real repos nest roots a few levels down, not eight. */
const ROOT_SEARCH_DEPTH = 8;

/** dirs that cannot contain a Terraform root. */
const MANIFEST_SKIP = new Set([".git", "node_modules", ".terraform"]);

interface ManifestEntry {
  Key?: string;
  Source?: string;
  Dir?: string;
}

/**
 * Where `terraform init` put each REGISTRY module, by source address.
 *
 * Deliberately a separate reader returning only directories, never files. A
 * registry module's content is exactly what the partial-interface check needs —
 * the alternative is reporting `unmapped_attributes: null` for every registry
 * candidate, which means NOT CHECKED and reads as clean — but it must not reach
 * attribution, which is why {@link readFetchedGitModules} excludes it and why
 * this does not extend that function's `files`. Adopting a registry module is
 * the behaviour-ALTERING path: its addresses stay unattributable and its
 * equivalence claim stays unproven, whatever this reads.
 *
 * Pure over the filesystem; never touches the network. Empty when nothing has
 * been fetched, which is the ordinary state on a runner that never ran `init`.
 */
export function readFetchedRegistryModuleDirs(cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rootRel of findManifests(cwd)) {
    let entries: ManifestEntry[];
    try {
      const raw = readFileSync(join(cwd, rootRel, ".terraform", "modules", "modules.json"), "utf8");
      const parsed: unknown = JSON.parse(raw);
      const mods = (parsed as { Modules?: unknown }).Modules;
      if (!Array.isArray(mods)) continue;
      entries = mods as ManifestEntry[];
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.Key || !entry.Source || !entry.Dir) continue;
      if (splitModuleSource(entry.Source).kind !== "registry") continue;
      const dir = posix.normalize(posix.join(rootRel, entry.Dir));
      // same containment rule as the git reader: the manifest is a file in the
      // working tree and its `Dir` is not trusted to stay under this root.
      if (!dir.startsWith(posix.join(rootRel, ".terraform/modules/"))) continue;
      if (!out.has(entry.Source)) out.set(entry.Source, dir);
    }
  }
  return out;
}

/**
 * Read every root's `.terraform/modules/modules.json` under `cwd` and collect
 * the git-sourced entries. Pure over the filesystem; never touches the network.
 */
export function readFetchedGitModules(cwd: string): FetchedModules {
  const manifests = findManifests(cwd);
  if (manifests.length === 0) return NO_FETCHED;

  const files: SourceFile[] = [];
  const bySource = new Map<string, string>();
  const dirs = new Set<string>();
  const seenFile = new Set<string>();

  for (const rootRel of manifests) {
    let entries: ManifestEntry[];
    try {
      const raw = readFileSync(join(cwd, rootRel, ".terraform", "modules", "modules.json"), "utf8");
      const parsed: unknown = JSON.parse(raw);
      const mods = (parsed as { Modules?: unknown }).Modules;
      if (!Array.isArray(mods)) continue;
      entries = mods as ManifestEntry[];
    } catch {
      continue; // unreadable or malformed manifest: nothing fetched to read.
    }
    for (const entry of entries) {
      if (!entry.Key || !entry.Source || !entry.Dir) continue; // Key "" is the root itself
      const kind = splitModuleSource(entry.Source).kind;
      // git packages, plus the LOCAL modules nested inside one (the manifest
      // lists each with its own Dir under the package). A repo-local module's
      // entry fails the containment check below; a registry module is excluded
      // by kind — its adoption is the b.4 path and must stay unattributable.
      if (kind !== "git" && kind !== "local") continue;
      const dir = posix.normalize(posix.join(rootRel, entry.Dir));
      // The manifest is a file in the working tree, so its Dir values are not
      // trusted to stay put: only content under this root's own fetch dir is
      // read, never a path the manifest points elsewhere.
      if (!dir.startsWith(posix.join(rootRel, ".terraform/modules/"))) continue;
      // nested local calls resolve by path join during attribution; only a git
      // source needs the source→dir key.
      const keySource = kind === "git" ? entry.Source : null;
      if (dirs.has(dir)) {
        if (keySource && !bySource.has(keySource)) bySource.set(keySource, dir);
        continue;
      }
      const dirFiles = readTfDir(cwd, dir);
      if (dirFiles.length === 0) continue;
      dirs.add(dir);
      if (keySource && !bySource.has(keySource)) bySource.set(keySource, dir);
      for (const f of dirFiles) {
        if (seenFile.has(f.path)) continue;
        seenFile.add(f.path);
        files.push(f);
      }
    }
  }
  return { files, bySource, dirs };
}

/** repo-relative posix dirs (from `cwd`) that hold a fetched-module manifest. */
function findManifests(cwd: string, rel = ".", depth = 0): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(join(cwd, rel), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return out;
  }
  if (names.includes(".terraform")) {
    try {
      readFileSync(join(cwd, rel, ".terraform", "modules", "modules.json"), "utf8");
      out.push(posix.normalize(rel));
    } catch {
      // a .terraform with no module manifest (providers only) has nothing here.
    }
  }
  if (depth >= ROOT_SEARCH_DEPTH) return out;
  for (const name of names) {
    if (MANIFEST_SKIP.has(name) || name.startsWith(".")) continue;
    out.push(...findManifests(cwd, rel === "." ? name : `${rel}/${name}`, depth + 1));
  }
  return out;
}

/** the `.tf` files of ONE directory — a Terraform module is a directory and
 *  never recurses; a nested module dir arrives via its own manifest entry. */
function readTfDir(cwd: string, dir: string): SourceFile[] {
  const out: SourceFile[] = [];
  let names: string[];
  try {
    names = readdirSync(join(cwd, dir), { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".tf"))
      .map((d) => d.name)
      .sort();
  } catch {
    return out;
  }
  for (const name of names) {
    try {
      out.push({ path: `${dir}/${name}`, hcl: readFileSync(join(cwd, dir, name), "utf8") });
    } catch {
      // a file that vanished mid-read contributes nothing rather than throwing.
    }
  }
  return out;
}
