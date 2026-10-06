/**
 * What one run's token usage counts against its token quota.
 *
 * Every turn re-reads the whole conversation from the prompt cache, so on a
 * long-context run cache reads are almost all of the volume: a Remediate run on
 * a 68 KB `main.tf` reached 8.5M tokens in four minutes of ordinary progress,
 * ~95% of it cache reads. Counted 1:1, the quota stopped legitimate work long
 * before it could stop a runaway. A cache read is billed at a tenth of an input
 * token, so it is weighted the same here: a loop that keeps re-reading a large
 * context still reaches the ceiling, and its cost — what the quota exists to
 * bound — is measured as it is billed.
 */
const CACHE_READ_WEIGHT = 0.1;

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

/** The pre-summed total the run's token quota observes. */
export function quotaTokens(t: TokenUsage): number {
  return t.input + t.output + (t.reasoning ?? 0) + t.cacheWrite + t.cacheRead * CACHE_READ_WEIGHT;
}
