/**
 * How many inline comments one review posts.
 *
 * A review of forty inline comments is read by no one, and every one of them is
 * a thread the author must resolve. Past the limit the most important comments
 * still post inline — ranked by the scanner severity of the finding a comment
 * answers, or else by its own 🚨/⚠️/ℹ️ marker (the marker is optional, so an
 * unmarked comment ranks level with ⚠️, not last), a proven (one-click
 * committable) fix ahead of an equal one without, otherwise in the order the
 * reviewer wrote them — and the rest are listed in the review body in full, so
 * nothing the review found is lost, only folded. The gate is not involved: it
 * judges the scan delta, never the comments.
 *
 * A folded comment opens no thread, so the approval check that counts open
 * threads cannot see it. A folded scanner finding keeps its hidden marker in
 * the review body instead, and a later approval is refused while the head
 * still introduces it (`foldedFindingsStillIntroduced`).
 *
 * The limit is a repo setting (`review_comment_limit`), read from the base
 * branch on a pull request: lowering it moves findings out of the diff view,
 * which is a way to make them easier to miss, so a PR does not get to set it for
 * itself.
 */

import { leadingMarker } from "#app/mcp/findingAudit";
import { gistOf } from "#app/mcp/reviewDedup";
import {
  findingKeysIn,
  isOwnReviewComment,
  renderCommentMarker,
  splitMarkers,
} from "#app/mcp/reviewMarkers";
import type { Dismissal } from "#app/mcp/reviewProvenance";
import { type DeltaFinding, findingKey, type GateDelta } from "#app/mcp/terraform/scanDelta";
import type { Severity } from "#app/mcp/terraform/types";

/** The note's share of GitHub's 65,536-character review body; the verdict, the
 *  reviewer's own text, the other notes, the delta summary and the footer
 *  share the rest. */
const MAX_NOTE_CHARS = 30_000;

/** Room kept for the closing count and size note. */
const TRAILER_RESERVE = 400;

/** what `renderSuggestion` writes under a suggestion a re-scan proved. */
const PROVEN_MARK = "✅ **Proven by re-scan**";

interface LimitableComment {
  path: string;
  line?: number | undefined;
  body?: string | undefined;
}

/** Importance by level, most important first. */
const SEVERITY_LEVEL: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};
const MARKER_LEVEL: Record<string, number> = { "🚨": 1, "⚠️": 2, "⚠": 2, ℹ️: 3, ℹ: 3 };
/** no marker, or one not on the ladder: the marker is optional, so mid-rank */
const UNMARKED_LEVEL = 2;

function rank(c: LimitableComment, severity: Severity | undefined): number {
  const body = c.body ?? "";
  const level = severity
    ? SEVERITY_LEVEL[severity]
    : (MARKER_LEVEL[leadingMarker(body) ?? ""] ?? UNMARKED_LEVEL);
  return level * 2 + (body.includes(PROVEN_MARK) ? 0 : 1);
}

/**
 * Split `comments` into those posted inline and those folded into the body.
 * `limit` undefined, 0 or below means no limit. `severityOf` names the severity of the
 * finding a comment answers, when it answers one. Both halves keep the input
 * order, so the posted review reads in the order the reviewer wrote it.
 */
export function limitInlineComments<T extends LimitableComment>(
  comments: readonly T[],
  limit: number | undefined,
  severityOf?: (c: T) => Severity | undefined,
): { kept: T[]; overflow: T[] } {
  if (limit === undefined || limit <= 0 || comments.length <= limit) {
    return { kept: [...comments], overflow: [] };
  }
  const keep = new Set(
    comments
      .map((c, i) => ({ i, r: rank(c, severityOf?.(c)) }))
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .slice(0, limit)
      .map(({ i }) => i),
  );
  return {
    kept: comments.filter((_, i) => keep.has(i)),
    overflow: comments.filter((_, i) => !keep.has(i)),
  };
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const whereOf = (c: LimitableComment): string => (c.line ? `${c.path}:${c.line}` : c.path);

/**
 * Whether a comment's markup closes inside it. An inline comment is its own
 * document; lifted into the shared review body, an unclosed fence, `<details>`,
 * `<pre>` or `<!--` would swallow everything after it — the other folded
 * comments and the footer.
 */
function closesItself(body: string): boolean {
  const occurrences = (re: RegExp) => body.match(re)?.length ?? 0;
  return (
    !leavesFenceOpen(body) &&
    occurrences(/<details\b/gi) === occurrences(/<\/details\s*>/gi) &&
    // an HTML block opened by one of these runs to its own closing tag
    ["pre", "script", "style", "textarea"].every(
      (tag) =>
        occurrences(new RegExp(`<${tag}\\b`, "gi")) ===
        occurrences(new RegExp(`</${tag}\\s*>`, "gi")),
    ) &&
    occurrences(/<!--/g) === occurrences(/-->/g)
  );
}

/**
 * Whether a code fence is still open at the end of `body`. A fence closes only
 * on a bare run of its own character at least as long as the one that opened
 * it, so ``` is not closed by ~~~, nor ```` by ```.
 */
function leavesFenceOpen(body: string): boolean {
  let open: { char: string; length: number } | null = null;
  for (const line of body.split("\n")) {
    const run = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!run) continue;
    const fence = run[1] as string;
    if (open === null) open = { char: fence[0] as string, length: fence.length };
    else if (fence[0] === open.char && fence.length >= open.length && !(run[2] ?? "").trim()) {
      open = null;
    }
  }
  return open !== null;
}

