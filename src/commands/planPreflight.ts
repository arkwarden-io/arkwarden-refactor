import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import {
  isReadModule,
  localModulesOf,
  PREFLIGHT_SUFFIXES,
  pathProblems,
  preflightFlags,
  preflightProblems,
  type TfFile,
  TOOL_OWNED_DIRS,
  withCalledModules,
} from "#app/mcp/terraform/planPreflight";
import { readTreeAtRef } from "#app/mcp/terraform/refactor/workspace";
import { FINGERPRINT_WALK_MAX_DEPTH } from "#app/mcp/terraform/treeFingerprint";
import { readGitBlobs, run, WALK_SKIP_DIRS } from "#app/scan/index";
import { runnerEnv } from "#app/utils/processEnv";

/**
 * `arkwarden-refactor plan-preflight <dir> --base <ref>` — the gate in front of the
 * plan job: refuse a diff against `<ref>` that adds or changes a `data "external"` or
 * `data "terraform_remote_state"`, or adds a provider source or a module source, or adds, removes or changes the `backend`, `cloud` or
 * `encryption` block or a backend-config file (see [[planPreflight]] for what counts and why).
 *
 * Run it BEFORE any step that holds the cloud role, in the job that will plan. It
 * reads two trees: the base as of where the checked-out branch left it
 * (`git merge-base`, falling back to the ref itself), and the head as it is on disk,
 * which is what a plan reads, together with the local modules the directory calls anywhere
 * in the repository, read in full: a symlink, a skipped directory that holds
 * configuration, or a tree too large to read is refused rather than sampled. It also
 * refuses a change under `terraform.d/` or `.terraform/` and a committed `.terraform/`.
 * It needs no credential, runs no terraform and prints
 * only the file and the kind of problem, never the text it found there.
 *
 * A new or changed `data "http"`, and a provider endpoint, proxy or TLS setting, are
 * printed as flags and do not change the exit code.
 *
 * Exit 0: nothing refused. Exit 1: refused (one line per problem on stderr) or the
 * comparison could not be made: an unresolvable base, a directory that is not a git
 * checkout, a tree too large to read in full. Exit 2: bad arguments.
 */

const USAGE = `usage: <prog> plan-preflight [dir] --base <ref>

Refuse a change that adds or changes a data "external" or "terraform_remote_state", or adds a
provider source or a module source, or adds, removes or changes the backend, cloud or encryption block or a backend-config file,
or reads a file from outside the repository, or changes what a program a plan runs is given,
relative to the base ref, before a job that holds cloud credentials plans it. The local modules
dir calls elsewhere in the repository are judged with it.

options:
  --base <ref>   the branch or commit the change is measured against (required)
  -h, --help     show help`;

/** the most configuration files read in full from the head; a tree beyond it is refused, not sampled. */
const HEAD_FILE_CAP = 20_000;
/** the most directory entries looked at; a tree beyond it is refused, not sampled. */
const HEAD_ENTRY_CAP = 2_000_000;

