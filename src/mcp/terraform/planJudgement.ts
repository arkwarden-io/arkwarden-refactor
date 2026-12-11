/**
 * What a plan MEANS, decided from its change set and the operator's `allow_replace`.
 *
 * Two places reach this verdict and must reach the same one: the `terraform_plan`
 * tool (which records it in the run's session for the push-time gates) and the
 * `plan-verdict` command (a job with no credentials and no model, reading a bundle
 * a credentials job wrote). Both build the per-root summaries their own way and
 * hand them here, so a change to what counts as high blast or as an uncovered
 * stateful destroy is made once.
 *
 * Pure.
 */

import { partitionStatefulDestroy } from "#app/mcp/guardrails/terraformGates";
import {
  type AggregatedPlan,
  aggregatePlans,
  type BlastRadius,
  classifyDestructive,
  computeBlastRadius,
  type DestroyClassification,
  type RootPlan,
} from "#app/mcp/terraform/plan";

export interface PlanJudgement {
  agg: AggregatedPlan;
  classified: DestroyClassification;
  blastRadius: BlastRadius;
  /** the stateful destroy/replaces `allow_replace` does not cover: what the push-time destroy gate blocks. */
  blockedDestructive: DestroyClassification["stateful"];
  /** why a person must look at this plan; empty when nothing crossed a line. */
  escalationReasons: string[];
}

export function judgePlans(roots: RootPlan[], allowReplace: string[]): PlanJudgement {
  const agg = aggregatePlans(roots);
  const classified = classifyDestructive(agg.destructive);
  const blastRadius = computeBlastRadius(agg.changed);
  const { blocked: blockedDestructive } = partitionStatefulDestroy(
    classified.stateful,
    allowReplace,
  );
  const escalationReasons: string[] = [];
  if (blastRadius.tier === "high") {
    escalationReasons.push(
      `high blast radius (${blastRadius.resourceCount} resources / ${blastRadius.modules.length} modules)`,
    );
  }
  if (classified.stateful.length > 0) {
    escalationReasons.push(
      `${classified.stateful.length} stateful resource(s) would be destroyed/replaced`,
    );
  }
  if (!agg.idempotent) escalationReasons.push("non-deterministic plan (perpetual-diff smell)");
  return { agg, classified, blastRadius, blockedDestructive, escalationReasons };
}
