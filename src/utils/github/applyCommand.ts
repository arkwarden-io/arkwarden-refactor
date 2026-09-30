import { PRODUCT_SLUG } from "#app/brand";

/** The PR comment that commits a review's proven suggestions to the branch. */
export const APPLY_COMMAND = `@${PRODUCT_SLUG} apply`;

const PATTERN = new RegExp(`^\\s*@${PRODUCT_SLUG}\\s+apply\\s*$`, "im");

/**
 * Whether a comment asks for the apply. The command must stand on a line of
 * its own, outside a quote or a code block, so mentioning it ("don't run
 * @infraweaver apply yet", a quoted reply, the docs pasted in a fence) never
 * triggers a commit.
 */
export function isApplyCommand(body: string | null | undefined): boolean {
  if (!body) return false;
  const spoken = body.replace(/```[\s\S]*?```/g, "").replace(/^\s*>.*$/gm, "");
  return PATTERN.test(spoken);
}