export async function runPlanPreflightCli(params: {
  args: string[];
  prog: string;
  showHelp?: boolean;
}): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(params.args);
  } catch (error) {
    console.error(`plan-preflight: ${errorMessage(error)}\n`);
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  if (params.showHelp || parsed["--help"]) {
    console.log(USAGE.replace("<prog>", params.prog));
    return;
  }
  const base = parsed["--base"];
  if (base === undefined || base === "" || parsed._.length > 1) {
    console.error("plan-preflight: --base and at most one directory are required\n");
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  const rawDir = parsed._[0] ?? ".";
  const dir = isAbsolute(rawDir) ? rawDir : resolve(rawDir);
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory())
      throw new Error(`not a directory: ${dir}`);
    const baseCommit = resolveBase(dir, base);
    const prefix = gitOne(dir, ["rev-parse", "--show-prefix"]);
    const head = readHead(dir);
    const baseTree = withCalledModules(readBase(dir, prefix, baseCommit), (module) =>
      readBaseModule(dir, prefix, baseCommit, module),
    );
    const headTree = withCalledModules(head.files, (module) =>
      readHeadModule(dir, module, head.problems),
    );
    for (const flag of preflightFlags(baseTree, headTree)) {
      const line = `plan-preflight: flagged, not refused: ${flag}`;
      if (runnerEnv.GITHUB_ACTIONS === "true") core.warning(line);
      else console.error(line);
    }
    const changes = changesSince(dir, baseCommit);
    const repo = realpathSync(gitOne(dir, ["rev-parse", "--show-toplevel"]));
    const planned = realpathSync(dir);
    const problems = [
      ...head.problems,
      ...emptyModules(prefix, headTree),
      ...linkProblems(repo, planned, [...changes.config, ...changes.other]),
      ...preflightProblems(baseTree, headTree, changes, {
        prefix,
        readHead: (path) => readInside(dir, path),
        readBase: (path) => readAtBase(dir, prefix, baseCommit, path),
        exposes: (path) => exposes(repo, planned, join(planned, path)),
      }),
      ...pathProblems(changedPaths(dir, baseCommit), gitPaths(dir, ["ls-files", "-z"])),
    ];
    if (problems.length > 0) {
      for (const problem of problems) console.error(`plan-preflight: refused: ${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`plan-preflight: ok (nothing refused since ${base})`);
  } catch (error) {
    console.error(`plan-preflight: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

/** the commit to compare against: where this checkout left `ref`, else `ref` itself. */
function resolveBase(dir: string, ref: string): string {
  const verified = run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], dir);
  if (verified.status !== 0 || !verified.stdout.trim()) {
    throw new Error(`the base ref ${ref} does not resolve to a commit here (is it fetched?)`);
  }
  const mergeBase = run("git", ["merge-base", ref, "HEAD"], dir);
  const sha = mergeBase.status === 0 ? mergeBase.stdout.trim() : "";
  return sha || verified.stdout.trim();
}

/** `.gitmodules` can ask git to leave a submodule that moved out of a diff. */
const DIFF = ["diff", "--name-only", "--ignore-submodules=none"];

/** every path this checkout changes against the base commit: tracked edits and deletions, and new files. */
function changedPaths(dir: string, baseCommit: string): string[] {
  return [
    ...gitPaths(dir, [...DIFF, "--relative", "-z", baseCommit]),
    ...gitPaths(dir, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ];
}

/** every path of a repository that differs from `commit`, all of them without one. git names a submodule
 *  that moved as one path; the files that differ in it are listed in its place. */
function changedIn(repo: string, commit: string | undefined): string[] {
  const paths = [
    ...(commit === undefined
      ? gitPaths(repo, ["ls-files", "-z"])
      : gitPaths(repo, [...DIFF, "--no-renames", "-z", commit])),
    ...gitPaths(repo, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ];
  return paths.flatMap((path) => {
    const submodule = join(repo, path);
    if (!isCheckedOut(submodule)) return [path];
    const was = commit === undefined ? undefined : listTree(repo, commit, "--", path)[0];
    const known = was?.type === "commit" && holdsCommit(submodule, was.id) ? was.id : undefined;
    return changedIn(submodule, known).map((inner) => posix.join(path, inner));
  });
}

/** every changed path in the whole repository: a script outside the planned directory can still be run. */
function changesSince(dir: string, baseCommit: string) {
  const paths = changedIn(gitOne(dir, ["rev-parse", "--show-toplevel"]), baseCommit);
  const isInput = (p: string) => isConfig(p) || /\.tfvars(\.json)?$/.test(p);
  return { config: paths.filter(isInput), other: paths.filter((p) => !isInput(p)) };
}

function gitOne(dir: string, args: string[]): string {
  const r = run("git", args, dir);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed, so the tree cannot be located`);
  return r.stdout.trim();
}

/** does `target` (absolute) sit inside the repository and outside its `.git`? */
function insideRepo(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !isAbsolute(rel) && !rel.split(sep).some((s) => s === ".." || s === ".git");
}

/** where a link leads, following every hop; a dangling one is followed as the system would once it exists. */
function linkTarget(link: string): string {
  try {
    return realpathSync(link);
  } catch {
    let at = realpathSync(dirname(link));
    let hops = 0;
    const parts = [basename(link)];
    for (let part = parts.shift(); part !== undefined; part = parts.shift()) {
      const next = join(at, part);
      if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
        at = next;
        continue;
      }
      if (++hops > 40) throw new Error("too many links");
      const target = readlinkSync(next);
      if (isAbsolute(target)) at = parse(target).root;
      parts.unshift(...target.split(sep));
    }
    return at;
  }
}

/** the most entries looked at in one directory that is read whole; one beyond it is refused, not sampled. */
const WHOLE_ENTRY_CAP = 200_000;

/**
 * Can what is read at `path`, with everything under it, be what `init` and the checkout keep in
 * `.terraform` and `.git`, or lie outside the repository? Every directory with configuration
 * counts, called from here or not: `init` can run in it before the plan. Links are followed, as
 * whatever reads the directory follows them.
 */
function exposes(repo: string, planned: string, path: string): boolean {
  const seen = new Set<string>();
  const queue = [path];
  let entries = 0;
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    try {
      const target = linkTarget(next);
      if (seen.has(target)) continue;
      seen.add(target);
      if (!insideRepo(repo, target) || insideRepo(target, planned)) return true;
      if (relative(repo, target).split(sep).some(isToolOwned)) return true;
      if (!statSync(target).isDirectory()) continue;
      for (const e of readdirSync(target, { withFileTypes: true })) {
        if (++entries > WHOLE_ENTRY_CAP || isConfig(e.name) || isToolOwned(e.name)) return true;
        // a submodule's `.git` is a file that only names a directory
        if (e.name === ".git" && !e.isFile()) return true;
        if (e.isDirectory() || e.isSymbolicLink()) queue.push(join(target, e.name));
      }
    } catch (error) {
      // not there yet: a later step can build it
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}

/** a changed link anywhere in the repository: unchanged configuration may read through it. */
function linkProblems(repo: string, planned: string, changed: readonly string[]): string[] {
  return changed.flatMap((path) => {
    const full = join(repo, path);
    try {
      if (!lstatSync(full).isSymbolicLink()) return [];
      if (insideRepo(repo, linkTarget(full))) {
        if (!exposes(repo, planned, full)) return [];
        return [
          `${path}: a changed symlink to a directory that holds Terraform configuration, .terraform, .git or a link out of the repository; what is read through it can include the job's credentials`,
        ];
      }
    } catch (error) {
      // deleted, or its directory is now a file
      if (/^(?:ENOENT|ENOTDIR)$/.test((error as NodeJS.ErrnoException).code ?? "")) return [];
    }
    return [
      `${path}: a changed symlink that leads outside the repository; a plan that reads it reads the job's machine`,
    ];
  });
}

