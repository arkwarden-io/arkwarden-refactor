/**
 * Per-run cost ceiling (OWASP **LLM10**, unbounded consumption — the money half).
 *
 * WHY A SECOND QUOTA. `max_run_tokens` bounds volume, but tokens are a poor
 * proxy for money: ten million cache-read tokens and ten million Opus output
 * tokens differ by roughly an order of magnitude in cost, so a token limit
 * generous enough for cache-heavy runs is loose enough to let an output-heavy
 * runaway spend hundreds of dollars first. The harnesses already collect the
 * authoritative per-run cost figure (`total_cost_usd` from Claude Code, summed
 * per-message `cost` from opencode) — this module is the missing comparison
 * against a ceiling. On a **self-hosted** run there is no Cloud meter watching,
 * so this and the token quota are the only bounds there are.
 *
 * FAIL-CLOSED, NOT TRUNCATED. Same contract as the token quota: on exhaustion
 * the run STOPS and reports itself INCOMPLETE via {@link RunCostQuota.gap} —
 * never a quietly-finished result that reads as a clean assessment.
 *
 * WHY MONOTONIC-BY-SOURCE. Identical reasoning to tokenQuota.ts: harnesses
 * report running TOTALS, not deltas — Claude Code replaces its accumulation
 * with the terminal `result` figure, opencode restarts an accumulator on retry
 * — so the quota charges only the increase per stable source key.
 *
 * WHERE IT CAN TRIP. Claude Code reports cost only on the terminal `result`
 * event, so within one spawn the ceiling is checked when that figure lands;
 * what the quota bounds tightly is the RUN — the next spawn (retry, subagent,
 * follow-on turn) observes the accumulated total on its first event and stops
 * before spending anything. opencode reports cost per turn, so it trips
 * mid-run too.
 *
 * INPUT-ONLY, NEVER `.infraweaver.yml`. A spend limit a pull request could
 * raise in the run that reviews it would not be a limit.
 */

/**
 * Thrown (as an abort reason) when a run reaches its cost ceiling.
 *
 * A distinct class for the same reason as `TokenQuotaExceededError`: retry
 * paths must never retry a run stopped for spending too much — that would
 * double the spend the quota exists to bound.
 */
export class CostQuotaExceededError extends Error {
  readonly code = "COST_QUOTA_EXCEEDED";
  constructor(message: string) {
    super(message);
    this.name = "CostQuotaExceededError";
  }
}

/** True when an unknown error is (or wraps) a cost-quota abort. */
export function isCostQuotaError(err: unknown): boolean {
  return err instanceof CostQuotaExceededError;
}

/**
 * Default ceiling on model spend for one run, in USD.
 *
 * Sized like the token default: to bound a runaway, not to ration real work.
 * The heaviest legitimate run we expect (a large Review on a premium model)
 * lands in the low tens of dollars; this sits roughly an order of magnitude
 * above that. The token quota alone would let the same runaway reach several
 * hundred dollars on an output-heavy premium model before tripping.
 */
export const DEFAULT_RUN_COST_QUOTA_USD = 200;

/** The workflow input that overrides {@link DEFAULT_RUN_COST_QUOTA_USD}. */
export const RUN_COST_QUOTA_INPUT = "max_run_cost_usd";

export interface RunCostQuota {
  /** The ceiling, in USD. */
  readonly limit: number;
  /** USD charged so far across every source. */
  used(): number;
  /**
   * Report a source's running TOTAL cost in USD (not a delta) and return
   * whether the quota is exhausted as of this observation. `source` must be
   * stable for the life of one accumulator — an attempt id, not a message id.
   */
  observe(source: string, totalUsd: number): boolean;
  /** True once {@link used} has reached the limit. Latches: a quota cannot
   *  un-exhaust, so a late-arriving smaller figure can't reopen a stopped run. */
  exhausted(): boolean;
  /** The operator-facing sentence. Stable text — the error renderer and the
   *  tests both key on it. */
  gap(): string;
}

/** Clamp a provider-reported cost figure. Negative and non-finite values are
 *  dropped rather than trusted — the number comes from a provider response,
 *  which is not ours. */
function sanitizeUsd(totalUsd: number): number {
  return typeof totalUsd === "number" && Number.isFinite(totalUsd) && totalUsd > 0
    ? totalUsd
    : 0;
}

/**
 * A quota that never trips. Returned when the operator sets the input to `0`,
 * and used by call sites that have no quota to enforce (subagent harnesses,
 * tests) so they need no null checks.
 */
export function unlimitedCostQuota(): RunCostQuota {
  let used = 0;
  const seen = new Map<string, number>();
  return {
    limit: 0,
    used: () => used,
    observe(source, totalUsd) {
      const t = sanitizeUsd(totalUsd);
      const prev = seen.get(source) ?? 0;
      if (t > prev) {
        used += t - prev;
        seen.set(source, t);
      }
      return false;
    },
    exhausted: () => false,
    gap: () => "",
  };
}

/**
 * Create a per-run cost quota.
 *
 * `limit <= 0` yields {@link unlimitedCostQuota} — the explicit opt-out, which
 * an operator has to ask for. There is no accidental path to unlimited.
 */
export function createCostQuota(limit: number): RunCostQuota {
  if (!Number.isFinite(limit) || limit <= 0) return unlimitedCostQuota();
  let used = 0;
  let latched = false;
  const seen = new Map<string, number>();
  return {
    limit,
    used: () => used,
    observe(source, totalUsd) {
      const t = sanitizeUsd(totalUsd);
      const prev = seen.get(source) ?? 0;
      if (t > prev) {
        used += t - prev;
        seen.set(source, t);
      }
      if (used >= limit) latched = true;
      return latched;
    },
    exhausted: () => latched,
    gap: () =>
      `run cost quota exhausted: $${used.toFixed(2)} of $${limit.toFixed(2)} consumed, so the run was ` +
      "stopped before it finished. Its results are INCOMPLETE and must not be read as a clean " +
      "assessment — a finding that would have been raised after this point was never looked for. " +
      `Raise \`${RUN_COST_QUOTA_INPUT}\` if the run legitimately needs more budget, or set ` +
      `\`${RUN_COST_QUOTA_INPUT}: 0\` to remove the bound entirely. A run that reaches this limit ` +
      "without finishing is more often a remediation loop that cannot converge than a genuinely " +
      "large repository.",
  };
}

/**
 * Parse the `max_run_cost_usd` input. A non-negative decimal; `0` means
 * unlimited. Anything unparseable returns undefined so the caller applies the
 * default — a typo'd limit must not silently become "no limit".
 *
 * Decimal (unlike `max_run_tokens`, which is integer-only) because dollar
 * limits are naturally fractional (`12.50`). Still strict: `1e2`, `.5`, `5.`,
 * `$5` and `-1` all fail to parse rather than prefix-parsing to something the
 * operator did not write. Underscore separators are accepted for the same
 * readability reason as the token parser.
 */
export function parseRunCostQuota(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/_/g, "");
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

/** Resolve the effective limit from the parsed input, applying the default. */
export function resolveRunCostQuota(parsed: number | undefined): number {
  return parsed === undefined ? DEFAULT_RUN_COST_QUOTA_USD : parsed;
}
