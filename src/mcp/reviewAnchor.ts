import type { CommentableLines } from "#app/toolState";
import { parseDiffLines } from "#app/utils/unifiedDiff";

/**
 * Deterministic re-anchoring for inline review comments.
 *
 * The failure this exists for: the agent reads a file at its post-checkout
 * ABSOLUTE line numbers and reports a finding at that line, but GitHub anchors
 * inline comments to the diff's NEW-side numbering. When the two disagree the
 * comment misses every hunk and is dropped — the finding is real, correctly
 * described, and thrown away over arithmetic.
 *
 * The fix is not to guess. A comment that carries `existing_code` (the verbatim
 * text of the lines it is about) can be re-anchored by finding that text in the
 * patch the anchors were derived from. A UNIQUE match moves the comment; zero
 * or several matches leave it exactly where the agent put it, so it drops as
 * before. Unique-match-only is the whole safety argument: a nearest-valid-line
 * heuristic would silently attach a finding to unrelated code, which is worse
 * than dropping it.
 */

/** one side of one patch line, at that side's own line numbering */
type PatchLine = { line: number; text: string };

/**
 * Normalise a line for comparison: drop a leading diff marker, then trim.
 *
 * Trimming is deliberate. The agent re-types or re-indents `existing_code`
 * often enough that byte-exact comparison loses most real matches, and
 * indentation carries no information about WHICH line is meant — the text does.
 * Uniqueness is what keeps this safe, not whitespace fidelity.
 *
 * `stripMarker` is FALSE for the agent's snippet and true for patch lines,
 * because the two are not the same string. A patch line's first character is
 * always a marker; a snippet's first character is content, and plenty of real
 * content starts with `-` or `+` — a YAML list item, a Markdown bullet, a
 * negative number. Stripping it there turned `- name: web` into `name: web`,
 * which matches no patch line at all (and could match a different one).
 */
export function normalizeAnchorLine(line: string, stripMarker = true): string {
  return (stripMarker ? line.replace(/^[+-]/, "") : line).trim();
}

/** split a unified patch into per-side line lists at that side's numbering */
export function patchLinesBySide(patch: string): Record<"LEFT" | "RIGHT", PatchLine[]> {
  const right: PatchLine[] = [];
  const left: PatchLine[] = [];
  for (const line of parseDiffLines(patch)) {
    if (line.kind === "add") {
      right.push({ line: line.newLine, text: normalizeAnchorLine(line.raw) });
    } else if (line.kind === "remove") {
      left.push({ line: line.oldLine, text: normalizeAnchorLine(line.raw) });
    } else if (line.kind === "context") {
      const text = normalizeAnchorLine(line.raw);
      right.push({ line: line.newLine, text });
      left.push({ line: line.oldLine, text });
    }
    // hunk headers, "\" (no newline marker) and anything else: not a content line
  }
  return { LEFT: left, RIGHT: right };
}

/**
 * parse a PR file's patch to determine which line numbers on each side are
 * valid anchors for inline comments. GitHub only accepts comments on lines
 * inside a diff hunk: added/context lines on RIGHT, removed/context lines
 * on LEFT.
 */
export function commentableLinesForFile(patch: string | undefined): CommentableLines {
  if (!patch) return { RIGHT: new Set<number>(), LEFT: new Set<number>() };
  // ONE parser for both the anchor sets and re-anchoring's snippet search: a
  // second copy that drifted would let re-anchoring move a comment onto a line
  // these sets reject (or miss one they accept).
  const sides = patchLinesBySide(patch);
  return {
    RIGHT: new Set(sides.RIGHT.map((l) => l.line)),
    LEFT: new Set(sides.LEFT.map((l) => l.line)),
    // carried through so re-anchoring reads the text these sets were derived
    // from, at the same sha. see CommentableLines in toolState.ts.
    patch,
  };
}

/** Start lines of up to two places `needle` matches in `haystack`, each over
 *  numerically consecutive lines — two is enough to call it ambiguous. */
function snippetMatches(haystack: PatchLine[], needle: string[]): number[] {
  const starts: number[] = [];
  for (let i = 0; i + needle.length <= haystack.length && starts.length < 2; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      const entry = haystack[i + j]!;
      if (entry.text !== needle[j] || entry.line !== haystack[i]!.line + j) {
        ok = false;
        break;
      }
    }
    if (ok) starts.push(haystack[i]!.line);
  }
  return starts;
}

/**
 * Locate `snippet` in one side of `patch`.
 *
 * Returns the range only when the snippet appears EXACTLY once. Matched lines
 * must be numerically consecutive on that side — on RIGHT, a removed line
 * interrupts the patch text but not the new-side numbering, so consecutive
 * numbering (not adjacency in the patch) is the invariant that keeps a matched
 * range commentable end to end.
 *
 * Unique in the diff is not unique in the FILE. The agent's line number may be
 * about another copy of the same text outside every hunk — which is exactly why
 * it missed the diff — and moving the comment onto the in-diff copy would pin
 * the finding to code it is not about. So on RIGHT, when the file at the
 * reviewed commit is given, the snippet must also occur once in the whole file;
 * a file that could not be read (null) refuses the move. LEFT is the pre-change
 * side, which is not on disk, and keeps the diff-only check.
 */