function readInside(dir: string, path: string): string | undefined {
  try {
    const real = realpathSync(join(dir, path));
    const root = realpathSync(gitOne(dir, ["rev-parse", "--show-toplevel"]));
    return insideRepo(root, real) && statSync(real).isFile()
      ? readFileSync(real, "utf8")
      : undefined;
  } catch {
    return undefined;
  }
}

function gitPaths(dir: string, args: string[]): string[] {
  const r = run("git", args, dir);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed, so the change cannot be listed`);
  // as they are: git separates with `/` on every system, and a name can hold a backslash
  return r.stdout.split("\0").filter(Boolean);
}

const isConfig = (name: string) => PREFLIGHT_SUFFIXES.some((suffix) => name.endsWith(suffix));
const isToolOwned = (name: string) => TOOL_OWNED_DIRS.has(name);

/** does anything under `dir` look like Terraform configuration? (bounded; a tree beyond the bound says yes) */
function holdsConfig(dir: string, budget = { left: 200_000 }): boolean {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return true; // unreadable: not known to be empty
  }
  for (const e of entries) {
    if (--budget.left < 0) return true;
    if (isConfig(e.name)) return true;
    if (e.isDirectory() && e.name !== ".git" && holdsConfig(join(dir, e.name), budget)) return true;
    if (e.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * The configuration files on disk, the way a plan would read them, and what stops the
 * reading from being complete. Unlike the scanners' walk this skips nothing it cannot
 * account for: a directory the scanners skip that holds configuration, a symlink to a
 * directory or named like a configuration file, a tree too deep or too large to read in
 * full are each a problem, because configuration the preflight never read is
 * configuration it cannot vouch for.
 */
function readHead(dir: string): { files: TfFile[]; problems: string[] } {
  const files: TfFile[] = [];
  const problems: string[] = [];
  let entries = 0;
  const repo = realpathSync(gitOne(dir, ["rev-parse", "--show-toplevel"]));
  const visit = (abs: string, rel: string, depth: number): void => {
    if (depth > FINGERPRINT_WALK_MAX_DEPTH) {
      problems.push(
        `${rel}: the tree is deeper than can be read in full, so it cannot be vouched for`,
      );
      return;
    }
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (++entries > HEAD_ENTRY_CAP) {
        throw new Error("the tree is too large to read in full, so it cannot be vouched for");
      }
      const path = rel === "" ? e.name : `${rel}/${e.name}`;
      const full = join(abs, e.name);
      if (e.name === ".git") continue;
      if (e.isSymbolicLink()) {
        let toDir = false;
        try {
          toDir = statSync(full).isDirectory();
        } catch {
          // a dangling link: refused only when it is named like configuration
        }
        if (toDir || isConfig(e.name)) {
          problems.push(
            `${path}: a symlink that Terraform would follow and the preflight does not`,
          );
        } else if (!insideRepo(repo, linkTarget(full))) {
          problems.push(
            `${path}: a symlink that leads outside the repository; a plan that reads it reads the job's machine`,
          );
        }
      } else if (e.isDirectory()) {
        if (TOOL_OWNED_DIRS.has(e.name)) continue;
        if (WALK_SKIP_DIRS.has(e.name)) {
          if (holdsConfig(full)) {
            problems.push(
              `${path}: a directory the scanners skip holds Terraform configuration or a link`,
            );
          }
          continue;
        }
        visit(full, path, depth + 1);
      } else if (e.isFile() && isConfig(e.name)) {
        if (files.length >= HEAD_FILE_CAP) {
          throw new Error(
            "the tree holds too many configuration files to read in full, so it cannot be vouched for",
          );
        }
        files.push({ path, text: readFileSync(full, "utf8") });
      }
    }
  };
  visit(dir, "", 0);
  return { files, problems };
}

