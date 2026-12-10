import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import { walkFilesBySuffixDetailed } from "#app/mcp/modules";
import {
  PREFLIGHT_SUFFIXES,
  preflightProblems,
  type TfFile,
} from "#app/mcp/terraform/planPreflight";
import { readTreeAtRef } from "#app/mcp/terraform/refactor/workspace";
import { run } from "#app/mcp/terraform/subprocess";
import { FINGERPRINT_WALK_MAX_DEPTH } from "#app/mcp/terraform/treeFingerprint";

/**
 * `arkwarden-refactor plan-preflight <dir> --base <ref>` — the gate in front of the
 * plan job: refuse a diff against `<ref>` that adds a `data "external"`, a provider
 * source or a module source (see [[planPreflight]] for what counts and why).
 *
 * Run it BEFORE any step that holds the cloud role, in the job that will plan. It
 * reads two trees: the base as of where the checked-out branch left it
 * (`git merge-base`, falling back to the ref itself), and the head as it is on disk,
 * which is what a plan reads. It needs no credential, runs no terraform and prints
 * only the file and the kind of problem, never the text it found there.
 *
 * Exit 0: nothing refused. Exit 1: refused (one line per problem on stderr) or the
 * comparison could not be made: an unresolvable base, a directory that is not a git
 * checkout, a tree too large to read in full. Exit 2: bad arguments.
 */

const USAGE = `usage: <prog> plan-preflight [dir] --base <ref>

Refuse a change that adds a data "external", a provider source or a module source
relative to the base ref, before a job that holds cloud credentials plans it.

options:
  --base <ref>   the branch or commit the change is measured against (required)
  -h, --help     show help`;

/** the most configuration files read in full from the head; a tree beyond it is refused, not sampled. */
const HEAD_FILE_CAP = 20_000;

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
    const problems = preflightProblems(
      baseFiles.map((f) => ({ path: f.path, text: f.hcl })),
      readHead(dir),
    );
    if (problems.length > 0) {
      for (const problem of problems) console.error(`plan-preflight: refused: ${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log(`plan-preflight: ok (nothing a plan would execute was added since ${base})`);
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

/** the configuration files on disk, the way a plan would read them. */
function readHead(dir: string): TfFile[] {
  const walk = walkFilesBySuffixDetailed(
    dir,
    PREFLIGHT_SUFFIXES,
    FINGERPRINT_WALK_MAX_DEPTH,
    HEAD_FILE_CAP,
  );
  if (walk.truncated) {
    throw new Error(
      `the tree is too large to read in full (${walk.truncated.reason}), so it cannot be vouched for`,
    );
  }
  return walk.files.map((rel) => ({
    path: rel.replace(/\\/g, "/"),
    text: readFileSync(join(dir, rel), "utf8"),
  }));
}

function parseArgs(argv: string[]) {
  return arg({ "--base": String, "--help": Boolean, "-h": "--help" }, { argv, permissive: false });
}
