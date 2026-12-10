import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { WALK_SKIP_DIRS, walkFilesBySuffixDetailed } from "#app/mcp/modules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { runnerEnv } from "#app/utils/processEnv";
import { trustedBinary } from "#app/utils/trustedBinary";

/**
 * Fingerprints of the Terraform tree on disk. Kept apart from `workspace.ts` (re-exported
 * there) so a consumer that only needs to recognise a changed tree — the Cloud report, the
 * evidence tools — does not pull in the git and guardrail machinery the workspace reader needs.
 */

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
  const h = new FingerprintHash();
  for (const f of [...files].sort((a, b) => byCodeUnit(a.path, b.path)))
    h.add("file", f.path, Buffer.from(f.hcl, "utf8"));
  return h.digest();
}

/** every file a plan of the tree reads: Terraform and OpenTofu sources (including
 *  their JSON forms) and variable files. */
const PLAN_INPUT_SUFFIXES = [
  ".tf",
  ".tofu",
  ".tfvars",
  ".tf.json",
  ".tofu.json",
  ".tfvars.json",
] as const;

/**
 * The fingerprint a `terraform_plan` records and the push-time gates compare.
 *
 * Wider than {@link workingTreeFingerprint} over {@link readWorkingTree}, which
 * reads `.tf` only: a plan reads `.tofu` sources and `.tfvars` too, so an edit to
 * any of them after the plan must make the plan stale. A fingerprint blind to
 * them let a plan of an earlier tree stand for a pushed tree whose `.tofu` files
 * had since changed.
 */
export function planTreeFingerprint(cwd: string): string {
  return fingerprintBySuffix(cwd, PLAN_INPUT_SUFFIXES);
}

const LOCK_FILE_SUFFIX = ".terraform.lock.hcl";

/**
 * The fingerprint an equivalence proof is bound to: everything {@link planTreeFingerprint}
 * covers plus the provider lock files. A lock file pins the provider versions the
 * configuration resolves to, so an edit to one changes what the proven tree does
 * without touching a `.tf` file.
 */
export function proofTreeFingerprint(cwd: string): string {
  return fingerprintBySuffix(cwd, [...PLAN_INPUT_SUFFIXES, LOCK_FILE_SUFFIX]);
}

/** the prefix of the value a fingerprint takes when the tree could not be read in full */
const UNFINGERPRINTABLE_PREFIX = "unfingerprintable:";

/**
 * Is this the value a fingerprint takes when the tree could NOT be read in full (a
 * matching file was unreadable, or — outside a git checkout — the fallback walk hit
 * its depth or file cap)? A fingerprint of a partial tree would read as fresh while
 * an unread file changed, so such a tree has no fingerprint at all: the value is
 * unique to each call, equals nothing (including an earlier sentinel), and every
 * consumer must treat it as stale.
 */
export function isUnfingerprintable(fingerprint: string | undefined): boolean {
  return fingerprint?.startsWith(UNFINGERPRINTABLE_PREFIX) === true;
}

/** the bounds of the walk used only where git cannot list the tree. Deliberately far above
 *  the scanners' own (8 deep, 2000 files): a bound here is a refusal to ship, not a coverage
 *  note, and a real monorepo (a Java or JS tree is routinely deeper than 8) must not trip it. */
export const FINGERPRINT_WALK_MAX_DEPTH = 64;
const FINGERPRINT_WALK_FILE_CAP = 100_000;

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * A digest over (kind, path, bytes) records. Each record is framed with the byte length of
 * its path and content, not delimited: a file whose body contains the delimiter (a NUL, say)
 * would otherwise let two different trees concatenate to the same bytes. The content is hashed
 * as bytes, not as decoded text, so two files that differ only in invalid UTF-8 do not collapse.
 */
class FingerprintHash {
  private readonly h = createHash("sha256");

  add(kind: string, path: string, content: Buffer): void {
    const p = Buffer.from(path, "utf8");
    this.h.update(`${kind}:${p.length}:`);
    this.h.update(p);
    this.h.update(`:${content.length}:`);
    this.h.update(content);
  }

