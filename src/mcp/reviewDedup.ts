/**
 * Mechanical duplicate-comment suppression for incremental reviews.
 *
 * The review prompt already tells the agent not to restate prior feedback, and
 * it mostly complies. "Mostly" is the problem: when it slips, the contributor
 * gets the same finding twice on the same lines and stops reading the bot. A
 * prompt cannot be the only guard on something that is decidable from data we
 * already have — the PR's open threads.
 *
 * Compared on span overlap (Jaccard / IoU) rather than body text, because the
 * agent rewords a finding freely between runs while the lines it is about stay
 * put. Only UNRESOLVED threads count: a resolved thread means the finding was
 * dealt with, so the same lines coming back is plausibly a regression and must
 * be allowed to post. Outdated threads are skipped — GitHub nulls their current
 * line, so there is no span to compare and guessing would suppress a live
 * finding.
 */

import { findingKeysIn } from "#app/mcp/reviewMarkers";

export type ThreadSpan = {
  path: string;
  side: "LEFT" | "RIGHT";
  startLine: number;
  line: number;
  /** the scanner finding the thread's root comment is about, when it carries one */
  key?: string;
};

/**
 * Intersection over union of two inclusive line ranges.
 *
 * 1 for identical spans, 0 for disjoint ones. Single-line comments therefore
 * only ever collide on an exact line match, which is the behaviour we want:
 * two findings one line apart are usually two findings.
 */
export function spanIou(
  a: { startLine: number; line: number },
  b: { startLine: number; line: number },
): number {
  const aStart = Math.min(a.startLine, a.line);
  const aEnd = Math.max(a.startLine, a.line);
  const bStart = Math.min(b.startLine, b.line);
  const bEnd = Math.max(b.startLine, b.line);
  const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart) + 1;
  if (overlap <= 0) return 0;
  const union = Math.max(aEnd, bEnd) - Math.min(aStart, bStart) + 1;
  return overlap / union;
}

/**
 * How much two spans must overlap to be called the same finding.
 *
 * 0.6 means a 3-line comment inside a 5-line open thread is a duplicate, while
 * a 2-line comment inside a 10-line one is not. Deliberately not configurable:
 * a knob here is a knob on how much duplicate noise a repo receives, which
 * nobody wants to tune and an injected config could widen to silence findings.
 */
export const DUPLICATE_SPAN_IOU_THRESHOLD = 0.6;

export type DuplicateComment = {
  path: string;
  side: "LEFT" | "RIGHT";
  startLine: number;
  line: number;
  /** the open thread this comment restates */
  existing: ThreadSpan;
  /**
   * First line of what was withheld, so the note says WHAT as well as where.
   *
   * Matching is by span, not by text — the agent rewords a finding freely
   * between runs while the lines stay put — which means a genuinely different
   * finding on the same lines can be withheld too. Recording its opening line
   * is what lets a reader notice that, and it costs one string.
   */
  gist?: string;
};

/** how much of a withheld comment the note quotes back */
const GIST_MAX_CHARS = 120;

export function gistOf(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  // The claim is prose. Skip fenced blocks WHOLE — a suggestion's contents are
  // code, and `x = 1` as the summary of a withheld finding tells a reader
  // nothing about whether the suppression was right.
  let inFence = false;
  let first: string | undefined;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.length === 0) continue;
    first = line;
    break;
  }
  if (!first) return undefined;
  const gist = first.length > GIST_MAX_CHARS ? `${first.slice(0, GIST_MAX_CHARS - 1)}…` : first;
  // The gist is lifted out of a self-contained inline comment into the shared
  // review BODY, and cut off mid-line. An opening `<details>` or `<!--` that the
  // comment would have closed further down would then swallow everything after
  // it — the rest of the note and the footer. Neutralise HTML, keep the text.
  return gist.replace(/</g, "&lt;");
}

/**
 * Split comments into those to post and those that restate an open thread.
 *
 * `side` defaults to RIGHT, matching the tool schema. A comment with no `line`
 * has no span and is always kept — it cannot be shown to duplicate anything,
 * and anchor validation is what deals with it.
 */
export function partitionDuplicateComments<
  T extends {
    path: string;
    line?: number | undefined;
    side?: string;
    start_line?: number;
    body?: string;
  },
>(comments: T[], openThreads: ThreadSpan[]): { kept: T[]; duplicates: DuplicateComment[] } {
  if (openThreads.length === 0) return { kept: comments, duplicates: [] };
  const kept: T[] = [];
  const duplicates: DuplicateComment[] = [];
  for (const comment of comments) {
    if (comment.line == null) {
      kept.push(comment);
      continue;
    }
    const side = comment.side === "LEFT" ? "LEFT" : "RIGHT";
    const span = { startLine: comment.start_line ?? comment.line, line: comment.line };
    // two comments on the same lines about DIFFERENT scanner findings (another rule, another
    // resource) are not the same finding: only a comment naming the thread's finding, or one
    // with no finding to compare, is withheld on the lines alone
    const keys = findingKeysIn(comment.body ?? "");
    const hit = openThreads.find(
      (thread) =>
        thread.path === comment.path &&
        thread.side === side &&
        (thread.key === undefined || keys.length === 0 || keys.includes(thread.key)) &&
        spanIou(span, thread) >= DUPLICATE_SPAN_IOU_THRESHOLD,
    );
    if (hit) {
      const gist = gistOf(comment.body);
      duplicates.push({
        path: comment.path,
        side,
        ...span,
        existing: hit,
        ...(gist ? { gist } : {}),
      });
    } else kept.push(comment);
  }
  return { kept, duplicates };
}

/**
 * Note appended to the review body for suppressed duplicates.
 *
 * Listed, never silently deleted — same rule as the suppressed-findings block
 * on the verification pass. A filter nobody can see is a filter nobody can
 * audit, and this one can only be wrong in the direction of hiding a finding.
 */
export function formatDuplicateCommentsNote(duplicates: DuplicateComment[]): string {
  const shown = duplicates.slice(0, MAX_DUPLICATE_COMMENT_LINES).map((d) => {
    const where = d.startLine === d.line ? `line ${d.line}` : `lines ${d.startLine}-${d.line}`;
    const openAt =
      d.existing.startLine === d.existing.line
        ? `line ${d.existing.line}`
        : `lines ${d.existing.startLine}-${d.existing.line}`;
    // the gist is what makes this auditable rather than merely visible: a
    // reader can see whether the withheld comment really was the same finding
    return `- \`${d.path}\` ${where} (${d.side}) — already open at ${openAt}${
      d.gist ? `\n      withheld: ${d.gist}` : ""
    }`;
  });
  const remainder = duplicates.length - shown.length;
  if (remainder > 0) shown.push(`- …and ${remainder} more not shown`);
  return (
    `\n\n---\n\n` +
    `**Note:** ${duplicates.length} inline comment(s) withheld as duplicates of review threads already open on this PR:\n` +
    shown.join("\n")
  );
}

// same rationale as MAX_DROPPED_COMMENT_LINES: keep the body clear of GitHub's
// ~65KB limit so a pathological run cannot fail the whole submission.
export const MAX_DUPLICATE_COMMENT_LINES = 50;
