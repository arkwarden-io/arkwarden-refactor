import { PRODUCT_SLUG } from "#app/brand";

/** The PR comment that commits a review's proven suggestions to the branch. */
export const APPLY_COMMAND = `@${PRODUCT_SLUG} apply`;

// four spaces or a tab before it make the line a code block, so at most three are allowed
const PATTERN = new RegExp(`^ {0,3}@${PRODUCT_SLUG}\\s+apply\\s*$`, "im");

/** a ``` or ~~~ block, up to its closing fence or, left open, the end of the comment */
const FENCED = /^ {0,3}(`{3,}(?=[^`\n]*$)|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*\r?$|(?![\s\S]))/gm;
/** a quote, with the lines that continue its paragraph without a `>` of their own */
const QUOTED = /^ {0,3}>.*(?:\n(?![ \t]*\r?$).*)*/gm;

/**
 * Whether a comment asks for the apply. The command must stand on a line of
 * its own, outside a quote or a code block, so mentioning it ("don't run
 * @arkwarden apply yet", a quoted reply, the docs pasted in a fence) never
 * triggers a commit.
 */
export function isApplyCommand(body: string | null | undefined): boolean {
  if (!body) return false;
  const spoken = body
    .replace(FENCED, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(QUOTED, "");
  return PATTERN.test(spoken);
}