  digest(): string {
    return this.h.digest("hex");
  }
}

/**
 * git's own configuration can run a program (`core.fsmonitor`, a hooks path); none of it is wanted
 * here. Applied as command-line configuration, which nothing in a repository's `.git/config` can
 * override, together with `safe.directory` for a checkout another user owns (a container job).
 */
const GIT_CONFIG: Record<string, string> = {
  "core.fsmonitor": "false",
  "core.hooksPath": "/dev/null",
  "core.untrackedCache": "false",
  "safe.directory": "*",
};

/** a git call's environment: nothing inherited but PATH, the user and system configuration off */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(runnerEnv.PATH !== undefined && { PATH: runnerEnv.PATH }),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "",
    GIT_CONFIG_COUNT: String(Object.keys(GIT_CONFIG).length),
  };
  Object.entries(GIT_CONFIG).forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * `git args` in `cwd`. Kept to `spawnSync` here, not the shared subprocess helper, so that this
 * module stays light: the Cloud report and the evidence tools import it.
 */
function gitIn(cwd: string, args: string[]): { status: number; stdout: string } {
  // by absolute path from a root-owned directory: a PATH entry inside the checkout can hold a planted `git`
  const git = trustedBinary("git");
  if (git === undefined) return { status: -1, stdout: "" };
  const r = spawnSync(git, args, {
    cwd,
    encoding: "utf8",
    env: gitEnv(),
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 512 * 1024 * 1024,
    timeout: 120_000,
  });
  return { status: r.error ? -1 : (r.status ?? -1), stdout: r.stdout ?? "" };
}

interface GitListing {
  /** repo-relative paths under the top directory: tracked, untracked and the plan inputs git ignores */
  paths: string[];
  /** submodules and nested repositories, which git lists as one entry; the commit is the gitlink's, "" for a nested one */
  nested: { path: string; sha: string }[];
}

/**
 * The repo-relative paths under `cwd` that git sees: everything tracked, untracked files that are
 * not ignored, and the ignored files a plan still reads (`ignoredSuffixes`: a `terraform.tfvars` in
 * .gitignore is no part of a commit, yet it decides what a plan shows). Tracked files are listed
 * at any depth and in any directory — a `vendor/` or `.cache/` file included — with no count to cut
 * the list short. An untracked or ignored file in a tool-owned directory (`.terraform`,
 * `node_modules`) is not listed: it is tooling output, not source.
 *
 * Git runs ONLY in `cwd`. A submodule or nested repository is one entry to its parent and is
 * reported in `nested` for the caller to read from disk: running git inside it would read that
 * repository's own `.git/config`, which a pull request can plant, and which can run a program.
 *
 * Null when git cannot answer (not a checkout, a failure).
 */
