/**
 * The Terraform source tree, as one type and one reader.
 *
 * Two shapes for the same data had grown up side by side — `SourceFile`
 * (`{ path, hcl }`) in the refactor engine and `[string, string][]` in the rule
 * pack — each with its own near-identical reader, and conversions wherever the
 * two met. Nothing was wrong with either; what was wrong was having both, since
 * every new rule had to pick one and every seam between them had to translate.
 * This is the one shape. `SourceFile` won because a named field survives
 * refactoring that a tuple position does not.
 *
 * READING IS ALSO HERE, and for the same reason: `readTfTree` and the rule
 * pack's `readTree` differed only in what they returned, so the walk, the
 * separator normalisation and the skip-unreadable rule were maintained twice.
 *
 * WHY THE TREE CARRIES ITS OWN TRUNCATION FLAG. The walk is bounded (see
 * [[walkFilesBySuffixDetailed]]), so a large enough estate is read in part. A
 * tree that does not say so is indistinguishable from a complete one, and every
 * consumer downstream — the rule pack, the standards report, the posture
 * scorecard — would report on a fraction of the estate in the voice of the
 * whole. Keeping the flag ON the tree makes that impossible to drop by
 * accident: you cannot obtain the files without also being handed the fact.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_TF_TOTAL_BYTES, type WalkResult, walkFilesBySuffixDetailed } from "#app/mcp/modules";

/** one file of Terraform source, repo-relative and POSIX-separated. */
export interface SourceFile {
  /** repo-relative path, posix-separated. */
  path: string;
  hcl: string;
}

/**
 * Why a tree is partial, or null when it is whole.
 *
 * Wider than the WALK's own reason by one case. The walk stops on a count — too
 * many files, too deep — but a tree can also be cut short on SIZE: a hundred
 * generated `.tf` files of tens of megabytes each are a file count the walk is
 * happy with and a heap the run cannot hold. That is a distinct reason and is
 * named as one, because the honest sentence for it ("we stopped reading at N
 * bytes") is not the sentence for either walk bound.
 */
export type TreeTruncation =
  | NonNullable<WalkResult["truncated"]>
  | { reason: "byte-budget"; budget: number }
  | null;

export interface SourceTree {
  files: SourceFile[];
  /** non-null when the walk was cut short — see the module note. */
  truncated: TreeTruncation;
  /**
   * Files found by the walk but too large to hold, repo-relative.
   *
   * Carried rather than dropped because a file the scan declined to open is a
   * hole in the analysis, and a hole nobody is told about reads as a pass. These
   * are real Terraform that a rule would have had something to say about — the
   * report must be able to say "not these" instead of implying they were clean.
   */
  oversize: string[];
}

/**
 * Read every file with `suffix` under `cwd`. An unreadable file is skipped: that
 * makes the scan smaller, never wrong — unlike a truncated WALK, which makes it
 * silently incomplete, and is reported.
 *
 * BOUNDED IN BYTES, not just in file count. The walk's cap is a count, and a
 * count is no protection against size: 2,000 files is a fine number and 2,000
 * generated `.tf` files of five megabytes each is ten gigabytes of heap. So the
 * read is bounded by `MAX_TF_TOTAL_BYTES` in aggregate.
 *
 * THE PER-FILE LIMIT IS THE AGGREGATE ONE, and deliberately not the smaller
 * `MAX_TF_FILE_BYTES`. That constant guards a different hazard: it exists for the
 * call sites that CONCATENATE many files into one string, where the ceiling is
 * V8's ~1 GiB string limit. This reader concatenates nothing — it holds each file
 * as its own string — so the only real constraint is total heap, which the
 * aggregate budget already enforces. Borrowing the smaller number here would
 * refuse to analyse a six-megabyte generated `.tf` that the run could hold
 * perfectly well, and losing analysis is a worse failure than reading a large
 * file slowly. A file only has to be declined when the whole estate could not
 * hold it.
 *
 * WHAT IS DECLINED IS REPORTED. An oversize file goes into `oversize` and reaches
 * the report as a coverage gap. Silence would be the "clean bill of health for
 * code nobody opened" that the walk bounds were made visible to prevent, and the
 * fact that it is one file rather than a whole subtree does not make the silence
 * honest. An UNREADABLE file stays silent, as it always has: a broken symlink or
 * a permission error is not Terraform we chose not to look at.
 */
export interface TreeReadLimits {
  /** largest single file that will be held. Defaults to the whole-tree budget —
   *  a file the estate could hold is never refused for its own size alone. */
  perFile?: number | undefined;
  /** total source bytes held before the read stops and reports truncation. */
  total?: number | undefined;
}

