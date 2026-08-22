/**
 * What every native rule is handed, and the shape every native rule has.
 *
 * WHY THIS EXISTS. `NATIVE_RULES` declares sixteen rules with uniform metadata —
 * id, band, category, what the finding asserts and what it pointedly does not —
 * and that registry is the reason a rule cannot quietly promote itself into a
 * verdict it has no evidence for. Execution had no equivalent. The scan
 * hand-wired nine different call shapes (per file, whole tree, `(cwd, files)`,
 * find-then-convert in two steps, one carrying a threshold), so:
 *
 *   - a rule could exist in the registry and never be run, or be run and never
 *     be declared, and nothing could detect either;
 *   - the derivations several rules share — grouping the tree by directory,
 *     deciding which directories are roots — were recomputed per rule, because
 *     there was nowhere to put them;
 *   - a rule's coverage gap had to be plumbed out by hand, which is why only the
 *     two schema-backed rules ever reported one.
 *
 * The registry in [[nativeRuleScanners]] closes all three: one shape, one place
 * to add a rule, and a test that asserts the declared and executed sets are the
 * same set.
 *
 * WHY THE DERIVATIONS ARE LAZY. Most rules need the tree and nothing else. The
 * directory grouping and root classification are wanted by three, and the root
 * classification concatenates every file in a directory to make its judgement —
 * real work on a large estate, and wasted whenever no rule asks. They are
 * computed on first access and then held, so a scan pays for each at most once
 * and only if something wants it.
 */

import {
  classifyRootDirs,
  type FilesByDir,
  groupFilesByDir,
  type RootClassification,
} from "#app/mcp/roots";
import type { CoverageGap, Concern } from "#app/mcp/terraform/types";
import type { SourceFile, TreeTruncation } from "#app/mcp/terraform/tree";

export interface RuleContext {
  /**
   * The directory the scan is rooted at. Needed only by the rules that ask what
   * the INSTALLED provider declares — everything else is derivable from the
   * source, and a rule that reaches for `cwd` without needing the schema is
   * almost certainly doing I/O it should not.
   */
  readonly cwd: string;
  /** the `.tf` tree, read once for the whole scan. */
  readonly files: readonly SourceFile[];
  /** the `.tofu` half. Only the dialect rule needs it; empty on a repo with none. */
  readonly tofuFiles: readonly SourceFile[];
  /** non-null when the walk was bounded before it finished — see [[tree]]. */
  readonly truncated: TreeTruncation;
  /** how many times a literal must repeat in one directory before it is reported. */
  readonly repeatedLiteralThreshold: number;
  /** the tree grouped by directory. Computed once per scan, on first ask. */
  byDir(): FilesByDir;
  /** which directories are Terraform roots. Computed once per scan, on first ask. */
  roots(): RootClassification;
}

/** what a rule scanner returns: its findings, and anything it could not see. */
export interface RuleScanResult {
  concerns: Concern[];
  /** gaps in THIS scanner's coverage. Absent when it saw everything it needed. */
  gaps?: CoverageGap[];
}

/**
 * One executable unit of the native pack.
 *
 * `rules` is the contract with the registry: every id here must exist in
 * `NATIVE_RULES`, and every id in `NATIVE_RULES` must be claimed by exactly one
 * scanner. A scanner may own several rules — the interface-hygiene scan derives
 * three findings from one parse of a directory, and splitting it into three
 * would mean parsing three times.
 */
export interface NativeRuleScanner {
  /** for logs and test failures — the scanner's own name, not a rule id. */
  name: string;
  /** the `NATIVE_RULES` ids this scanner is responsible for producing. */
  rules: readonly string[];
  scan(ctx: RuleContext): RuleScanResult;
}

export interface RuleContextInput {
  cwd: string;
  files: readonly SourceFile[];
  tofuFiles?: readonly SourceFile[];
  truncated?: TreeTruncation;
  repeatedLiteralThreshold: number;
}

export function createRuleContext(input: RuleContextInput): RuleContext {
  let byDirCache: FilesByDir | null = null;
  let rootsCache: RootClassification | null = null;
  return {
    cwd: input.cwd,
    files: input.files,
    tofuFiles: input.tofuFiles ?? [],
    truncated: input.truncated ?? null,
    repeatedLiteralThreshold: input.repeatedLiteralThreshold,
    byDir() {
      byDirCache ??= groupFilesByDir(input.files);
      return byDirCache;
    },
    roots() {
      rootsCache ??= classifyRootDirs(this.byDir());
      return rootsCache;
    },
  };
}