export function findSnippetRange(params: {
  patch: string;
  side: "LEFT" | "RIGHT";
  snippet: string;
  /** the RIGHT-side file at the reviewed commit; omitted, only the diff is checked */
  file?: string | null | undefined;
}): { startLine: number; line: number } | null {
  const haystack = patchLinesBySide(params.patch)[params.side];
  let fileLines: PatchLine[] | undefined;
  if (params.side === "RIGHT" && params.file !== undefined) {
    if (params.file === null) return null;
    fileLines = params.file
      .split("\n")
      .map((text, i) => ({ line: i + 1, text: normalizeAnchorLine(text, false) }));
  }

  // The snippet is read TWO ways, because we cannot tell from the text alone
  // whether the agent copied it out of the diff (markers and all) or out of the
  // file. Stripping unconditionally breaks content that legitimately starts
  // with `-`/`+`; never stripping breaks a snippet pasted from the diff. So try
  // as-written first — the more faithful reading — and fall back to
  // marker-stripped only if that finds nothing.
  for (const stripMarker of [false, true]) {
    const needle = params.snippet.split("\n").map((l) => normalizeAnchorLine(l, stripMarker));
    // leading/trailing blank lines are formatting noise in a copied snippet;
    // interior blanks are load-bearing and must still match.
    while (needle.length > 0 && needle[0] === "") needle.shift();
    while (needle.length > 0 && needle[needle.length - 1] === "") needle.pop();
    if (needle.length === 0) continue;

    const starts = snippetMatches(haystack, needle);
    // Ambiguity is refused outright rather than retried under the other reading:
    // a snippet that matches two places does not become one finding because a
    // different normalisation matches one. A second match makes the snippet
    // ambiguous — refuse rather than pick one.
    if (starts.length > 1) return null;
    const [startLine] = starts;
    if (startLine === undefined) continue;
    if (fileLines) {
      const inFile = snippetMatches(fileLines, needle);
      if (inFile.length !== 1 || inFile[0] !== startLine) return null;
    }
    return { startLine, line: startLine + needle.length - 1 };
  }
  return null;
}

/** minimal shape re-anchoring needs from a tool-supplied inline comment */
export type AnchorCandidate = {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT" | undefined;
  start_line?: number | undefined;
  existing_code?: string | undefined;
};

export type ReanchoredComment = {
  path: string;
  side: "LEFT" | "RIGHT";
  from: { startLine: number; line: number };
  to: { startLine: number; line: number };
};

/**
 * Rewrite the line numbers of comments that miss the diff but whose
 * `existing_code` matches exactly one place in it.
 *
 * Only comments that would otherwise be DROPPED are touched: an anchor already
 * inside a hunk is the agent's own answer and is left alone even if the snippet
 * matches elsewhere. Comments with no `existing_code` are returned untouched —
 * the field is optional, and its absence must not change behaviour.
 *
 * `readFile` reads a file at the reviewed commit, for the whole-file uniqueness
 * check {@link findSnippetRange} makes on the RIGHT side.
 */
export function reanchorComments<T extends AnchorCandidate>(
  comments: T[],
  anchorsByFile: Map<string, CommentableLines>,
  readFile?: (path: string) => string | null,
): { comments: T[]; moved: ReanchoredComment[] } {
  const moved: ReanchoredComment[] = [];
  const out = comments.map((comment) => {
    if (!comment.existing_code) return comment;
    const snapshot = anchorsByFile.get(comment.path);
    if (!snapshot?.patch) return comment;
    const side = comment.side === "LEFT" ? "LEFT" : "RIGHT";
    const anchors = snapshot[side];
    const startLine = comment.start_line ?? comment.line;
    // already commentable (and a sane range) — nothing to recover
    if (anchors.has(comment.line) && anchors.has(startLine) && startLine <= comment.line) {
      return comment;
    }
    const range = findSnippetRange({
      patch: snapshot.patch,
      side,
      snippet: comment.existing_code,
      ...(readFile && side === "RIGHT" ? { file: readFile(comment.path) } : {}),
    });
    if (!range) return comment;
    moved.push({
      path: comment.path,
      side,
      from: { startLine, line: comment.line },
      to: range,
    });
    const next: T = { ...comment, line: range.line };
    // keep single-line comments single-line: GitHub rejects start_line === line
    if (range.startLine === range.line) delete next.start_line;
    else next.start_line = range.startLine;
    return next;
  });
  return { comments: out, moved };
}

/** one-line-per-move summary for the job log */
export function formatReanchoredNote(moved: ReanchoredComment[]): string {
  return moved
    .map(
      (m) =>
        `re-anchored ${m.path} ${m.side} ${m.from.startLine}-${m.from.line} → ${m.to.startLine}-${m.to.line} by existing_code match`,
    )
    .join("\n");
}
