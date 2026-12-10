import { describe, expect, it } from "vitest";
import {
  DUPLICATE_SPAN_IOU_THRESHOLD,
  formatDuplicateCommentsNote,
  gistOf,
  MAX_DUPLICATE_COMMENT_LINES,
  partitionDuplicateComments,
  spanIou,
  type ThreadSpan,
} from "#app/mcp/reviewDedup";
import { renderCommentMarker } from "#app/mcp/reviewMarkers";

const thread = (over: Partial<ThreadSpan> = {}): ThreadSpan => ({
  path: "main.tf",
  side: "RIGHT",
  startLine: 10,
  line: 10,
  ...over,
});

describe("spanIou", () => {
  it("is 1 for identical spans", () => {
    expect(spanIou({ startLine: 10, line: 12 }, { startLine: 10, line: 12 })).toBe(1);
  });

  it("is 0 for disjoint spans", () => {
    expect(spanIou({ startLine: 10, line: 12 }, { startLine: 13, line: 15 })).toBe(0);
  });

  it("treats adjacent single lines as disjoint", () => {
    expect(spanIou({ startLine: 10, line: 10 }, { startLine: 11, line: 11 })).toBe(0);
  });

  it("is 0, never negative, for spans far apart", () => {
    expect(spanIou({ startLine: 1, line: 2 }, { startLine: 20, line: 30 })).toBe(0);
  });

  it("is the overlap over the union for partial overlap", () => {
    // 12-14 ∩ 10-14 = 3 lines; ∪ = 5 lines
    expect(spanIou({ startLine: 12, line: 14 }, { startLine: 10, line: 14 })).toBeCloseTo(0.6);
  });

  it("is order-independent and tolerates inverted input", () => {
    expect(spanIou({ startLine: 14, line: 10 }, { startLine: 10, line: 14 })).toBe(1);
  });
});

describe("partitionDuplicateComments", () => {
  it("keeps everything when the PR has no open threads", () => {
    const comments = [{ path: "main.tf", line: 10 }];
    expect(partitionDuplicateComments(comments, [])).toEqual({ kept: comments, duplicates: [] });
  });

  it("withholds a comment on the same line as an open thread", () => {
    const { kept, duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 10 }],
      [thread()],
    );
    expect(kept).toEqual([]);
    expect(duplicates).toEqual([
      { path: "main.tf", side: "RIGHT", startLine: 10, line: 10, existing: thread() },
    ]);
  });

  it("keeps a comment about a different finding on the lines of an open thread", () => {
    const marker = (key: string) => renderCommentMarker({ kind: "finding", key, proven: false });
    const open = [thread({ key: "trivy|AVD-AWS-0088|main.tf|aws_s3_bucket.logs" })];
    const other = partitionDuplicateComments(
      [
        {
          path: "main.tf",
          line: 10,
          body: `new rule\n${marker("trivy|AVD-AWS-0089|main.tf|aws_s3_bucket.logs")}`,
        },
      ],
      open,
    );
    expect(other.kept).toHaveLength(1);
    expect(other.duplicates).toEqual([]);
    const same = partitionDuplicateComments(
      [
        {
          path: "main.tf",
          line: 10,
          body: `reworded\n${marker("trivy|AVD-AWS-0088|main.tf|aws_s3_bucket.logs")}`,
        },
      ],
      open,
    );
    expect(same.duplicates).toHaveLength(1);
  });

  it("keeps a comment one line away from an open thread", () => {
    const { kept, duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 11 }],
      [thread()],
    );
    expect(kept).toHaveLength(1);
    expect(duplicates).toEqual([]);
  });

  it("keeps a comment on a different file at the same line", () => {
    const { kept } = partitionDuplicateComments([{ path: "other.tf", line: 10 }], [thread()]);
    expect(kept).toHaveLength(1);
  });

  it("keeps a comment on the other side of the diff", () => {
    const { kept } = partitionDuplicateComments(
      [{ path: "main.tf", line: 10, side: "LEFT" }],
      [thread({ side: "RIGHT" })],
    );
    expect(kept).toHaveLength(1);
  });

  it("defaults a comment with no side to RIGHT", () => {
    const { duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 10 }],
      [thread({ side: "RIGHT" })],
    );
    expect(duplicates).toHaveLength(1);
  });

  it("withholds a range that overlaps an open thread at the threshold", () => {
    const { kept, duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 14, start_line: 12 }],
      [thread({ startLine: 10, line: 14 })],
    );
    expect(
      spanIou({ startLine: 12, line: 14 }, { startLine: 10, line: 14 }),
    ).toBeGreaterThanOrEqual(DUPLICATE_SPAN_IOU_THRESHOLD);
    expect(kept).toEqual([]);
    expect(duplicates).toHaveLength(1);
  });

  it("keeps a small comment inside a much larger open thread", () => {
    // 2 lines inside a 10-line thread is 0.2 — two findings, not one
    const { kept, duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 11, start_line: 10 }],
      [thread({ startLine: 10, line: 19 })],
    );
    expect(kept).toHaveLength(1);
    expect(duplicates).toEqual([]);
  });

  it("keeps a comment with no line — it has no span to compare", () => {
    const { kept, duplicates } = partitionDuplicateComments([{ path: "main.tf" }], [thread()]);
    expect(kept).toHaveLength(1);
    expect(duplicates).toEqual([]);
  });

  // JSON tool input carries an absent line as null, and a null in the span
  // arithmetic reads as line 0 — a range from 0 that would cover the thread
  it("keeps a comment whose line is null even when its start_line sits on a thread", () => {
    const comment = { path: "main.tf", start_line: 10, line: null as unknown as number };
    const { kept, duplicates } = partitionDuplicateComments(
      [comment],
      [thread({ startLine: 1, line: 10 })],
    );
    expect(kept).toEqual([comment]);
    expect(duplicates).toEqual([]);
  });

  it("withholds a LEFT-side comment that restates a LEFT-side thread", () => {
    const left = thread({ side: "LEFT" });
    const { kept, duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 10, side: "LEFT" }],
      [left],
    );
    expect(kept).toEqual([]);
    expect(duplicates).toEqual([
      { path: "main.tf", side: "LEFT", startLine: 10, line: 10, existing: left },
    ]);
  });

  it("partitions a mixed batch and preserves order within each side", () => {
    const { kept, duplicates } = partitionDuplicateComments(
      [
        { path: "main.tf", line: 10, body: "dup" },
        { path: "main.tf", line: 30, body: "new" },
        { path: "vars.tf", line: 5, body: "dup2" },
      ],
      [thread(), thread({ path: "vars.tf", startLine: 5, line: 5 })],
    );
    expect(kept.map((c) => c.body)).toEqual(["new"]);
    expect(duplicates.map((d) => d.path)).toEqual(["main.tf", "vars.tf"]);
  });
});

