/**
 * The grace reserve: a slice of the run's token and cost ceilings held back so
 * that a run which exhausts its budget can still deliver what it already found.
 *
 * THE FAILURE THIS EXISTS FOR. A review agent accumulates findings across many
 * turns and posts them in ONE call to `create_pull_request_review` at the end.
 * When a quota trips before that call, the run has spent its entire budget and
 * the user receives nothing — not a partial review, not a list of what was
 * found, nothing. The money was spent either way; only the delivery was lost.
 *
 * WHY A RESERVE AND NOT AN OVERDRAFT. Letting the grace turn spend past the
 * ceiling would make `max_run_cost_usd` a suggestion, and it is a control
 * (OWASP LLM10) precisely because a runaway agent is the thing it guards
 * against. Carving the allowance out of the ceiling keeps the operator's number
 * a true maximum: a run can finish at or under it, never over.
 *
 * WHY THIS COSTS ORDINARY RUNS NOTHING. The defaults are runaway guards
 * (10M tokens, $200), orders of magnitude above what a review run spends. The
 * reserve only ever binds a run that was about to be killed anyway — for every
 * other run the working ceiling is still far beyond anything it will reach.
 *
 * WHY IT IS NOT APPLIED TO EVERY RUN. Only a harness that can actually spend
 * the reserve gets one, which today means Claude Code: it resumes by spawning a
 * fresh `--resume` process, while OpenCode's quota stop aborts its run-scoped
 * controller and leaves no session to prompt. Reserving on a harness that could
 * never use it would shrink that run's working budget for nothing, so
 * `runAgentWithWatchdogs` hands those runs the whole ceiling instead.
 *
 * The MODE is not part of that decision, and deliberately: on an unpinned run
 * the mode is chosen by the agent long after the quotas are built, so gating on
 * it would mean either guessing or rebuilding the bounds mid-run. A mode with
 * nothing to rescue simply never triggers the turn ({@link shouldRunGraceTurn}),
 * and its unspent reserve costs it nothing it was going to use.
 */

import { createCostQuota, type RunCostQuota } from "@infraweaver-io/models/costQuota";
import { createTokenQuota, type RunTokenQuota } from "@infraweaver-io/models/tokenQuota";

/**
 * Fraction of the ceiling held back for the grace turn. 5% of the $200 cost
 * default is $10, far more than the one narrowed turn needs, which is the right
 * direction to err: a reserve too small to post the review would be the same
 * outcome as no reserve, having paid for the machinery.
 */
export const GRACE_RESERVE_FRACTION = 0.05;

/**
 * The least token reserve worth carving out: three model calls at the 500k
 * auto-compact window the Claude harness sets.
 *
 * A fraction alone is not enough on the token axis, because the quota counts
 * cache reads: every call of the resumed session is billed roughly its whole
 * context again, and that context can have grown to the compaction window by
 * the time the working ceiling trips. The grace turn needs a call to post the
 * review, and room for one retry after a diff-coverage error plus the closing
 * turn — so the reserve is sized in calls, not as a share of the budget.
 */
export const MIN_GRACE_TOKEN_RESERVE = 1_500_000;

/**
 * A ceiling small enough that reserving from it would leave too little to work
 * with. Below this the reserve is skipped entirely and the run gets its whole
 * ceiling — an operator who set a deliberately tiny budget meant it to be spent
 * on the work, not on insurance. For tokens it is where the reserve floor would
 * pass a quarter of the ceiling.
 */
export const MIN_RESERVABLE_TOKENS = MIN_GRACE_TOKEN_RESERVE * 4;
export const MIN_RESERVABLE_COST_USD = 1;

/** The working ceiling a run is given, and the operator's ceiling it was carved from. */
export type ReservedLimit = {
  /** what the agent's main run is bounded by */
  working: number;
  /** the operator's ceiling — never exceeded, including by the grace turn */
  full: number;
  /** true when a reserve was actually carved out */
  reserved: boolean;
};

function reserve(
  limit: number,
  minimum: number,
  floor: number,
  round: (n: number) => number,
): ReservedLimit {
  // 0 means unlimited: there is no ceiling to reserve from, and a grace turn
  // would never be needed because the quota cannot trip.
  if (limit <= 0 || limit < minimum) return { working: limit, full: limit, reserved: false };
  const working = round(limit - Math.max(limit * GRACE_RESERVE_FRACTION, floor));
  // defensive: rounding must never produce a working ceiling at or above the
  // full one, which would leave the grace turn no headroom at all.
  if (working >= limit || working <= 0) return { working: limit, full: limit, reserved: false };
  return { working, full: limit, reserved: true };
}

export function reserveTokenLimit(limit: number): ReservedLimit {
  return reserve(limit, MIN_RESERVABLE_TOKENS, MIN_GRACE_TOKEN_RESERVE, Math.floor);
}

export function reserveCostLimit(limit: number): ReservedLimit {
  // two decimals: a cost ceiling is dollars, and a working ceiling of
  // $189.99999999 reads as a bug in the log line that announces it.
  return reserve(limit, MIN_RESERVABLE_COST_USD, 0, (n) => Math.floor(n * 100) / 100);
}

