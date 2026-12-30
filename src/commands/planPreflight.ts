import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import {
  PREFLIGHT_SUFFIXES,
  pathProblems,
  preflightFlags,
  preflightProblems,
  type TfFile,
  TOOL_OWNED_DIRS,
} from "#app/mcp/terraform/planPreflight";
import { readTreeAtRef } from "#app/mcp/terraform/refactor/workspace";
import { FINGERPRINT_WALK_MAX_DEPTH } from "#app/mcp/terraform/treeFingerprint";
import { run, WALK_SKIP_DIRS } from "#app/scan/index";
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
 * which is what a plan reads, read in full: a symlink, a skipped directory that holds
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
relative to the base ref, before a job that holds cloud credentials plans it.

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
    const baseFiles = readTreeAtRef(dir, baseCommit, PREFLIGHT_SUFFIXES);
    if (baseFiles === null) throw new Error(`could not read the tree at ${base}`);
    const head = readHead(dir);
    const baseTree = baseFiles.map((f) => ({ path: f.path, text: f.hcl }));
    for (const flag of preflightFlags(baseTree, head.files)) {
      const line = `plan-preflight: flagged, not refused: ${flag}`;
      if (runnerEnv.GITHUB_ACTIONS === "true") core.warning(line);
      else console.error(line);
    }
    const changes = changesSince(dir, baseCommit);
    const problems = [
      ...head.problems,
      ...linkProblems(dir, [...changes.config, ...changes.other]),
      ...preflightProblems(baseTree, head.files, changes, {
        prefix: gitOne(dir, ["rev-parse", "--show-prefix"]),
        readHead: (path) => readInside(dir, path),
        readBase: (path) => {
          const r = run("git", ["show", `${baseCommit}:./${path}`], dir);
          return r.status === 0 ? r.stdout : undefined;
        },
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

/** every path this checkout changes against the base commit: tracked edits and deletions, and new files. */
function changedPaths(dir: string, baseCommit: string): string[] {
  return [
    ...gitPaths(dir, ["diff", "--name-only", "--relative", "-z", baseCommit]),
    ...gitPaths(dir, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ];
}

/** every changed path in the whole repository: a script outside the planned directory can still be run. */
function changesSince(dir: string, baseCommit: string) {
  const paths = [
    ...gitPaths(dir, ["diff", "--name-only", "--no-renames", "-z", baseCommit]),
    ...gitPaths(dir, ["ls-files", "-z", "--others", "--exclude-standard", "--full-name", ":/"]),
  ];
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

/** where a link leads, following every hop; a dangling one is judged by where it points. */
function linkTarget(link: string): string {
  try {
    return realpathSync(link);
  } catch {
    return resolve(realpathSync(dirname(link)), readlinkSync(link));
  }
}

/** a changed link anywhere in the repository: unchanged configuration may read through it. */
function linkProblems(dir: string, changed: readonly string[]): string[] {
  const repo = realpathSync(gitOne(dir, ["rev-parse", "--show-toplevel"]));
  return changed.flatMap((path) => {
    const full = join(repo, path);
    try {
      if (!lstatSync(full).isSymbolicLink() || insideRepo(repo, linkTarget(full))) return [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // deleted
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
  return r.stdout
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replace(/\\/g, "/"));
}

const isConfig = (name: string) => PREFLIGHT_SUFFIXES.some((suffix) => name.endsWith(suffix));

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

function parseArgs(argv: string[]) {
  return arg({ "--base": String, "--help": Boolean, "-h": "--help" }, { argv, permissive: false });
}
