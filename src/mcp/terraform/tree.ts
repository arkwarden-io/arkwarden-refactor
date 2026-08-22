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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { walkFilesBySuffixDetailed, type WalkResult } from "#app/mcp/modules";

/** one file of Terraform source, repo-relative and POSIX-separated. */
export interface SourceFile {
  /** repo-relative path, posix-separated. */
  path: string;
  hcl: string;
}

/** why a walk stopped early, or null when it saw the whole tree. */
export type TreeTruncation = WalkResult["truncated"];

export interface SourceTree {
  files: SourceFile[];
  /** non-null when the walk was cut short — see the module note. */
  truncated: TreeTruncation;
}

/** Read every file with `suffix` under `cwd`. An unreadable file is skipped:
 *  that makes the scan smaller, never wrong — unlike a truncated WALK, which
 *  makes it silently incomplete, and is reported. */
function readTree(cwd: string, suffix: string): SourceTree {
  const walk = walkFilesBySuffixDetailed(cwd, suffix);
  const files: SourceFile[] = [];
  for (const rel of walk.files) {
    try {
      files.push({ path: rel.replace(/\\/g, "/"), hcl: readFileSync(join(cwd, rel), "utf8") });
    } catch {
      /* skip unreadable file */
    }
  }
  return { files, truncated: walk.truncated };
}

/** the `.tf` tree under `cwd` — Terraform-loaded, remediable configuration. */
export function readTfTree(cwd: string): SourceTree {
  return readTree(cwd, ".tf");
}

/**
 * The OpenTofu-only half of the tree.
 *
 * Read separately from `.tf` rather than by widening that walk, because every
 * rule in the pack but one assumes "`.tf` ⇒ Terraform-loaded". Only the dialect
 * rule needs both, and it needs them labelled — a `.tofu` file shadowing a `.tf`
 * one is a fact about the PAIR.
 */
export function readTofuTree(cwd: string): SourceTree {
  return readTree(cwd, ".tofu");
}

/** how a truncated tree reads in a coverage report, in the report's own words. */
export function describeTruncation(t: NonNullable<TreeTruncation>): string {
  return t.reason === "file-cap"
    ? `the workspace walk stopped at its ${t.cap}-file limit, so an unknown number of \`.tf\` files were never read — findings below cover only what was walked`
    : `the workspace walk stopped at its ${t.maxDepth}-directory depth limit, so \`.tf\` files nested deeper were never read — findings below cover only what was walked`;
}