/**
 * The quotas a run is bounded by, and the limits they were carved from. The
 * grace turn's quotas are built separately ({@link buildGraceQuotas}) as fresh
 * objects — a quota that has already reported "exceeded" for the working
 * ceiling would refuse the grace turn on its first observation.
 */
export type RunQuotas = {
  token: RunTokenQuota;
  cost: RunCostQuota;
  tokenLimit: ReservedLimit;
  costLimit: ReservedLimit;
};

export function buildRunQuotas(tokenLimit: number, costLimit: number): RunQuotas {
  const tokens = reserveTokenLimit(tokenLimit);
  const cost = reserveCostLimit(costLimit);
  return {
    token: createTokenQuota(tokens.working),
    cost: createCostQuota(cost.working),
    tokenLimit: tokens,
    costLimit: cost,
  };
}

/**
 * Quotas for the grace turn, sized at the RESERVE — not at the full ceiling.
 *
 * This is the line that makes the ceiling a ceiling. A fresh quota counts only
 * its own turn's spend, so one built at the full ceiling would let the grace
 * turn spend the whole budget a second time: $190 for the run plus $200 for the
 * turn, against a `max_run_cost_usd` of $200. Sizing it at `full - working`
 * means the two bounds compose — main ≤ working, grace ≤ reserve, total ≤ the
 * operator's number.
 *
 * An unreserved ceiling (0, or one below the minimum) yields 0 here, which the
 * quota reads as unlimited — correct, because there was no ceiling to exceed.
 */
export function buildGraceQuotas(quotas: RunQuotas): { token: RunTokenQuota; cost: RunCostQuota } {
  const tokenReserve = quotas.tokenLimit.reserved
    ? quotas.tokenLimit.full - quotas.tokenLimit.working
    : 0;
  const costReserve = quotas.costLimit.reserved
    ? // cents, so the subtraction cannot leave a float artefact in a dollar bound
      Math.round((quotas.costLimit.full - quotas.costLimit.working) * 100) / 100
    : 0;
  return {
    token: createTokenQuota(tokenReserve),
    cost: createCostQuota(costReserve),
  };
}

/**
 * True when a grace turn can run without escaping any ceiling the operator set.
 *
 * EVERY set ceiling must be reserved, not just one of them. `createTokenQuota(0)`
 * and `createCostQuota(0)` mean UNLIMITED, so a dimension with a ceiling too
 * small to reserve from would hand the grace turn an unbounded quota on that
 * axis: a `max_run_cost_usd` of $0.50 alongside the 10M-token default would
 * otherwise run the grace turn with no cost bound at all. A ceiling of 0 is
 * genuinely unlimited and constrains nothing, so it does not block the turn.
 */
export function hasGraceReserve(quotas: RunQuotas): boolean {
  const bounded = [quotas.tokenLimit, quotas.costLimit].filter((l) => l.full > 0);
  if (bounded.length === 0) return false;
  return bounded.every((l) => l.reserved);
}

/**
 * The grace turn's prompt.
 *
 * Narrow on purpose. The agent is being resumed with its findings still in
 * context and no budget to look further, so the one thing it must not do is
 * start analysing again — which is what a general "continue" would invite.
 */
export function buildGracePrompt(nudge: string): string {
  return [
    "BUDGET EXHAUSTED — this is your FINAL turn. The run's token/cost ceiling was reached, and a small reserve was held back so that what you have already found is not lost.",
    "",
    "Do NOT read further files, dispatch subagents, or continue analysis: there is no budget for it and the turn will be cut off.",
    "",
    nudge,
    "",
    "Report only what you had already established before this turn. If you had no findings worth posting, say so in the submission rather than staying silent.",
  ].join("\n");
}

/**
 * Whether a finished run has earned its one grace turn.
 *
 * A named predicate rather than an inline condition because the conditions are
 * a policy, not an implementation detail. Only the Claude harness calls it
 * today; a harness that gains a grace path should call this rather than restate
 * it, so the two cannot drift.
 *
 * All four must hold:
 *  - the run stopped because the budget ran out, not because something broke.
 *    Resuming a crashed agent is how one broken run becomes two.
 *  - a reserve exists to pay for the turn.
 *  - there is a session to resume, so the findings are still in context. A
 *    fresh session would re-do the analysis it has no budget for.
 *  - something is actually missing. A run whose review already posted has
 *    nothing to rescue.
 */
export function shouldRunGraceTurn(params: {
  /** why the run stopped, as the harness reported it */
  stopReason: "quota" | undefined;
  /** a reserve was carved out and is available to spend */
  hasReserve: boolean;
  /** the harness can continue the SAME session (Claude: a session id to `--resume`) */
  canResume: boolean;
  /** the review mode that produced nothing, or null when nothing is missing */
  unsubmitted: string | null;
}): boolean {
  return (
    params.stopReason === "quota" &&
    params.hasReserve &&
    params.canResume &&
    params.unsubmitted !== null
  );
}
