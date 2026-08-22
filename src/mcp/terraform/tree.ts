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

import { join } from "node:path";
import {
  MAX_TF_FILE_BYTES,
  MAX_TF_TOTAL_BYTES,
  readTextCapped,
  walkFilesBySuffixDetailed,
  type WalkResult,
} from "#app/mcp/modules";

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
}

/**
 * Read every file with `suffix` under `cwd`. An unreadable file is skipped: that
 * makes the scan smaller, never wrong — unlike a truncated WALK, which makes it
 * silently incomplete, and is reported.
 *
 * BOUNDED IN BYTES, not just in file count. The walk's cap is a count, and a
 * count is no protection against size: 2,000 files is a fine number and 2,000
 * generated `.tf` files of five megabytes each is ten gigabytes of heap. So the
 * same two limits the rest of the engine reads Terraform under apply here —
 * `MAX_TF_FILE_BYTES` per file, `MAX_TF_TOTAL_BYTES` in aggregate — and this is
 * why the read goes through `readTextCapped` rather than a bare `readFileSync`.
 *
 * The two limits are reported differently ON PURPOSE. An oversize single file is
 * skipped like an unreadable one and NOT called truncation: it is one file the
 * scan declines to hold, the same judgement `readTextCapped` makes everywhere
 * else, and the tree around it was still read in full. Exhausting the aggregate
 * budget is different in kind — it stops the read mid-tree and leaves an unknown
 * number of files unopened — so it sets `truncated`, and every consumer that
 * already disclaims coverage for a bounded walk disclaims it for this too. The
 * alternative, dropping files silently, is precisely the "clean bill of health
 * for code nobody opened" the walk bounds were made visible to prevent.
 */
export interface TreeReadLimits {
  /** largest single file that will be held. Larger ones are skipped. */
  perFile?: number | undefined;
  /** total source bytes held before the read stops and reports truncation. */
  total?: number | undefined;
}

function readTree(cwd: string, suffix: string, limits: TreeReadLimits = {}): SourceTree {
  const perFile = limits.perFile ?? MAX_TF_FILE_BYTES;
  const total = limits.total ?? MAX_TF_TOTAL_BYTES;
  const walk = walkFilesBySuffixDetailed(cwd, suffix);
  const files: SourceFile[] = [];
  let bytes = 0;
  let exhausted = false;
  for (const rel of walk.files) {
    if (bytes >= total) {
      exhausted = true;
      break;
    }
    const hcl = readTextCapped(join(cwd, rel), perFile);
    if (hcl === null) continue; // unreadable or oversize — skipped, as everywhere else
    bytes += hcl.length;
    files.push({ path: rel.replace(/\\/g, "/"), hcl });
  }
  // The walk's own bound is reported in preference: it stopped the tree EARLIER
  // than the byte budget could have, so naming the budget would understate how
  // much was never seen.
  const truncated: TreeTruncation = walk.truncated
    ? walk.truncated
    : exhausted
      ? { reason: "byte-budget", budget: total }
      : null;
  return { files, truncated };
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

/** how a truncated tree reads in a coverage report, in the report's own words. */
export function describeTruncation(t: NonNullable<TreeTruncation>): string {
  switch (t.reason) {
    case "file-cap":
      return `the workspace walk stopped at its ${t.cap}-file limit, so an unknown number of \`.tf\` files were never read — findings below cover only what was walked`;
    case "max-depth":
      return `the workspace walk stopped at its ${t.maxDepth}-directory depth limit, so \`.tf\` files nested deeper were never read — findings below cover only what was walked`;
    case "byte-budget":
      return `the workspace read stopped at its ${Math.round(t.budget / (1024 * 1024))} MiB source limit, so an unknown number of \`.tf\` files were never read — findings below cover only what was read`;
  }
}
