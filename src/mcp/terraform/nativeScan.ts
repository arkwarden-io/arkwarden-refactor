/**
 * The native rule pack as a scanner — one `ScannerOutcome` alongside trivy /
 * checkov / tflint, so everything downstream (grouping, severity gating,
 * suppressions, SARIF, the evidence bundle, the ✗→✓ verifier) treats our own
 * findings exactly like anyone else's, with no special-casing.
 *
 * It re-derives every finding from the tree on each run, which is what makes the
 * ✗→✓ loop work: fix the code and the finding's content id is simply absent from
 * the re-scan.
 *
 * WHAT THIS FILE DOES, NOW THAT IT IS NOT A SWITCHBOARD. It reads the tree once,
 * builds the shared context, runs every scanner in [[nativeRuleScanners]], and
 * assembles the outcome. Which rules exist and how each is derived are decided
 * in the registry and in the rule modules respectively; adding a rule does not
 * touch this file.
 */

import type { IdentifierStyle } from "#app/mcp/terraform/identifierStyle";
import type { NamingPolicy } from "#app/mcp/terraform/namingPolicy";
import {
  NATIVE_RULE_SCANNERS,
  WORKSPACE_OVERSIZE_GAP,
  WORKSPACE_TRUNCATED_GAP,
} from "#app/mcp/terraform/nativeRuleScanners";
import { NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import type { PlanFile } from "#app/mcp/terraform/plan";
import { DEFAULT_REPEAT_THRESHOLD } from "#app/mcp/terraform/repeatedLiteral";
import { createRuleContext, type RuleContext } from "#app/mcp/terraform/ruleContext";
import { readSupplyChainInputs } from "#app/mcp/terraform/supplyChainInputs";
import {
  describeOversize,
  describeTruncation,
  readTfTree,
  readTfvarsJsonTree,
  readTfvarsTree,
  readTofuTree,
  type SourceTree,
} from "#app/mcp/terraform/tree";
import type { Concern, CoverageGap, ScannerOutcome } from "#app/mcp/terraform/types";
import type { TreeSnapshot } from "#app/mcp/treeSnapshot";

export interface NativeScanOptions {
  /** how many times a string must repeat in one directory before
   *  `repeated-literal` reports it. See [[DEFAULT_REPEAT_THRESHOLD]]. */
  repeatedLiteralThreshold?: number | undefined;
  /** the `identifier_style` setting. Undefined is `off`: the rule is opt-in. */
  identifierStyle?: IdentifierStyle | undefined;
  /** the `naming:` block. Undefined or null: the cloud-name rules are off. */
  naming?: NamingPolicy | null | undefined;
  /** the plan JSON the workflow supplied, parsed, so the cloud-name rules can judge a name a
   *  variable builds. Undefined: only literal names are judged. */
  plan?: PlanFile | undefined;
  /**
   * The `.tf` tree, already read.
   *
   * For a caller that has just read the same tree for its own reasons — the
   * standards report counts conventions off the source AND scans it — so the
   * estate is read once per operation rather than once per consumer. Omit it
   * and the tree is read here, which is the ordinary path.
   *
   * The contract is that this IS the `.tf` tree under `cwd`: `cwd` still
   * resolves the provider schema and the `.tofu` half, so passing files from a
   * different tree would produce a report whose halves describe different
   * repositories. Callers that cannot guarantee that should omit it.
   *
   * Pass the whole `SourceTree`, not just its files, so a tree that was
   * TRUNCATED carries that fact in with it — handing over the files alone is
   * how a partial estate comes to be reported as a whole one.
   */
  tree?: SourceTree | undefined;
  /** the scan's snapshot of the checkout, so the tree is read once per scan
   *  rather than once by every reader. Omit it and the files are read here. */
  snap?: TreeSnapshot | undefined;
}

/**
 * Run the native pack over `cwd`.
 *
 * `ran` is always true: most rules need nothing but the source text, so the pack
 * itself never fails to run. What CAN fail is a rule's coverage, and every such
 * gap is reported through `partial` rather than folded into a silent "found
 * nothing" — the two schema-backed rules when the installed provider schema is
 * unavailable, and every rule at once when the workspace walk was bounded before
 * it finished.
 */
export function scanNative(cwd: string, opts: NativeScanOptions = {}): ScannerOutcome {
  const tree = opts.tree ?? readTfTree(cwd, undefined, opts.snap);
  // Read lazily-ish: only the dialect scanner wants `.tofu`, but it is one
  // bounded walk over a suffix most repos do not use at all, and threading it
  // through the context keeps the scanners uniform. Likewise the var-files, only
  // for the hardcoded-secret rule: a value kept out of the `.tf` source is most
  // often committed there instead.
  const sideTrees = {
    ".tofu": readTofuTree(cwd, undefined, opts.snap),
    ".tfvars": readTfvarsTree(cwd, undefined, opts.snap),
    ".tfvars.json": readTfvarsJsonTree(cwd, undefined, opts.snap),
  };
  const ctx: RuleContext = createRuleContext({
    cwd,
    files: tree.files,
    tofuFiles: sideTrees[".tofu"].files,
    tfvarsFiles: [...sideTrees[".tfvars"].files, ...sideTrees[".tfvars.json"].files],
    truncated: tree.truncated,
    repeatedLiteralThreshold: opts.repeatedLiteralThreshold ?? DEFAULT_REPEAT_THRESHOLD,
    identifierStyle: opts.identifierStyle,
    naming: opts.naming,
    plan: opts.plan,
    supplyChain: readSupplyChainInputs(cwd, opts.snap),
  });

  const concerns: Concern[] = [];
  const gaps: CoverageGap[] = [];
  for (const scanner of NATIVE_RULE_SCANNERS) {
    const result = scanner.scan(ctx);
    concerns.push(...result.concerns);
    if (result.gaps) gaps.push(...result.gaps);
  }

  // A truncated walk blinds every rule at once, so it is the pack's gap rather
  // than any one scanner's — no rule can report on a file it was never handed.
  if (tree.truncated) {
    gaps.push({ check: WORKSPACE_TRUNCATED_GAP, reason: describeTruncation(tree.truncated) });
  }

  // A file too large to hold blinds every rule ON THAT FILE, so it belongs to the
  // pack for the same reason truncation does. Named individually: unlike a
  // truncated walk, this gap knows exactly which code went unread, and saying so
  // is the difference between a reader who can go and look and one who cannot.
  // The side trees blind the rules that read them the same way. A truncation
  // already reported for `.tf` covers theirs (one gap per check, below).
  for (const [suffix, side] of Object.entries(sideTrees)) {
    if (side.truncated) {
      gaps.push({
        check: WORKSPACE_TRUNCATED_GAP,
        reason: describeTruncation(side.truncated, suffix),
      });
    }
  }
  const oversize = [...tree.oversize, ...Object.values(sideTrees).flatMap((t) => t.oversize)];
  if (oversize.length > 0) {
    gaps.push({ check: WORKSPACE_OVERSIZE_GAP, reason: describeOversize(oversize) });
  }

  // Deduped by `check`: the two schema-backed rules go blind for the same single
  // reason and say so under the same id, and reporting it twice would overstate
  // the number of distinct things that went wrong.
  const seen = new Set<string>();
  const partial = gaps.filter((g) => !seen.has(g.check) && seen.add(g.check));

  return {
    source: NATIVE_SOURCE,
    ran: true,
    concerns,
    ...(partial.length ? { partial } : {}),
  };
}
