/**
 * What one run's token usage is charged to its token quota as.
 *
 * The quota (`@infraweaver-io/models/tokenQuota`) owns the weighting: a cache
 * read counts as a tenth, its price, so a long-context run that re-reads its
 * prompt every turn is not stopped for it while a runaway loop still is. This
 * module only maps a harness's usage onto the components the quota weighs, so
 * the weighting lives in one place.
 */

export interface TokenUsage {
  input: number;
  output: number;
  /**
   * Reasoning tokens a harness reports apart from `output`. opencode does (its
   * `output` excludes them, its cost prices them as output); Anthropic's
   * `output_tokens` already include thinking, so the Claude harness has none.
   */
  reasoning?: number;
  cacheRead: number;
  cacheWrite: number;
}

/** The components the run's token quota observes; reasoning counts as output. */
export function quotaComponents(t: TokenUsage): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
} {
  return {
    input: t.input,
    output: t.output + (t.reasoning ?? 0),
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
  };
}
