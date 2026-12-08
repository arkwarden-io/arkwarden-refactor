import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { WALK_SKIP_DIRS, walkFilesBySuffixDetailed } from "#app/mcp/modules";
import { run } from "#app/mcp/terraform/subprocess";
import type { SourceFile } from "#app/mcp/terraform/tree";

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
export const FINGERPRINT_WALK_FILE_CAP = 100_000;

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
 * The repo-relative paths under `cwd` that git sees: everything tracked, plus untracked files
 * that are not ignored. What git lists is what a commit can carry, at any depth and in any
 * directory — a tracked `vendor/` or `.cache/` file included — with no count to cut it short.
 * An untracked file in a tool-owned directory (`.terraform`, `node_modules`) is not listed:
 * it is tooling output, not source. Null when git cannot answer (not a checkout, a failure).
 */
function listWithGit(cwd: string): string[] | null {
  const split = (out: string) => out.split("\0").filter(Boolean);
  const tracked = run("git", ["ls-files", "-z", "--cached"], cwd);
  if (tracked.status !== 0) return null;
  const untracked = run("git", ["ls-files", "-z", "--others", "--exclude-standard"], cwd);
  if (untracked.status !== 0) return null;
  const inToolDir = (p: string) =>
    p
      .split("/")
      .slice(0, -1)
      .some((seg) => WALK_SKIP_DIRS.has(seg));
  return [
    ...new Set([...split(tracked.stdout), ...split(untracked.stdout).filter((p) => !inToolDir(p))]),
  ];
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function fingerprintBySuffix(cwd: string, suffixes: readonly string[]): string {
  const matches = (rel: string) => suffixes.some((s) => rel.endsWith(s));
  let rels: string[];
  let truncated: string | null = null;
  const listed = listWithGit(cwd);
  if (listed) {
    rels = listed.filter(matches);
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
