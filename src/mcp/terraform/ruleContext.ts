/**
 * What every native rule is handed, and the shape every native rule has.
 *
 * WHY THIS EXISTS. `NATIVE_RULES` declares its rules with uniform metadata —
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
 * The registry in [[nativeRuleScanners]] closes the first and third: one shape,
 * one place to add a rule, and a test that asserts the declared and executed
 * sets are the same set.
 *
 * WHAT IT DOES NOT CLOSE. The shared derivations — grouping the tree by
 * directory, classifying which directories are roots — are still computed
 * inside each of the three rules that want them, so a scan does that work three
 * times over. Hoisting it onto the context is the obvious next step and is
 * deliberately not taken here: the three entry points take a file list and are
 * covered by tests that call them directly, so threading a precomputed grouping
 * through them is a change to their contracts, not to this one. Adding the
 * accessor before anything could use it would only have moved the duplication
 * behind a method that looked as though it had solved it.
 */

import type { IdentifierStyle } from "#app/mcp/terraform/identifierStyle";
import type { NamingPolicy } from "#app/mcp/terraform/namingPolicy";
import type { PlanFile } from "#app/mcp/terraform/plan";
import {
  NO_SUPPLY_CHAIN_INPUTS,
  type SupplyChainInputs,
} from "#app/mcp/terraform/supplyChainInputs";
import type { SourceFile, TreeTruncation } from "#app/mcp/terraform/tree";
import type { Concern, CoverageGap } from "#app/mcp/terraform/types";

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
  /** the `.tfvars` inputs. Only the hardcoded-secret rule reads them; empty on a repo with none. */
  readonly tfvarsFiles: readonly SourceFile[];
  /** non-null when the walk was bounded before it finished — see [[tree]]. */
  readonly truncated: TreeTruncation;
  /** how many times a literal must repeat in one directory before it is reported. */
  readonly repeatedLiteralThreshold: number;
  /** the `identifier_style` setting; `off` unless the repository opted in. */
  readonly identifierStyle: IdentifierStyle;
  /** the `naming:` block; null unless the repository opted in to the cloud-name rules. */
  readonly naming: NamingPolicy | null;
  /**
   * The plan JSON the workflow supplied, parsed; null when it supplied none. Only
   * the cloud-name rules read it, for names a variable builds. See [[suppliedPlan]].
   */
  readonly plan: PlanFile | null;
  /**
   * Lock files, CI pipeline files and dependency-bot configuration — what the supply-chain rules
   * read besides Terraform source. Empty when the caller read none; those rules then report nothing.
   */
  readonly supplyChain: SupplyChainInputs;
}

/** what a rule scanner returns: its findings, and anything it could not see. */
interface RuleScanResult {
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
  tfvarsFiles?: readonly SourceFile[];
  truncated?: TreeTruncation;
  repeatedLiteralThreshold: number;
  identifierStyle?: IdentifierStyle | undefined;
  naming?: NamingPolicy | null | undefined;
  plan?: PlanFile | null | undefined;
  supplyChain?: SupplyChainInputs | undefined;
}

export function createRuleContext(input: RuleContextInput): RuleContext {
  return {
    cwd: input.cwd,
    files: input.files,
    tofuFiles: input.tofuFiles ?? [],
    tfvarsFiles: input.tfvarsFiles ?? [],
    truncated: input.truncated ?? null,
    repeatedLiteralThreshold: input.repeatedLiteralThreshold,
    identifierStyle: input.identifierStyle ?? "off",
    naming: input.naming ?? null,
    plan: input.plan ?? null,
    supplyChain: input.supplyChain ?? NO_SUPPLY_CHAIN_INPUTS,
  };
}
