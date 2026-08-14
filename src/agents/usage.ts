/**
 * The per-agent token/cost usage record. Extracted into this leaf module (no
 * imports of its own) so `#app/toolState` can reference it without importing
 * `#app/agents/shared` — that edge formed a `shared.ts ⇄ toolState.ts` import
 * cycle. `shared.ts` re-exports the type, so its existing importers are
 * unaffected; the `buildAgentUsage`/`mergeAgentUsage` helpers stay in `shared.ts`.
 */
export interface AgentUsage {
  agent: string;
  /** full billable input: non-cached + cache read + cache write */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  costUsd?: number | undefined;
}

/** format a USD cost to 4 decimal places, always showing the leading zero.
 *  Lives here (not `shared.ts`) so `utils/log.ts` — which formats usage tables —
 *  can import it without pulling in `shared.ts`, which closed a
 *  `shared → cli → log → shared` import cycle. */
export function formatCostUsd(costUsd: number): string {
  return costUsd.toFixed(4);
}
