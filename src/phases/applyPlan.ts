/**
 * Which review suggestions `@infraweaver apply` may commit, and how an edit is
 * applied to a file. Pure: the GitHub calls live in `applySuggestions.ts`.
 *
 * A suggestion qualifies only when every one of these holds:
 *   - the engine wrote the comment (see `isOwnReviewComment`) as a thread root,
 *   - its marker says a re-scan PROVED the fix — never an unproven or a
 *     judgement suggestion, which the review showed as plain code on purpose,
 *   - it was proved against the PR's current head, so the lines it replaces are
 *     exactly the lines the proof saw — a push since then makes it stale, until
 *     the next review re-proves it there and replies with the lines it used,
 *   - its thread is still open: a resolved thread's finding is already handled.
 */
import { isOwnReviewComment, parseCommentMarker, suggestionText } from "#app/mcp/reviewMarkers";

export interface ReviewCommentLike {
  id: number;
  path: string;
  body: string;
  user: { login?: string | null | undefined; type?: string | null | undefined } | null;
  in_reply_to_id?: number | undefined;
  original_commit_id: string;
  side?: "LEFT" | "RIGHT" | undefined;
  original_line?: number | undefined;
  original_start_line?: number | null | undefined;
}

export interface ApplyEdit {
  commentId: number;
  path: string;
  startLine: number;
  line: number;
  /** the replacement lines; empty deletes the range */
  replacement: string;
}

export interface SkippedSuggestion {
  commentId: number;
  path: string;
  reason: string;
}

export function planApply(input: {
  comments: readonly ReviewCommentLike[];
  /** root comment id → whether its thread is still open */
  openRoots: ReadonlySet<number>;
  headSha: string;
}): { edits: ApplyEdit[]; skipped: SkippedSuggestion[] } {
  const edits: ApplyEdit[] = [];
  const skipped: SkippedSuggestion[] = [];
  for (const c of input.comments) {
    if (c.in_reply_to_id !== undefined || !isOwnReviewComment(c.user, c.body)) continue;
    const marker = parseCommentMarker(c.body);
    if (marker?.kind !== "finding" || !marker.proven) continue;
    if (!input.openRoots.has(c.id)) continue;
    const skip = (reason: string) => skipped.push({ commentId: c.id, path: c.path, reason });
    const replacement = suggestionText(c.body);
    if (replacement === undefined) {
      skip("the comment carries no suggestion block");
      continue;
    }
    // proved on this head, at the comment's own lines — or proved on an earlier
    // one and re-proved here by the engine, at the lines the re-proof names
    let line = c.original_line;
    let startLine = c.original_start_line ?? line;
    if (c.original_commit_id !== input.headSha) {
      const reproof = reproofAt(input.comments, c.id, input.headSha);
      if (!reproof) {
        skip(
          "it was proved against an earlier commit and does not hold on this one — the review re-proves it on each push while it still fits",
        );
        continue;
      }
      line = reproof.line;
      startLine = reproof.startLine;
    }
    if (c.side === "LEFT" || line === undefined || startLine === undefined || startLine > line) {
      skip("it does not anchor to a line range of the new code");
      continue;
    }
    const overlaps = edits.some(
      (e) => e.path === c.path && e.startLine <= line && startLine <= e.line,
    );
    if (overlaps) {
      skip("it overlaps another suggestion on the same lines");
      continue;
    }
    edits.push({ commentId: c.id, path: c.path, startLine, line, replacement });
  }
  return { edits, skipped };
}

/** The engine's latest re-proof of root `rootId`'s suggestion on `head`, if any. */
function reproofAt(
  comments: readonly ReviewCommentLike[],
  rootId: number,
  head: string,
): { startLine: number; line: number } | null {
  let found: { startLine: number; line: number } | null = null;
  for (const r of comments) {
    if (r.in_reply_to_id !== rootId || !isOwnReviewComment(r.user, r.body)) continue;
    const marker = parseCommentMarker(r.body);
    if (marker?.kind === "reproof" && marker.head === head) {
      found = { startLine: marker.startLine, line: marker.line };
    }
  }
  return found;
}

/**
 * Replace each edit's line range, bottom-up so earlier ranges keep their line
 * numbers. The file's line ending and final newline are kept.
 */
export function applyEdits(text: string, edits: readonly ApplyEdit[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailing = text.endsWith("\n");
  const lines = (trailing ? text.slice(0, -eol.length) : text).split(/\r?\n/);
  for (const e of [...edits].sort((a, b) => b.startLine - a.startLine)) {
    if (e.line > lines.length) throw new Error(`${e.path}:${e.line} is past the end of the file`);
    const replacement = e.replacement === "" ? [] : e.replacement.split(/\r?\n/);
    lines.splice(e.startLine - 1, e.line - e.startLine + 1, ...replacement);
  }
  return lines.join(eol) + (trailing ? eol : "");
}
