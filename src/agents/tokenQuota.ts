/**
 * Per-run token quota (OWASP **LLM10**, unbounded consumption).
 *
 * WHAT WAS ACTUALLY UNBOUNDED. The engine already bounds a run in *time* — an
 * outer process-output timer, an inner event-silence watchdog, one agent per
 * run — and Infraweaver Cloud already bounds *spend* per run and per tenant. What
 * neither bounds is **tokens inside a single, continuously-progressing run**: an
 * agent that keeps emitting tokens never trips an activity watchdog, because it
 * is not idle. A hostile repository can steer a remediation loop into exactly
 * that shape (a fix that re-breaks its own check, a file that always re-scans
 * dirty), and on a **self-hosted** run there is no Cloud meter watching. Time
 * says nothing about consumption; this module is the missing bound.
 *
 * FAIL-CLOSED, NOT TRUNCATED. When the quota is reached the run STOPS and says
 * so. It does not quietly finish with whatever it had — a truncated compliance
 * run that reports as complete is worse than no run, because the output looks
 * like an assessment and is not one. {@link RunTokenQuota.gap} is the sentence
 * that goes to the operator, phrased as a coverage gap rather than a crash.
 *
 * WHY MONOTONIC-BY-SOURCE. The harnesses do not report deltas. Claude Code
 * accumulates per-message usage and then *replaces* the running total with the
 * authoritative figure from the terminal `result` event; opencode sums per-turn
 * and retries produce a fresh accumulator. Feeding either straight into a `+=`
 * would double-count. So callers report a running TOTAL under a stable source
 * key and the quota charges only the increase — correct whether the harness
 * accumulates, replaces, or restarts, and never decreasing.
 *
 * INPUT-ONLY, NEVER `.infraweaver.yml`. This is a safety limit, so it is settable
 * from the workflow input alone. A quota a pull request could raise in the run
 * that reviews it would not be a quota — the A.1 lesson, applied at birth (the
 * same call TC-0.2 made for `tools_network`).
 */

/**
 * Thrown (as an abort reason) when a run reaches its token ceiling.
 *
 * A distinct class because the retry paths must be able to tell this apart
 * from a transient provider failure: retrying a run that was stopped for
 * spending too much is precisely the wrong response, and would double the
 * consumption the quota exists to bound.
 */
export class TokenQuotaExceededError extends Error {
  readonly code = "TOKEN_QUOTA_EXCEEDED";
  constructor(message: string) {
    super(message);
    this.name = "TokenQuotaExceededError";
  }
}

/** True when an unknown error is (or wraps) a token-quota abort. */
export function isTokenQuotaError(err: unknown): boolean {
  return err instanceof TokenQuotaExceededError;
}

/**
 * Default ceiling on billable tokens for one run.
 *
 * Sized to bound a runaway, not to ration real work: a heavy Review over a
 * large repository lands in the low millions once cache reads are counted, so
 * this sits roughly an order of magnitude above the worst legitimate run we
 * expect. A limit tuned close to normal usage would turn a control into an
 * outage, which is how safety limits get switched off for good.
 */
export const DEFAULT_RUN_TOKEN_QUOTA = 10_000_000;

/** The workflow input that overrides {@link DEFAULT_RUN_TOKEN_QUOTA}. */
export const RUN_TOKEN_QUOTA_INPUT = "max_run_tokens";

/** The four token components a run is charged for. Cache reads are cheap per
 *  token but they are still work performed on the model's behalf, and a
 *  runaway loop is visible mostly in cache reads — excluding them would leave
 *  the loudest signal of the very failure this bounds outside the count. */
export interface TokenComponents {
  input?: number | undefined;
  output?: number | undefined;
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
}

/** Sum the components that count against the quota. Negative and non-finite
 *  values are dropped rather than trusted — the numbers come from a provider
 *  response, which is not ours. */
export function billableTokens(t: TokenComponents): number {
  let total = 0;
  for (const v of [t.input, t.output, t.cacheRead, t.cacheWrite]) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) total += v;
  }
  return Math.floor(total);
}

