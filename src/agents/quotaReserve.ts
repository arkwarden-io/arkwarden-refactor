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

import {
  createCostQuota,
  RUN_COST_QUOTA_INPUT,
  type RunCostQuota,
} from "@infraweaver-io/models/costQuota";
import {
  createTokenQuota,
  RUN_TOKEN_QUOTA_INPUT,
  type RunTokenQuota,
} from "@infraweaver-io/models/tokenQuota";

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

/**
 * A working quota whose exhaustion sentence also names the operator's number.
 * The package's sentence reports the ceiling the quota was built with — here
 * the WORKING one — and tells the operator to raise the input, which would
 * otherwise read as "$190 of $190" against a `max_run_cost_usd` they set to 200.
 */
function withOperatorCeiling<Q extends { gap(): string }>(quota: Q, note: string): Q {
  return { ...quota, gap: () => `${quota.gap()} ${note}` };
}

export function buildRunQuotas(tokenLimit: number, costLimit: number): RunQuotas {
  const tokens = reserveTokenLimit(tokenLimit);
  const cost = reserveCostLimit(costLimit);
  const token = createTokenQuota(tokens.working);
  const costQuota = createCostQuota(cost.working);
  return {
    token: tokens.reserved
      ? withOperatorCeiling(
          token,
          `That is the run's working ceiling: \`${RUN_TOKEN_QUOTA_INPUT}\` is ${tokens.full.toLocaleString("en-GB")}, and the rest is held back so the run can still deliver its findings.`,
        )
      : token,
    cost: cost.reserved
      ? withOperatorCeiling(
          costQuota,
          `That is the run's working ceiling: \`${RUN_COST_QUOTA_INPUT}\` is $${cost.full.toFixed(2)}, and the rest is held back so the run can still deliver its findings.`,
        )
      : costQuota,
    tokenLimit: tokens,
    costLimit: cost,
  };
}

/**
 * Quotas for the grace turn, sized at what is LEFT of the operator's ceiling —
 * never at the full ceiling, and never past the reserve.
 *
 * This is the line that makes the ceiling a ceiling. A fresh quota counts only
 * its own turn's spend, so one built at the full ceiling would let the grace
 * turn spend the whole budget a second time: $190 for the run plus $200 for the
 * turn, against a `max_run_cost_usd` of $200.
 *
 * Sizing at the reserve alone is not enough either, because the working quota
 * can OVERSHOOT its ceiling: Claude Code reports cost only on a spawn's
 * terminal `result` event, so a run bounded at $190 can land at $240. The grace
 * turn is therefore bounded by `full - used` as well, read from the run's own
 * quotas when the turn is about to start — main ≤ used, grace ≤ full - used,
 * total ≤ the operator's number. Returns null when a reserved ceiling has no
 * headroom left: the run has already spent the operator's whole budget, and a
 * quota of 0 would read as UNLIMITED.
 *
 * An unreserved ceiling (0, or one below the minimum) yields 0 here, which the
 * quota reads as unlimited — correct, because there was no ceiling to exceed.
 */
export function buildGraceQuotas(
  quotas: RunQuotas,
): { token: RunTokenQuota; cost: RunCostQuota } | null {
  const headroom = (limit: ReservedLimit, used: number) =>
    Math.min(limit.full - limit.working, limit.full - used);
  const tokenReserve = quotas.tokenLimit.reserved
    ? Math.floor(headroom(quotas.tokenLimit, quotas.token.used()))
    : 0;
  const costReserve = quotas.costLimit.reserved
    ? // whole cents, rounded DOWN, so neither a float artefact nor rounding can
      // carry the grace bound past the operator's number
      Math.floor(headroom(quotas.costLimit, quotas.cost.used()) * 100) / 100
    : 0;
  if (quotas.tokenLimit.reserved && tokenReserve <= 0) return null;
  if (quotas.costLimit.reserved && costReserve <= 0) return null;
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
  stopReason: "quota" | "call_cap" | undefined;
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
