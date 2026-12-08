import type { LocalToolContext } from "#app/mcp/localContext";
import { groupIdFromBranch, type OpenRemediationPr, remediationBranchFor } from "#app/mcp/staleFix";
import {
  capSeededConcerns,
  type PrioritySignals,
  prioritizeGroups,
  type SeedCapResult,
  type SeedCaps,
} from "#app/mcp/terraform/coverage";
import {
  annotateGroups,
  groupConcerns,
  groupConcernsByRule,
  planBatches,
} from "#app/mcp/terraform/decisions";
import { recordConcernKeys, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { type Suppression, suppressConcerns } from "#app/mcp/terraform/suppressions";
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
import { recordConcernSites } from "#app/mcp/terraform/verifySites";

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
  /** set only when `seedCaps` applied: what the caps held back of `active`. */
  capped?: Omit<SeedCapResult, "admitted">;
}

/**
 * The reported set: in-scope Terraform concerns ≥ threshold, sorted, with
 * suppressions annotated (not removed). Pure apart from reading the run's
 * suppression policy — no session state — so the findings gate can compute the
 * same set without touching the agent's verify baseline.
 */
export function annotateConcerns(
  rawConcerns: Concern[],
  opts: {
    cwd: string;
    minRank: number;
    inScope?: (c: Concern) => boolean;
    /** which files count as Terraform; the fix loop's `isTerraformConcern` by default. */
    isTerraform?: ((c: Concern) => boolean) | undefined;
    /** which inline directives may suppress; all of them when absent. */
    inlineAccepted?: ((directive: Suppression) => boolean) | undefined;
  },
): Concern[] {
  const inScope = opts.inScope ?? (() => true);
  return suppressConcerns(
    sortConcerns(dedupe(rawConcerns))
      .filter(opts.isTerraform ?? isTerraformConcern)
      .filter(inScope)
      .filter((c) => SEVERITY_RANK[c.severity] >= opts.minRank),
    opts.cwd,
    undefined,
    opts.inlineAccepted,
  );
}

/** The branch this run's PRs target, as `create_pull_request` resolves it: the
 *  `base_branch` input, else the branch the run started on, else the default. */
