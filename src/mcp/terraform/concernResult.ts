import type { LocalToolContext } from "#app/mcp/localContext";
import {
  annotateGroups,
  groupConcerns,
  groupConcernsByRule,
  planBatches,
} from "#app/mcp/terraform/decisions";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppressConcerns } from "#app/mcp/terraform/suppressions";
import { dedupeCrossScanner } from "#app/mcp/terraform/taxonomy";
import {
  type Concern,
  concernKeyOf,
  dedupe,
  isTerraformConcern,
  SEVERITY_RANK,
  type Severity,
  sortConcerns,
} from "#app/mcp/terraform/types";

export interface ConcernResult {
  /** non-suppressed concerns ≥ threshold, sorted */
  active: Concern[];
  /** concerns that matched a suppression rule */
  suppressed: Concern[];
  /** active ∪ suppressed (post-suppression annotation) — scan stores this as lastScanConcerns */
  annotated: Concern[];
  groups: ReturnType<typeof annotateGroups>;
  batchPlan: ReturnType<typeof planBatches>;
  bySeverity: Record<string, number>;
}

/**
 * The shared concerns→result pipeline behind `terraform_scan` and `read_findings`:
 * capture the line-pinned + line-independent baseline (so verify's regression diff
 * is apples-to-apples), filter to in-scope Terraform concerns ≥ threshold, apply
 * suppressions, group + annotate autonomy, plan batches, and tally by severity.
 * Both tools then wrap their own envelope around this. The diff-scope predicate is
 * `scan`-only (defaults to "everything in scope"); `lastScanConcerns` is written by
 * `scan` from `annotated`, not here, since `read_findings` does not set it.
 */
export function buildConcernResult(
  ctx: LocalToolContext,
  rawConcerns: Concern[],
  opts: {
    cwd: string;
    minRank: number;
    grouping: "file" | "rule";
    autonomyThreshold: Severity;
    inScope?: (c: Concern) => boolean;
  },
): ConcernResult {
  const fullBaseline = dedupe(rawConcerns);
  const session = scanSessionOf(ctx.toolState);
  session.baselineConcernIds = fullBaseline.map((c) => c.id);
  session.baselineConcernKeys = fullBaseline.map((c) => concernKeyOf(c));
  // the files already unformatted at this (pre-fix) scan. terraform_validate
  // subtracts these so PRE-EXISTING `terraform fmt` drift can't force a
  // whole-file reformat into a scoped fix. Captured from the raw set (fmt
  // concerns survive the threshold/scope filters that shape `active`).
  session.baselineFmtDriftFiles = fullBaseline
    .filter((c) => c.source === "terraform-fmt")
    .map((c) => c.location.file);

  const inScope = opts.inScope ?? (() => true);
  const annotated = suppressConcerns(
    sortConcerns(dedupe(rawConcerns))
      .filter(isTerraformConcern)
      .filter(inScope)
      .filter((c) => SEVERITY_RANK[c.severity] >= opts.minRank),
    opts.cwd,
  );
  // Cross-scanner canonical dedupe (2c) is applied ONLY to the ACTIVE set that
  // feeds grouping/PRs/coLocated/display — NOT to `annotated` or the baseline. The
  // ✗→✓ verifier re-scans raw and key-maps requested ids through `lastScanConcerns`
  // (= annotated) and `baselineConcernKeys`, both of which stay raw, so collapsing a
  // cross-tool duplicate here can never make the verifier read a merged-away concern
  // as resolved or as a regression. The user still gets ONE PR per cross-tool dup.
  const active = dedupeCrossScanner(annotated.filter((c) => !c.suppression));
  const suppressed = annotated.filter((c) => c.suppression);

  const groups = annotateGroups(
    opts.grouping === "rule" ? groupConcernsByRule(active) : groupConcerns(active),
    active,
    opts.autonomyThreshold,
  );
  const batchPlan = planBatches(groups);

  const bySeverity: Record<string, number> = {};
  for (const c of active) bySeverity[c.severity] = (bySeverity[c.severity] ?? 0) + 1;

  return { active, suppressed, annotated, groups, batchPlan, bySeverity };
}