export interface RunTokenQuota {
  /** The ceiling, in billable tokens. */
  readonly limit: number;
  /** Billable tokens charged so far across every source. */
  used(): number;
  /**
   * Report a source's running TOTAL (not a delta) and return whether the quota
   * is exhausted as of this observation. `source` must be stable for the life
   * of one accumulator — an attempt id, not a message id.
   */
  observe(source: string, total: TokenComponents | number): boolean;
  /** True once {@link used} has reached the limit. Latches: a quota cannot
   *  un-exhaust, so a late-arriving smaller figure can't reopen a stopped run. */
  exhausted(): boolean;
  /** The operator-facing sentence. Stable text — the error renderer and the
   *  tests both key on it. */
  gap(): string;
}

/**
 * A quota that never trips. Returned when the operator sets the input to `0`,
 * and used by call sites that have no quota to enforce (subagent harnesses,
 * tests) so they need no null checks.
 */
export function unlimitedTokenQuota(): RunTokenQuota {
  let used = 0;
  const seen = new Map<string, number>();
  return {
    limit: 0,
    used: () => used,
    observe(source, total) {
      const t =
        typeof total === "number"
          ? Math.max(0, Math.floor(total))
          : billableTokens(total);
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
 * Create a per-run token quota.
 *
 * `limit <= 0` yields {@link unlimitedTokenQuota} — the explicit opt-out, which
 * an operator has to ask for. There is no accidental path to unlimited.
 */
export function createTokenQuota(limit: number): RunTokenQuota {
  if (!Number.isFinite(limit) || limit <= 0) return unlimitedTokenQuota();
  const ceiling = Math.floor(limit);
  let used = 0;
  let latched = false;
  const seen = new Map<string, number>();
  return {
    limit: ceiling,
    used: () => used,
    observe(source, total) {
      const t =
        typeof total === "number"
          ? Math.max(0, Math.floor(total))
          : billableTokens(total);
      const prev = seen.get(source) ?? 0;
      if (t > prev) {
        used += t - prev;
        seen.set(source, t);
      }
      if (used >= ceiling) latched = true;
      return latched;
    },
    exhausted: () => latched,
    gap: () =>
      `run token quota exhausted: ${used.toLocaleString("en-GB")} of ${ceiling.toLocaleString("en-GB")} ` +
      "billable tokens consumed, so the run was stopped before it finished. Its results are INCOMPLETE " +
      "and must not be read as a clean assessment — a finding that would have been raised after this " +
      `point was never looked for. Raise \`${RUN_TOKEN_QUOTA_INPUT}\` if the run legitimately needs more ` +
      `budget, or set \`${RUN_TOKEN_QUOTA_INPUT}: 0\` to remove the bound entirely. A run that reaches ` +
      "this limit without finishing is more often a remediation loop that cannot converge (a fix that " +
      "re-breaks its own check) than a genuinely large repository.",
  };
}

/**
 * Parse the `max_run_tokens` input. A non-negative integer; `0` means unlimited.
 * Anything unparseable returns undefined so the caller applies the default —
 * a typo'd limit must not silently become "no limit".
 *
 * Deliberately stricter than the other numeric input parsers, which use a bare
 * `parseInt`. `parseInt("1e6")` is `1` and `parseInt("5.5")` is `5`: for
 * `max_prs` a prefix-parse is merely surprising, but here it would turn a
 * plausible-looking limit into a one-token quota that aborts every run at the
 * first message. Underscore separators are accepted because a limit of
 * `10_000_000` is far easier to read — and to get right — than `10000000`.
 */
export function parseRunTokenQuota(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/_/g, "");
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Resolve the effective limit from the parsed input, applying the default. */
export function resolveRunTokenQuota(parsed: number | undefined): number {
  return parsed === undefined ? DEFAULT_RUN_TOKEN_QUOTA : parsed;
}