function remediationBaseOf(ctx: LocalToolContext): string | undefined {
  const head = ctx.toolState.initialHead;
  return (
    ctx.payload.baseBranch?.trim() ||
    (head?.kind === "branch" ? head.name : undefined) ||
    ctx.repo?.data.default_branch?.trim() ||
    undefined
  );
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
    /** How this call affects the session's verify baseline. `replace` (default)
     *  is for the full-workspace sources (`scan`, `read_findings`). The narrow
     *  concern sources (`detect_plan_drift`, `ingest_external_findings`) pass
     *  `merge`: their small set must JOIN an existing scan baseline, not clobber
     *  it — otherwise a later `terraform_verify_remediation` diffs the full
     *  re-scan against the narrow set and reports every pre-existing scanner
     *  concern as a false regression. */
    baselineMode?: "replace" | "merge";
    /** Tie-break signals for group order (see `prioritizeGroups`). Omitted, the
     *  groups keep the severity-then-id order they always had. */
    priority?: PrioritySignals;
    /** Admission caps for an EXTERNAL source (see `capSeededConcerns`). Applied
     *  to the active set only, after the verify baseline above is captured from
     *  the full raw set — so a capped concern the re-scan still sees can never
     *  read as a regression. */
    seedCaps?: SeedCaps;
    /** The repository's open remediation PRs (see `listOpenRemediationPrs`), so
     *  a group that already has one keeps its branch. */
    openRemediationPrs?: readonly OpenRemediationPr[];
    /** The concerns were scanned off the tree in `cwd` as it is now, so their
     *  lines name today's resources (see `recordConcernSites`). Only
     *  `terraform_scan` sets it: a findings file or external report may
     *  describe another commit. */
    linesMatchTree?: boolean;
  },
): ConcernResult {
  const fullBaseline = dedupe(rawConcerns);
  const session = scanSessionOf(ctx.toolState);
  const merge = opts.baselineMode === "merge";
  const union = (prior: string[] | undefined, next: string[]) =>
    merge ? [...new Set([...(prior ?? []), ...next])] : next;
  session.baselineConcernIds = union(
    session.baselineConcernIds,
    fullBaseline.map((c) => c.id),
  );
  session.baselineConcernKeys = union(
    session.baselineConcernKeys,
    fullBaseline.map((c) => concernKeyOf(c)),
  );
  recordConcernKeys(session, fullBaseline);
  if (fullBaseline.length > 0) session.scanReportedConcerns = true;
  recordConcernSites(session, fullBaseline, opts.cwd, opts.linesMatchTree ?? false);
  // the files already unformatted at this (pre-fix) scan. terraform_validate
  // subtracts these so PRE-EXISTING `terraform fmt` drift can't force a
  // whole-file reformat into a scoped fix. Captured from the raw set (fmt
  // concerns survive the threshold/scope filters that shape `active`).
  session.baselineFmtDriftFiles = union(
    session.baselineFmtDriftFiles,
    fullBaseline.filter((c) => c.source === "terraform-fmt").map((c) => c.location.file),
  );

  const annotated = annotateConcerns(rawConcerns, opts);
  // Cross-scanner canonical dedupe (2c) is applied ONLY to the ACTIVE set that
  // feeds grouping/PRs/coLocated/display — NOT to `annotated` or the baseline. The
  // ✗→✓ verifier re-scans raw and key-maps requested ids through `lastScanConcerns`
  // (= annotated) and `baselineConcernKeys`, both of which stay raw, so collapsing a
  // cross-tool duplicate here can never make the verifier read a merged-away concern
  // as resolved or as a regression. The user still gets ONE PR per cross-tool dup.
  const unsuppressed = dedupeCrossScanner(annotated.filter((c) => !c.suppression));
  const seeded = opts.seedCaps ? capSeededConcerns(unsuppressed, opts.seedCaps) : undefined;
  const active = seeded ? seeded.admitted : unsuppressed;
  const suppressed = annotated.filter((c) => c.suppression);

  const annotatedGroups = annotateGroups(
    opts.grouping === "rule" ? groupConcernsByRule(active) : groupConcerns(active),
    active,
    opts.autonomyThreshold,
  );
  const base = remediationBaseOf(ctx);
  const defaultBranch = ctx.repo?.data.default_branch?.trim() || undefined;
  const branchFor = (id: string) =>
    remediationBranchFor(id, base, defaultBranch, opts.openRemediationPrs);
  const groups = (
    opts.priority ? prioritizeGroups(annotatedGroups, active, opts.priority) : annotatedGroups
  ).map((g) => ({ ...g, branch: branchFor(g.id) }));
  const planned = planBatches(groups);
  const batchId = planned.batch_branch ? groupIdFromBranch(planned.batch_branch) : null;
  const batchPlan = batchId ? { ...planned, batch_branch: branchFor(batchId) } : planned;

  recordRemediationGroups(session, groups, batchPlan);

  const bySeverity: Record<string, number> = {};
  for (const c of active) bySeverity[c.severity] = (bySeverity[c.severity] ?? 0) + 1;

  return {
    active,
    suppressed,
    annotated,
    groups,
    batchPlan,
    bySeverity,
    ...(seeded ? { capped: { capped: seeded.capped, cappedByRule: seeded.cappedByRule } } : {}),
  };
}

/** Remember each group's branch and the concern ids it must clear (first sighting wins), so
 *  the push gate can require the re-scan to cover every one of them. */
function recordRemediationGroups(
  session: ReturnType<typeof scanSessionOf>,
  groups: readonly { id: string; branch?: string | undefined; concern_ids: string[] }[],
  batchPlan: { batchable: string[]; batch_branch: string | null },
): void {
  session.remediationGroups ??= [];
  const known = session.remediationGroups;
  const add = (id: string, branch: string | undefined, ids: string[]) => {
    if (!branch || ids.length === 0 || known.some((g) => g.branch === branch)) return;
    known.push({ id, branch, concern_ids: [...ids] });
  };
  for (const g of groups) add(g.id, g.branch, g.concern_ids);
  if (batchPlan.batch_branch) {
    const members = new Set(batchPlan.batchable);
    add(
      batchPlan.batch_branch,
      batchPlan.batch_branch,
      groups.filter((g) => members.has(g.id)).flatMap((g) => g.concern_ids),
    );
  }
}