function readTree(cwd: string, suffix: string, limits: TreeReadLimits = {}): SourceTree {
  const total = limits.total ?? MAX_TF_TOTAL_BYTES;
  const perFile = limits.perFile ?? total;
  const walk = walkFilesBySuffixDetailed(cwd, suffix);
  const files: SourceFile[] = [];
  const oversize: string[] = [];
  let bytes = 0;
  let exhausted = false;
  for (const rel of walk.files) {
    // Deliberately tested BEFORE this file is read, so the read always stops on
    // the file that crosses the budget rather than short of it. That overshoots
    // by up to one file, which is the cheaper of the two errors: stopping early
    // would drop a file the estate could hold, and a dropped file is lost
    // analysis. `bytes` is charged in UTF-16 units rather than the stat's byte
    // count on the same reasoning — the ceiling this guards is HEAP, and the
    // string is what occupies it.
    if (bytes >= total) {
      exhausted = true;
      break;
    }
    const posix = rel.replace(/\\/g, "/");
    const abs = join(cwd, rel);
    // Sized before reading, so a file too large to hold is NAMED rather than
    // discovered by the read failing — the difference between a reported gap and
    // a silent one.
    let size: number;
    try {
      size = statSync(abs).size;
    } catch {
      continue; // unreadable — skipped, as it always has been
    }
    if (size > perFile) {
      oversize.push(posix);
      continue;
    }
    let hcl: string;
    try {
      // Read directly rather than through `readTextCapped`: that helper stats the
      // file itself, and we have just done so. At the walk's 2,000-file cap the
      // duplicate cost 2,000 redundant syscalls to re-learn a number already in
      // hand. The size test above is the cap it would otherwise have applied, so
      // this is the same decision made once instead of twice.
      hcl = readFileSync(abs, "utf8");
    } catch {
      continue; // unreadable — skipped, as it always has been
    }
    bytes += hcl.length;
    files.push({ path: posix, hcl });
  }
  // The walk's own bound is reported in preference: it stopped the tree EARLIER
  // than the byte budget could have, so naming the budget would understate how
  // much was never seen.
  const truncated: TreeTruncation = walk.truncated
    ? walk.truncated
    : exhausted
      ? { reason: "byte-budget", budget: total }
      : null;
  return { files, truncated, oversize };
}

/** the `.tf` tree under `cwd` — Terraform-loaded, remediable configuration. */
export function readTfTree(cwd: string, limits?: TreeReadLimits): SourceTree {
  return readTree(cwd, ".tf", limits);
}

/**
 * The OpenTofu-only half of the tree.
 *
 * Read separately from `.tf` rather than by widening that walk, because every
 * rule in the pack but one assumes "`.tf` ⇒ Terraform-loaded". Only the dialect
 * rule needs both, and it needs them labelled — a `.tofu` file shadowing a `.tf`
 * one is a fact about the PAIR.
 */
export function readTofuTree(cwd: string, limits?: TreeReadLimits): SourceTree {
  return readTree(cwd, ".tofu", limits);
}

/**
 * The `.tfvars` inputs (`.auto.tfvars` included). Not configuration, so no rule
 * reads them as blocks; the hardcoded-secret rule reads their assignments.
 */
export function readTfvarsTree(cwd: string, limits?: TreeReadLimits): SourceTree {
  return readTree(cwd, ".tfvars", limits);
}

/** The `.tfvars.json` inputs (`.auto.tfvars.json` included), read as JSON pairs. */
export function readTfvarsJsonTree(cwd: string, limits?: TreeReadLimits): SourceTree {
  return readTree(cwd, ".tfvars.json", limits);
}

/** How many oversize paths a gap names before it stops listing them. A gap is a
 *  sentence in a report, not a manifest; past a handful the count carries the
 *  fact and the list only buries it. */
const OVERSIZE_NAMED = 5;

/** how a declined-for-size file reads in a coverage report. Names the files,
 *  because unlike a truncated walk this gap knows exactly what went unread. */
export function describeOversize(paths: readonly string[]): string {
  const named = paths.slice(0, OVERSIZE_NAMED).join(", ");
  const rest = paths.length - OVERSIZE_NAMED;
  const list = rest > 0 ? `${named} and ${rest} more` : named;
  return (
    `${paths.length} file(s) were too large to read and were NOT scanned (${list}) — ` +
    "no rule reports on them, so their absence from the findings below is not a pass"
  );
}

/** how a truncated tree reads in a coverage report, in the report's own words. */
export function describeTruncation(t: NonNullable<TreeTruncation>, suffix = ".tf"): string {
  switch (t.reason) {
    case "file-cap":
      return `the workspace walk stopped at its ${t.cap}-file limit, so an unknown number of \`${suffix}\` files were never read — findings below cover only what was walked`;
    case "max-depth":
      return `the workspace walk stopped at its ${t.maxDepth}-directory depth limit, so \`${suffix}\` files nested deeper were never read — findings below cover only what was walked`;
    case "byte-budget":
      return `the workspace read stopped at its ${Math.round(t.budget / (1024 * 1024))} MiB source limit, so an unknown number of \`${suffix}\` files were never read — findings below cover only what was read`;
  }
}