describe("formatDuplicateCommentsNote", () => {
  const dup = (over: Partial<ThreadSpan> = {}) => ({
    path: "main.tf",
    side: "RIGHT" as const,
    startLine: 10,
    line: 10,
    existing: thread(over),
  });

  it("names the withheld comment and the thread it restates", () => {
    const note = formatDuplicateCommentsNote([dup()]);
    expect(note).toContain("1 inline comment(s) withheld as duplicates");
    expect(note).toContain("`main.tf` line 10 (RIGHT) — already open at line 10");
  });

  it("renders the whole note under a rule, with no count line when every entry is shown", () => {
    expect(formatDuplicateCommentsNote([dup(), { ...dup(), gist: "open ingress" }])).toBe(
      "\n\n---\n\n" +
        "**Note:** 2 inline comment(s) withheld as duplicates of review threads already open on this PR:\n" +
        "- `main.tf` line 10 (RIGHT) — already open at line 10\n" +
        "- `main.tf` line 10 (RIGHT) — already open at line 10\n" +
        "      withheld: open ingress",
    );
  });

  // matching is by span, not by text, so a genuinely different finding on the
  // same lines can be withheld — quoting its opening line is what lets a reader
  // notice that rather than take the suppression on trust
  it("quotes what was withheld, not only where", () => {
    const { duplicates } = partitionDuplicateComments(
      [
        {
          path: "main.tf",
          line: 10,
          body: "```suggestion\nx = 1\n```\nThe bucket policy allows `*` on a private bucket.",
        },
      ],
      [thread()],
    );
    expect(duplicates[0]?.gist).toBe("The bucket policy allows `*` on a private bucket.");
    expect(formatDuplicateCommentsNote(duplicates)).toContain("withheld: The bucket policy allows");
  });

  it("truncates a long gist rather than pasting a whole comment into the note", () => {
    const { duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 10, body: "x".repeat(400) }],
      [thread()],
    );
    expect(duplicates[0]?.gist?.length).toBeLessThanOrEqual(120);
    expect(duplicates[0]?.gist?.endsWith("…")).toBe(true);
  });

  // lifted into the shared review body and truncated, an opening tag the inline
  // comment would have closed later swallows the rest of the body and footer
  it("neutralises HTML in the gist so it cannot open an unclosed block", () => {
    const { duplicates } = partitionDuplicateComments(
      [{ path: "main.tf", line: 10, body: "<details><summary>Public bucket</summary>\n\nmore" }],
      [thread()],
    );
    expect(duplicates[0]?.gist).toBe("&lt;details>&lt;summary>Public bucket&lt;/summary>");
    expect(formatDuplicateCommentsNote(duplicates)).not.toContain("<details>");
  });

  it("keeps a gist of exactly the limit whole, and cuts one past it to the limit", () => {
    expect(gistOf("x".repeat(120))).toBe("x".repeat(120));
    expect(gistOf("x".repeat(121))).toBe(`${"x".repeat(119)}…`);
  });

  it("quotes the first non-blank line, trimmed", () => {
    expect(gistOf("\n   \n   Open ingress on port 22.  \nmore")).toBe("Open ingress on port 22.");
  });

  it("has no gist for a body that is blank or only code", () => {
    expect(gistOf("")).toBeUndefined();
    expect(gistOf("\n  \n")).toBeUndefined();
    expect(gistOf("```suggestion\nx = 1\n```")).toBeUndefined();
  });

  it("omits the gist when the comment carried no body", () => {
    const { duplicates } = partitionDuplicateComments([{ path: "main.tf", line: 10 }], [thread()]);
    expect(duplicates[0]?.gist).toBeUndefined();
    expect(formatDuplicateCommentsNote(duplicates)).not.toContain("withheld:");
  });

  it("renders a range span as a range", () => {
    const note = formatDuplicateCommentsNote([
      { ...dup({ startLine: 8, line: 14 }), startLine: 10, line: 14 },
    ]);
    expect(note).toContain("lines 10-14 (RIGHT) — already open at lines 8-14");
  });

  it("caps the list and says how many are not shown", () => {
    const many = Array.from({ length: MAX_DUPLICATE_COMMENT_LINES + 3 }, (_, i) => ({
      ...dup(),
      line: i + 1,
      startLine: i + 1,
    }));
    const note = formatDuplicateCommentsNote(many);
    expect(note).toContain(`- …and 3 more not shown`);
    expect(note.split("\n").filter((l) => l.startsWith("- `"))).toHaveLength(
      MAX_DUPLICATE_COMMENT_LINES,
    );
  });
});
