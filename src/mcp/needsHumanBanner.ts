import { PRODUCT_NAME } from "#app/brand";
import { NEEDS_HUMAN_LABEL } from "#app/mcp/guardrails/requiredLabels";

/**
 * The caution banner of a pull request whose evidence requires the `needs-human` label. The modes'
 * prompts ask the model for a caution banner that names the reason; this one is added by the engine
 * when the body has none, so that the body never reads as an ordinary change under that label.
 */
export const NEEDS_HUMAN_BANNER =
  "> [!CAUTION]\n" +
  `> **A person must review this change before it is merged.** ${PRODUCT_NAME} recorded a signal that ` +
  `requires the \`${NEEDS_HUMAN_LABEL}\` label: a destroy or replace, a high blast radius, a regression, ` +
  "a plan that could not be fully judged, or a cost increase.";

/** `body` with the caution banner on top when `labels` require a person and it has no caution banner */
export function withNeedsHumanBanner(body: string, labels: readonly string[]): string {
  if (!labels.includes(NEEDS_HUMAN_LABEL) || /^> \[!CAUTION\]/im.test(body)) return body;
  return `${NEEDS_HUMAN_BANNER}\n\n${body}`;
}