function listWithGit(cwd: string, ignoredSuffixes: readonly string[]): GitListing | null {
  const split = (out: string) => out.split("\0").filter(Boolean);
  const staged = gitIn(cwd, ["ls-files", "-z", "-s"]);
  const untracked = gitIn(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const ignored = gitIn(cwd, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--",
    ...ignoredSuffixes.map((s) => `*${s}`),
  ]);
  if (staged.status !== 0 || untracked.status !== 0 || ignored.status !== 0) return null;
  const inToolDir = (p: string) =>
    p
      .split("/")
      .slice(0, -1)
      .some((seg) => WALK_SKIP_DIRS.has(seg));
  const paths: string[] = [];
  const nested: GitListing["nested"] = [];
  for (const entry of split(staged.stdout)) {
    // `<mode> SP <object> SP <stage> TAB <path>`; a path may hold a tab, so split on the first
    const tab = entry.indexOf("\t");
    const [mode, sha] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (mode === "160000") nested.push({ path, sha: sha ?? "" });
    else paths.push(path);
  }
  for (const p of split(untracked.stdout)) {
    if (inToolDir(p)) continue;
    // an untracked directory holding its own repository is listed as the bare directory
    if (p.endsWith("/")) nested.push({ path: p.slice(0, -1), sha: "" });
    else paths.push(p);
  }
  paths.push(...split(ignored.stdout).filter((p) => !inToolDir(p) && !p.endsWith("/")));
  return { paths: [...new Set(paths)], nested };
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function fingerprintBySuffix(cwd: string, suffixes: readonly string[]): string {
  const matches = (rel: string) => suffixes.some((s) => rel.endsWith(s));
  let rels: string[];
  let truncated: string | null = null;
  let nested: GitListing["nested"] = [];
  // the lock file is what `terraform init` writes: an ignored one is that tool's output, which a
  // tool in this very run may create, so only the files a person authors are read through .gitignore
  const listed = listWithGit(
    cwd,
    suffixes.filter((s) => s !== LOCK_FILE_SUFFIX),
  );
  if (listed) {
    rels = listed.paths.filter(matches);
    nested = listed.nested;
    // read from disk, bounded, never through git: see listWithGit
    for (const dir of nested) {
      const walk = walkFilesBySuffixDetailed(
        join(cwd, dir.path),
        suffixes,
        FINGERPRINT_WALK_MAX_DEPTH,
        FINGERPRINT_WALK_FILE_CAP,
      );
      rels.push(...walk.files.map((f) => `${dir.path}/${f}`));
      truncated ??= walk.truncated?.reason ?? null;
    }
  } else {
    const walk = walkFilesBySuffixDetailed(
      cwd,
      suffixes,
      FINGERPRINT_WALK_MAX_DEPTH,
      FINGERPRINT_WALK_FILE_CAP,
    );
    rels = walk.files;
    truncated = walk.truncated?.reason ?? null;
  }
  const h = new FingerprintHash();
  for (const link of [...nested].sort((a, b) => byCodeUnit(a.path, b.path)))
    h.add("gitlink", link.path, Buffer.from(link.sha, "utf8"));
  let unreadable = 0;
  for (const rel of [...new Set(rels.map((r) => r.replace(/\\/g, "/")))].sort(byCodeUnit)) {
    const abs = join(cwd, rel);
    try {
      const entry = lstatSync(abs);
      if (entry.isSymbolicLink()) {
        // Terraform follows a link, so a retargeted link changes what it reads even when no
        // file's own bytes did: the link's target is part of the tree, and so is what it names
        h.add("link", rel, Buffer.from(readlinkSync(abs), "utf8"));
        try {
          if (statSync(abs).isFile()) h.add("linked", rel, readFileSync(abs));
        } catch (err) {
          if (errnoCode(err) !== "ENOENT") throw err; // a dangling link: its target says so
        }
      } else if (entry.isFile()) {
        h.add("file", rel, readFileSync(abs));
      }
    } catch (err) {
      // listed by git but gone from disk: deleted in the working tree, so not part of it
      if (errnoCode(err) !== "ENOENT") unreadable += 1;
    }
  }
  if (truncated || unreadable > 0) return unfingerprintable(truncated ?? "unreadable-file");
  return h.digest();
}

/**
 * The fingerprint a tool may record for the tree it read, given the fingerprint taken BEFORE it
 * started reading and the one taken AFTER it finished. A tool call is not atomic — it scans, inits
 * and validates for seconds, and a parallel tool call or a subagent edits the same tree — so a
 * fingerprint taken only at the end can describe an edit the tool never saw. Recorded only when
 * both ends agree; otherwise the tree moved under the tool and the result has no fingerprint at all.
 */
export function settledFingerprint(before: string, after: string): string {
  if (before === after && !isUnfingerprintable(after)) return after;
  return unfingerprintable("changed-while-reading");
}

/** the value of a tree that has no fingerprint: unique to each call, equal to nothing */
export function unfingerprintable(reason: string): string {
  return `${UNFINGERPRINTABLE_PREFIX}${reason}:${randomUUID()}`;
}
