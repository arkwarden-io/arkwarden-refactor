/**
 * Which review suggestions `@arkwarden apply` may commit, and how an edit is
 * applied to a file. Pure: the GitHub calls live in `applySuggestions.ts`.
 *
 * A suggestion qualifies only when every one of these holds:
 *   - the engine wrote the comment (see `isOwnReviewComment`) as a thread root,
 *   - its marker says a re-scan PROVED the fix — never an unproven or a
 *     judgement suggestion, which the review showed as plain code on purpose,
 *   - it was proved against the PR's current head, so the lines it replaces are
 *     exactly the lines the proof saw — a push since then makes it stale, until
 *     the next review re-proves it there and replies with the lines it used,
 *   - its thread is still open: a resolved thread's finding is already handled,
 *   - its file is one this pull request itself changes, is a plain repository-relative path
 *     (no `..`, no `.git`, no absolute or backslash form) and sits inside the run's allowed
 *     paths and outside its protected ones: a comment's `path` is text a model wrote, so it
 *     is judged here rather than trusted to name a file the review was about.
 */
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { matchesDenied } from "#app/mcp/guardrails/paths";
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

/** Where an edit may land: the files the pull request changes, inside the allowed paths, outside the protected ones. */
export interface ApplyScope {
  /** the pull request's own changed files that still exist (GitHub's file list, not removals) */
  changedFiles: ReadonlySet<string>;
  /** globs an edit's file must match */
  allowed: readonly string[];
  /** globs an edit's file must not match, in either case: the run's protected paths and the vendored-module paths */
  protectedPaths: readonly string[];
}

/**
 * Why `path` may not be written by an apply, or undefined when it may. Fails closed: a path
 * that is not a plain repository-relative one is refused before any glob or file list is
 * consulted, so traversal and the `.git` directory cannot be argued past a permissive glob.
 */
export function applyPathRefusal(path: string, scope: ApplyScope): string | undefined {
  const segments = path.split("/");
  if (
    path === "" ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    segments.some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git")
  ) {
    return "its path is not a plain path inside the repository";
  }
  if (!scope.changedFiles.has(path)) return "this pull request does not change that file";
  if (!isPathAllowed(path, [...scope.allowed])) return "it is outside the paths this run may write";
  // the push path's own matcher: a deny list is read in both cases, so `Modules/x.tf` on a
  // case-insensitive checkout is the protected `modules/x.tf`
  if (scope.protectedPaths.length > 0 && matchesDenied(path, scope.protectedPaths)) {
    return "it is a protected path";
  }
  return undefined;
}

export function planApply(input: {
  comments: readonly ReviewCommentLike[];
  /** root comment id → whether its thread is still open */
  openRoots: ReadonlySet<number>;
  headSha: string;
  scope: ApplyScope;
}): { edits: ApplyEdit[]; skipped: SkippedSuggestion[] } {
  const edits: ApplyEdit[] = [];
  const skipped: SkippedSuggestion[] = [];
  for (const c of input.comments) {
    if (c.in_reply_to_id !== undefined || !isOwnReviewComment(c.user, c.body)) continue;
    const marker = parseCommentMarker(c.body);
    if (marker?.kind !== "finding" || !marker.proven) continue;
    if (!input.openRoots.has(c.id)) continue;
    const skip = (reason: string) => skipped.push({ commentId: c.id, path: c.path, reason });
    const refusal = applyPathRefusal(c.path, input.scope);
    if (refusal) {
      skip(refusal);
      continue;
    }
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

/** One line of a file with the terminator it was written with ("" for an unterminated last line). */
interface TextLine {
  body: string;
  eol: string;
}

function splitKeepingEndings(text: string): TextLine[] {
  const pieces = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  return pieces.map((piece) => {
    const eol = piece.endsWith("\r\n") ? "\r\n" : piece.endsWith("\n") ? "\n" : "";
    return { body: piece.slice(0, piece.length - eol.length), eol };
  });
}

/**
 * Replace each edit's line range, bottom-up so earlier ranges keep their line
 * numbers. Every line keeps its own ending, so a file with mixed endings is not
 * rewritten whole: replacement lines take the ending of the line they replace,
 * and the final newline (or its absence) is kept.
 */
export function applyEdits(text: string, edits: readonly ApplyEdit[]): string {
  const lines = splitKeepingEndings(text);
  const fileEol = lines.find((l) => l.eol !== "")?.eol ?? "\n";
  for (const e of [...edits].sort((a, b) => b.startLine - a.startLine)) {
    if (e.line > lines.length) throw new Error(`${e.path}:${e.line} is past the end of the file`);
    const removed = lines.slice(e.startLine - 1, e.line);
    const innerEol = removed[0]?.eol || fileEol;
    const lastEol = removed[removed.length - 1]?.eol ?? "";
    const bodies = e.replacement === "" ? [] : e.replacement.split(/\r?\n/);
    const replacement = bodies.map((body, i) => ({
      body,
      eol: i === bodies.length - 1 ? lastEol : innerEol,
    }));
    lines.splice(e.startLine - 1, e.line - e.startLine + 1, ...replacement);
  }
  const last = lines[lines.length - 1];
  if (last && !text.endsWith("\n") && last.eol !== "") last.eol = "";
  return lines.map((l) => l.body + l.eol).join("");
}