/**
 * The configuration of one local module outside the planned directory, as it is on disk. Only the
 * directory's own files: Terraform loads a subdirectory only when a module call names it. A module
 * outside the repository is not read; {@link preflightProblems} refuses a new call to one.
 */
function readHeadModule(dir: string, module: string, problems: string[]): TfFile[] {
  const repo = realpathSync(gitOne(dir, ["rev-parse", "--show-toplevel"]));
  const full = join(realpathSync(dir), module);
  if (!insideRepo(repo, full) || !existsSync(full)) return [];
  if (realpathSync(full) !== full) {
    problems.push(`${module}: a symlink that Terraform would follow and the preflight does not`);
    return [];
  }
  const files: TfFile[] = [];
  for (const e of readdirSync(full, { withFileTypes: true })) {
    if (!isConfig(e.name)) continue;
    const path = posix.join(module, e.name);
    if (e.isFile()) files.push({ path, text: readFileSync(join(full, e.name), "utf8") });
    else if (e.isSymbolicLink()) {
      problems.push(`${path}: a symlink that Terraform would follow and the preflight does not`);
    }
  }
  return files;
}

/** what git lists for a tree, or for `path` in a commit; none when it holds no such thing. */
function listTree(repo: string, ...args: string[]): { type: string; id: string; name: string }[] {
  // without --full-tree git looks for the working directory inside the named tree and lists nothing
  const list = run("git", ["ls-tree", "-z", "--full-tree", ...args], repo);
  if (list.status !== 0) return [];
  // `<mode> SP <type> SP <object> TAB <name>`
  return list.stdout.split("\0").flatMap((entry) => {
    const [, type, id, name] = /^\d+ (\w+) (\w+)\t(.+)$/s.exec(entry) ?? [];
    return type && id && name ? [{ type, id, name }] : [];
  });
}

/** a link is not a submodule, also when what it leads to is a checkout. */
function isCheckedOut(submodule: string): boolean {
  try {
    return lstatSync(submodule).isDirectory() && existsSync(join(submodule, ".git"));
  } catch {
    return false; // deleted, or a parent is no longer a directory
  }
}

const holdsCommit = (repo: string, commit: string): boolean =>
  run("git", ["cat-file", "-e", `${commit}^{commit}`], repo).status === 0;

/** a submodule's own repository, at the commit the base names; undefined when it is not checked out. */
function submoduleAt(repo: string, path: string, commit: string): string | undefined {
  const submodule = join(repo, path);
  if (!isCheckedOut(submodule)) return undefined;
  if (!holdsCommit(submodule, commit)) {
    throw new Error(
      `the submodule ${path} does not hold ${commit}, the commit the base names (is it a shallow clone?)`,
    );
  }
  return submodule;
}

