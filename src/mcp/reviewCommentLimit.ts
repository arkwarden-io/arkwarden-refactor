/**
 * How many inline comments one review posts.
 *
 * A review of forty inline comments is read by no one, and every one of them is
 * a thread the author must resolve. Past the limit the most important comments
 * still post inline — 🚨 before ⚠️ before the rest, a proven (one-click
 * committable) fix ahead of an equal one without, otherwise in the order the
 * reviewer wrote them — and the rest are listed in the review body, so nothing
 * the review found is lost, only folded. The gate is not involved: it judges the
 * scan delta, never the comments.
 *
 * The limit is a repo setting (`review_comment_limit`), read from the base
 * branch on a pull request: lowering it moves findings out of the diff view,
 * which is a way to make them easier to miss, so a PR does not get to set it for
 * itself.
 */
import { leadingMarker } from "#app/mcp/findingAudit";
import { gistOf } from "#app/mcp/reviewDedup";

/** Lines the overflow note lists before counting the rest; keeps the body
 *  clear of GitHub's ~65 KB limit, as the other review notes do. */
const MAX_OVERFLOW_LINES = 50;

/** what `renderSuggestion` writes under a suggestion a re-scan proved. */
const PROVEN_MARK = "✅ **Proven by re-scan**";

interface LimitableComment {
  path: string;
  line?: number | undefined;
  body?: string | undefined;
}

function rank(c: LimitableComment): number {
  const body = c.body ?? "";
  const marker = leadingMarker(body);
  const severity = marker === "🚨" ? 0 : marker === "⚠️" || marker === "⚠" ? 2 : 4;
  return severity + (body.includes(PROVEN_MARK) ? 0 : 1);
}

/**
 * Split `comments` into those posted inline and those folded into the body.
 * `limit` 0 or undefined means no limit. Both halves keep the input order, so
 * the posted review reads in the order the reviewer wrote it.
 */
export function limitInlineComments<T extends LimitableComment>(
  comments: readonly T[],
  limit: number | undefined,
): { kept: T[]; overflow: T[] } {
  if (!limit || comments.length <= limit) return { kept: [...comments], overflow: [] };
  const keep = new Set(
    comments
      .map((c, i) => ({ i, r: rank(c) }))
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .slice(0, limit)
      .map(({ i }) => i),
  );
  return {
    kept: comments.filter((_, i) => keep.has(i)),
    overflow: comments.filter((_, i) => !keep.has(i)),
  };
}

/** The review-body note listing the comments the limit folded, or "" for none. */
export function formatOverflowNote(overflow: readonly LimitableComment[], limit: number): string {
  if (overflow.length === 0) return "";
  const shown = overflow.slice(0, MAX_OVERFLOW_LINES).map((c) => {
    const where = c.line ? `${c.path}:${c.line}` : c.path;
    const gist = gistOf(c.body);
    return `- \`${where.replace(/`/g, "'")}\`${gist ? ` — ${gist}` : ""}`;
  });
  const rest = overflow.length - shown.length;
  if (rest > 0) shown.push(`- …and ${rest} more not shown`);
  return (
    "\n\n---\n\n" +
    `**Note:** this review posts at most ${limit} inline comments (\`review_comment_limit\`), ` +
    `so ${overflow.length} more ${overflow.length === 1 ? "is" : "are"} listed here instead:\n` +
    shown.join("\n")
  );
}
