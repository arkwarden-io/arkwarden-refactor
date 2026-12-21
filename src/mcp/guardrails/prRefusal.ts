import { PRODUCT_NAME } from "#app/brand";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";

/**
 * What a run says when a guardrail stops it from opening a pull request.
 *
 * The caps and the open-PR overlap check throw an error the AGENT reads. A scheduled run that is
 * refused for being over a cap (31 open PRs, say) used to end green with nothing but the agent's
 * own report to say why no PR appeared. The refusal is now also a warning annotation and a section
 * of the job summary, with the count and what the owner does about it.
 */
export interface PrRefusal {
  /** the guardrail, in a few words */
  what: string;
  /** the count or fact that tripped it */
  detail: string;
  /** what the repository owner does to unblock the next run */
  fix: string;
}

export function recordPrRefusal(ctx: { toolState: ToolState }, refusal: PrRefusal): void {
  ctx.toolState.prRefusals = [...(ctx.toolState.prRefusals ?? []), refusal];
  log.warning(
    `${PRODUCT_NAME} opened no pull request: ${refusal.what} — ${refusal.detail} ${refusal.fix}`,
  );
}

/** the job-summary section for the refusals of a run, or undefined when there were none */
export function prRefusalSummary(toolState: ToolState): string | undefined {
  const refusals = toolState.prRefusals;
  if (!refusals || refusals.length === 0) return undefined;
  const lines = refusals.map((r) => `- **${r.what}.** ${r.detail}\n  - **To unblock:** ${r.fix}`);
  return [`### No pull request was opened`, "", ...lines].join("\n");
}