/** the repository, commit and path that hold `at`: a submodule on the way has its own. */
function locate(
  repo: string,
  commit: string,
  at: string,
): { repo: string; commit: string; path: string } | undefined {
  const parts = at === "." ? [] : at.split("/");
  for (let n = 1; n <= parts.length; n++) {
    const path = parts.slice(0, n).join("/");
    const link = listTree(repo, commit, "--", path)[0];
    if (link?.type !== "commit") continue;
    const submodule = submoduleAt(repo, path, link.id);
    if (submodule === undefined) return undefined;
    return locate(submodule, link.id, parts.slice(n).join("/") || ".");
  }
  return { repo, commit, path: at };
}

/** the text of one file, by path from the planned directory, at the base commit. */
function readAtBase(
  dir: string,
  prefix: string,
  baseCommit: string,
  file: string,
): string | undefined {
  const at = posix.join(prefix, file);
  if (at.startsWith("../")) return undefined;
  const show = (repo: string, commit: string, path: string) => {
    const r = run("git", ["show", `${commit}:${path}`], repo);
    return r.status === 0 ? r.stdout : undefined;
  };
  const text = show(dir, baseCommit, at);
  if (text !== undefined) return text;
  const found = locate(gitOne(dir, ["rev-parse", "--show-toplevel"]), baseCommit, at);
  return found && found.path !== at ? show(found.repo, found.commit, found.path) : undefined;
}

/** the configuration files under `dir` at the base commit, those of its submodules included. */
function readBase(dir: string, prefix: string, commit: string): TfFile[] {
  const files = readTreeAtRef(dir, commit, PREFLIGHT_SUFFIXES);
  if (files === null) throw new Error(`could not read the tree at ${commit}`);
  const inSubmodules = listTree(
    dir,
    "-r",
    commit,
    ...(prefix === "" ? [] : ["--", prefix]),
  ).flatMap(({ type, id, name }) => {
    if (type !== "commit") return [];
    const path = name.slice(prefix.length);
    const submodule = submoduleAt(dir, path, id);
    if (!submodule) return [];
    return readBase(submodule, "", id).map((f) => ({ ...f, path: posix.join(path, f.path) }));
  });
  return [...files.map((f) => ({ path: f.path, text: f.hcl })), ...inSubmodules];
}

/** the modules a plan loads that have nothing to read here: a later step of the job can still put it there before the plan. */
function emptyModules(prefix: string, files: readonly TfFile[]): string[] {
  const byDir = Map.groupBy(files, (f) => posix.dirname(f.path));
  // from the planned directory on: a snippet or a template beside it is not loaded
  const loaded = new Set(["."]);
  for (const dir of loaded)
    for (const module of localModulesOf(byDir.get(dir) ?? [])) loaded.add(module);
  loaded.delete(".");
  return [...loaded]
    .filter((module) => !byDir.has(module) && isReadModule(prefix, module))
    .map(
      (module) =>
        `${module}: a called module with no configuration here (is it in a submodule that is not checked out?), so it cannot be vouched for`,
    );
}

/** {@link readHeadModule} at the base commit; none when the base has no such directory. */
function readBaseModule(dir: string, prefix: string, baseCommit: string, module: string): TfFile[] {
  const at = posix.join(prefix, module);
  if (at === ".." || at.startsWith("../")) return [];
  const found = locate(gitOne(dir, ["rev-parse", "--show-toplevel"]), baseCommit, at);
  if (!found) return [];
  const { repo, commit, path } = found;
  const entries = listTree(repo, `${commit}:${path === "." ? "" : path}`).filter(
    (e) => e.type === "blob" && isConfig(e.name),
  );
  if (entries.length === 0) return [];
  const contents = readGitBlobs(
    repo,
    entries.map((e) => e.id),
  );
  if (!contents) throw new Error(`could not read ${at} at the base`);
  return entries.flatMap(({ name }, i) => {
    const text = contents[i];
    return text === undefined ? [] : [{ path: posix.join(module, name), text }];
  });
}

function parseArgs(argv: string[]) {
  return arg({ "--base": String, "--help": Boolean, "-h": "--help" }, { argv, permissive: false });
}