/** `body` as a fenced text block no run of backticks inside it can close. */
function asText(body: string): string {
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body}\n${fence}`;
}

/** One folded comment in full: collapsed under its place and first line. */
function renderWhole<T extends LimitableComment>(
  c: T,
  linkOf: ((c: T) => string | undefined) | undefined,
): string {
  const where = escapeHtml(whereOf(c));
  const gist = gistOf(c.body);
  const href = linkOf?.(c);
  const body = c.body ?? "";
  return [
    `<details><summary><code>${where}</code>${gist ? ` — ${gist}` : ""}</summary>`,
    ...(href ? [`<a href="${escapeHtml(href)}">${where}</a>`] : []),
    ...(body ? [closesItself(body) ? body : asTextKeepingMarkers(body)] : []),
    "</details>",
  ].join("\n\n");
}

/** `body` as text, its hidden markers after the fence so they stay hidden. */
function asTextKeepingMarkers(body: string): string {
  const { text, markers } = splitMarkers(body);
  return [asText(text), ...markers].join("\n");
}

/** A comment's finding markers, each preceded by a space, or "" for none. */
function markersOf(c: LimitableComment): string {
  return findingKeysIn(c.body ?? "")
    .map((key) => ` ${renderCommentMarker({ kind: "finding", key, proven: false })}`)
    .join("");
}

/** One folded comment by place and first line, keeping its finding marker. */
function renderBrief(c: LimitableComment): string {
  const gist = gistOf(c.body);
  return `- \`${whereOf(c).replace(/`/g, "'")}\`${gist ? ` — ${gist}` : ""}${markersOf(c)}`;
}

/**
 * The review-body note carrying the comments the limit folded, or "" for none.
 * Each is kept whole while the note stays within its share of GitHub's body
 * limit; past that, by place and first line (and its finding marker); past
 * that, not shown, though its finding marker still is, since a later approval
 * reads it. Room for every marker is set aside first: they ride only on scanner
 * findings, which a review caps, so they always fit. The note says what it cut.
 */
export function formatOverflowNote<T extends LimitableComment>(
  overflow: readonly T[],
  limit: number,
  linkOf?: (c: T) => string | undefined,
  severityOf?: (c: T) => Severity | undefined,
): string {
  if (overflow.length === 0) return "";
  const header =
    "\n\n---\n\n" +
    `**Note:** this review posts at most ${limit} inline comments (\`review_comment_limit\`), ` +
    `so ${overflow.length} more ${overflow.length === 1 ? "is" : "are"} listed here instead:`;
  const SEP = 2;
  const markers = overflow.map(markersOf);
  let room =
    MAX_NOTE_CHARS -
    TRAILER_RESERVE -
    header.length -
    markers.reduce((sum, m) => sum + m.length, 0);
  // room goes to the most important first, ranked as the limit ranks; the note
  // still lists them in the order the reviewer wrote them
  const byRank = overflow
    .map((c, i) => ({ i, r: rank(c, severityOf?.(c)) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map(({ i }) => i);
  // every comment's place first, then as many in full as the rest allows
  const shown = new Map<number, string>();
  for (const i of byRank) {
    const brief = renderBrief(overflow[i] as T);
    // its markers are paid for already
    const cost = brief.length + SEP - (markers[i] as string).length;
    if (cost > room) continue;
    shown.set(i, brief);
    room -= cost;
  }
  let brief = shown.size;
  for (const i of byRank) {
    const current = shown.get(i);
    if (current === undefined) continue;
    const whole = renderWhole(overflow[i] as T, linkOf);
    const extra = whole.length - current.length;
    if (extra > room) continue;
    shown.set(i, whole);
    room -= extra;
    brief--;
  }
  const items = overflow.flatMap((_, i) => shown.get(i) ?? []);
  const omitted = overflow.length - shown.size;
  if (omitted > 0) {
    const hidden = markers.filter((_, i) => !shown.has(i)).join("");
    items.push(`- …and ${omitted} more not shown${hidden}`);
  }
  const cut = [
    brief > 0
      ? `${brief} of them ${brief === 1 ? "is" : "are"} shown by place and first line only`
      : "",
    omitted > 0 ? `${omitted} ${omitted === 1 ? "is" : "are"} not shown at all` : "",
  ].filter(Boolean);
  if (cut.length > 0) {
    items.push(`${cut.join(" and ")}, to keep this review within GitHub's size limit.`);
  }
  return `${header}\n\n${items.join("\n\n")}`;
}

/**
 * The introduced findings an earlier review of this PR folded into its body —
 * so they never became threads — that this head still introduces and this
 * review does not dismiss. An approval past one would pass a finding the
 * open-thread check cannot see. Markers count only in the engine's own reviews;
 * one pasted elsewhere can only add a finding to this list, never remove one.
 */
export function foldedFindingsStillIntroduced(input: {
  reviews: readonly {
    user?: { login?: string | null; type?: string | null } | null;
    body?: string | null;
  }[];
  delta: GateDelta;
  dismissed: readonly Dismissal[];
}): DeltaFinding[] {
  const folded = new Set(
    input.reviews.flatMap((r) =>
      r.body && isOwnReviewComment(r.user, r.body) ? findingKeysIn(r.body) : [],
    ),
  );
  if (folded.size === 0) return [];
  const dismissed = new Set(input.dismissed.map((d) => d.finding_id));
  return input.delta.introduced.filter(
    (f) => folded.has(findingKey(f)) && !dismissed.has(f.concern.id),
  );
}
