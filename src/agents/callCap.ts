/**
 * Per-run cap on model calls (`max_llm_calls`).
 *
 * The token and cost quotas bound what a run SPENDS; this bounds how many times
 * it asks. A run that cannot converge (a fix that re-breaks its own check, a
 * tool that keeps failing) makes many small calls, each cheap enough that the
 * ceilings in tokens and dollars are far away, and a prompt-cached loop is the
 * cheapest of all. A count says "this run has asked the model N times" in the
 * one unit the operator can reason about without a price list.
 *
 * Opt-in. Unset, or `0`, means no cap: a run that did not ask for a bound is
 * not changed by this module existing.
 *
 * What counts as a call is the harness's to say, through the `afterModel` hook
 * (see runHooks.ts): an assistant message that carries usage on the Claude
 * stream, a `step-finish` part on opencode. Subagent calls count too, since the
 * run pays for them. The counter is run-scoped, so a resumed or retried spawn
 * continues the count instead of starting again.
 *
 * Like the quotas it is input-only and never read from `.infraweaver.yml`: a
 * limit a pull request could raise in the run that reviews it is not a limit.
 */

/** The workflow input that sets the cap. */
export const RUN_CALL_CAP_INPUT = "max_llm_calls";

/**
 * Thrown (as an abort reason) when a run reaches its call cap. A distinct class
 * for the reason the quota errors are: a run stopped on purpose must never be
 * retried as if it had failed.
 */
export class CallCapExceededError extends Error {
  readonly code = "CALL_CAP_EXCEEDED";
  constructor(message: string) {
    super(message);
    this.name = "CallCapExceededError";
  }
}

export interface RunCallCap {
  /** The cap: the number of model calls the run may make. */
  readonly limit: number;
  /** Calls counted so far. */
  used(): number;
  /**
   * Count one model call and return whether the cap is now reached. A call
   * with an id is counted once however many events repeat it, because a
   * runtime may report the same message more than once.
   */
  observe(callId?: string): boolean;
  /** True once {@link used} has reached the limit. Latches. */
  exhausted(): boolean;
  /** The operator-facing sentence for the log and the run's error. */
  gap(): string;
}

function callCapGap(used: number, limit: number): string {
  return (
    `run model-call cap reached: ${used.toLocaleString("en-GB")} of ${limit.toLocaleString("en-GB")} ` +
    "model calls were made, so the run was stopped before it finished. Its results are INCOMPLETE " +
    "and must not be read as a clean assessment — anything the model would have looked at after this " +
    `point was never looked at. Raise \`${RUN_CALL_CAP_INPUT}\` if the run legitimately needs more calls, ` +
    `or leave it unset (or \`0\`) to remove the bound. A run that reaches this cap is more often a loop ` +
    "that cannot converge than a genuinely large repository."
  );
}

/** Create the run's call cap. `limit` must be a positive whole number. */
export function createCallCap(limit: number): RunCallCap {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(
      `createCallCap: the limit must be a whole number of at least 1; got ${String(limit)}`,
    );
  }
  const seen = new Set<string>();
  let used = 0;
  return {
    limit,
    used: () => used,
    observe(callId) {
      if (callId !== undefined) {
        if (seen.has(callId)) return used >= limit;
        seen.add(callId);
      }
      used += 1;
      return used >= limit;
    },
    exhausted: () => used >= limit,
    gap: () => callCapGap(used, limit),
  };
}

/**
 * Resolve the parsed `max_llm_calls` input to a cap. `undefined` and `0` both
 * mean no cap, so the default changes nothing for a run that did not set it.
 */
export function resolveRunCallCap(limit: number | undefined): RunCallCap | undefined {
  return limit === undefined || limit === 0 ? undefined : createCallCap(limit);
}
