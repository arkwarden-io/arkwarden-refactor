import { describe, expect, it } from "vitest";
import { commentableLinesForFile } from "#app/mcp/review";
import {
  findSnippetRange,
  formatReanchoredNote,
  normalizeAnchorLine,
  patchLinesBySide,
  reanchorComments,
} from "#app/mcp/reviewAnchor";
import type { CommentableLines } from "#app/toolState";

// a patch whose new-side numbering (10-14) deliberately differs from the
// absolute line numbers an agent reading the file would report
const PATCH = [
  "@@ -10,3 +10,5 @@",
  ' resource "aws_s3_bucket" "logs" {',
  '-  acl = "public-read"',
  '+  acl = "private"',
  "+  versioning {",
  "+    enabled = true",
  "+  }",
  " }",
].join("\n");

const mapFor = (patch: string | undefined, path = "main.tf"): Map<string, CommentableLines> =>
  new Map([[path, commentableLinesForFile(patch)]]);

describe("normalizeAnchorLine", () => {
  it("strips a copied diff marker and surrounding whitespace", () => {
    expect(normalizeAnchorLine('+  acl = "private"')).toBe('acl = "private"');
    expect(normalizeAnchorLine('-  acl = "public-read"')).toBe('acl = "public-read"');
    expect(normalizeAnchorLine('   acl = "private"  ')).toBe('acl = "private"');
  });

  it("leaves a line whose first character is content", () => {
    expect(normalizeAnchorLine("resource {")).toBe("resource {");
  });

  // a patch line's first character is always a marker; a snippet's is content,
  // and plenty of real content starts with `-` or `+`
  it("keeps a leading dash when told not to strip markers", () => {
    expect(normalizeAnchorLine("  - name: web", false)).toBe("- name: web");
    expect(normalizeAnchorLine("+1 hour", false)).toBe("+1 hour");
  });
});

describe("patchLinesBySide", () => {
  it("numbers each side independently", () => {
    const { LEFT, RIGHT } = patchLinesBySide(PATCH);
    expect(RIGHT.map((l) => l.line)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(LEFT.map((l) => l.line)).toEqual([10, 11, 12]);
    expect(RIGHT.find((l) => l.line === 11)?.text).toBe('acl = "private"');
    expect(LEFT.find((l) => l.line === 11)?.text).toBe('acl = "public-read"');
  });

  it("ignores the no-newline marker", () => {
    const { RIGHT } = patchLinesBySide(
      ["@@ -1,1 +1,1 @@", "+x", "\\ No newline at end of file"].join("\n"),
    );
    expect(RIGHT).toEqual([{ line: 1, text: "x" }]);
  });
});

describe("findSnippetRange", () => {
  it("finds a single line on the requested side", () => {
    expect(findSnippetRange({ patch: PATCH, side: "RIGHT", snippet: '  acl = "private"' })).toEqual(
      {
        startLine: 11,
        line: 11,
      },
    );
  });

  it("finds a consecutive multi-line snippet", () => {
    const snippet = ["  versioning {", "    enabled = true", "  }"].join("\n");
    expect(findSnippetRange({ patch: PATCH, side: "RIGHT", snippet })).toEqual({
      startLine: 12,
      line: 14,
    });
  });

  it("matches text the agent copied with diff markers attached", () => {
    expect(
      findSnippetRange({ patch: PATCH, side: "RIGHT", snippet: '+  acl = "private"' }),
    ).toEqual({ startLine: 11, line: 11 });
  });

  it("searches the requested side only", () => {
    // the removed line exists on LEFT, never on RIGHT
    expect(
      findSnippetRange({ patch: PATCH, side: "RIGHT", snippet: '  acl = "public-read"' }),
    ).toBeNull();
    expect(
      findSnippetRange({ patch: PATCH, side: "LEFT", snippet: '  acl = "public-read"' }),
    ).toEqual({ startLine: 11, line: 11 });
  });

  it("refuses an ambiguous snippet rather than picking a match", () => {
    const patch = ["@@ -1,0 +1,4 @@", "+enabled = true", "+other = 1", "+enabled = true"].join(
      "\n",
    );
    expect(findSnippetRange({ patch, side: "RIGHT", snippet: "enabled = true" })).toBeNull();
  });

  it("returns null for a snippet that is not in the diff", () => {
    expect(findSnippetRange({ patch: PATCH, side: "RIGHT", snippet: "nope" })).toBeNull();
  });

  // the recovery path has to work for content that legitimately starts with a
  // diff marker — a YAML list item, a Markdown bullet, a signed number
  it("matches a line whose own first character is a dash", () => {
    const patch = ["@@ -1,0 +1,3 @@", "+services:", "+  - name: web", "+  - name: worker"].join(
      "\n",
    );
    expect(findSnippetRange({ patch, side: "RIGHT", snippet: "  - name: worker" })).toEqual({
      startLine: 3,
      line: 3,
    });
  });

  it("still matches the same line when copied WITH its diff marker", () => {
    const patch = ["@@ -1,0 +1,2 @@", "+services:", "+  - name: web"].join("\n");
    expect(findSnippetRange({ patch, side: "RIGHT", snippet: "+  - name: web" })).toEqual({
      startLine: 2,
      line: 2,
    });
  });

  it("ignores leading and trailing blank lines in the snippet", () => {
    expect(
      findSnippetRange({ patch: PATCH, side: "RIGHT", snippet: '\n  acl = "private"\n\n' }),
    ).toEqual({ startLine: 11, line: 11 });
  });

  it("returns null for an all-blank snippet", () => {
    expect(findSnippetRange({ patch: PATCH, side: "RIGHT", snippet: "\n  \n" })).toBeNull();
  });

  it("requires consecutive numbering on the matched side", () => {
    // on LEFT, lines 10 and 11 are separated in the patch text by an added line
    // but remain consecutive in old-side numbering, so this must still match
    const snippet = ['resource "aws_s3_bucket" "logs" {', '  acl = "public-read"'].join("\n");
    expect(findSnippetRange({ patch: PATCH, side: "LEFT", snippet })).toEqual({
      startLine: 10,
      line: 11,
    });
  });
});

describe("reanchorComments", () => {
  it("moves a comment whose line misses the diff to its unique snippet match", () => {
    // the agent read the file and reported the absolute line 47
    const { comments, moved } = reanchorComments(
      [{ path: "main.tf", line: 47, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
    );
    expect(comments[0]).toMatchObject({ path: "main.tf", line: 11 });
    expect("start_line" in (comments[0] ?? {})).toBe(false);
    expect(moved).toEqual([
      {
        path: "main.tf",
        side: "RIGHT",
        from: { startLine: 47, line: 47 },
        to: { startLine: 11, line: 11 },
      },
    ]);
  });

  it("rewrites start_line for a recovered multi-line range", () => {
    const snippet = ["  versioning {", "    enabled = true", "  }"].join("\n");
    const { comments } = reanchorComments(
      [{ path: "main.tf", line: 90, start_line: 88, existing_code: snippet }],
      mapFor(PATCH),
    );
    expect(comments[0]).toMatchObject({ line: 14, start_line: 12 });
  });

  it("drops start_line when the recovered range is a single line", () => {
    const { comments } = reanchorComments(
      [{ path: "main.tf", line: 90, start_line: 88, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
    );
    expect(comments[0]?.line).toBe(11);
    expect("start_line" in (comments[0] ?? {})).toBe(false);
  });

  it("leaves a comment that already anchors inside a hunk untouched", () => {
    const { comments, moved } = reanchorComments(
      // line 13 is a valid RIGHT anchor; the snippet points at line 11
      [{ path: "main.tf", line: 13, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
    );
    expect(comments[0]?.line).toBe(13);
    expect(moved).toEqual([]);
  });

  it("re-anchors an inverted range even though both endpoints are valid", () => {
    // start_line > line is a 422 from GitHub, so it counts as needing recovery
    const { comments } = reanchorComments(
      [{ path: "main.tf", line: 11, start_line: 14, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
    );
    expect(comments[0]).toMatchObject({ line: 11 });
    expect("start_line" in (comments[0] ?? {})).toBe(false);
  });

  it("leaves a comment with no existing_code exactly as the agent sent it", () => {
    const input = [{ path: "main.tf", line: 47 }];
    const { comments, moved } = reanchorComments(input, mapFor(PATCH));
    expect(comments).toEqual(input);
    expect(moved).toEqual([]);
  });

  it("leaves a comment whose file has no textual patch", () => {
    const { comments, moved } = reanchorComments(
      [{ path: "logo.png", line: 1, existing_code: "x" }],
      mapFor(undefined, "logo.png"),
    );
    expect(comments[0]?.line).toBe(1);
    expect(moved).toEqual([]);
  });

  it("leaves a comment on a file that is not in the diff", () => {
    const { moved } = reanchorComments(
      [{ path: "other.tf", line: 3, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
    );
    expect(moved).toEqual([]);
  });

  it("leaves an ambiguous snippet where it was, so anchor validation drops it", () => {
    const patch = ["@@ -1,0 +1,3 @@", "+enabled = true", "+other = 1", "+enabled = true"].join(
      "\n",
    );
    const { comments, moved } = reanchorComments(
      [{ path: "main.tf", line: 99, existing_code: "enabled = true" }],
      mapFor(patch),
    );
    expect(comments[0]?.line).toBe(99);
    expect(moved).toEqual([]);
  });

  // the new-side file behind PATCH: lines 10-15 are the hunk
  const fileWith = (extra: string[]) =>
    [
      ...Array.from({ length: 9 }, (_, i) => `# line ${i + 1}`),
      'resource "aws_s3_bucket" "logs" {',
      '  acl = "private"',
      "  versioning {",
      "    enabled = true",
      "  }",
      "}",
      ...extra,
    ].join("\n");

  // unique in the diff is not unique in the file: line 47 may be the OTHER
  // copy, outside every hunk, which is why the comment missed the diff
  it("refuses a snippet that also occurs outside the diff", () => {
    const file = fileWith(['resource "aws_s3_bucket" "audit" {', '  acl = "private"', "}"]);
    const { comments, moved } = reanchorComments(
      [{ path: "main.tf", line: 47, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
      () => file,
    );
    expect(comments[0]?.line).toBe(47);
    expect(moved).toEqual([]);
  });

  it("moves a snippet that is unique in the whole file", () => {
    const { comments } = reanchorComments(
      [{ path: "main.tf", line: 47, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
      () => fileWith([]),
    );
    expect(comments[0]?.line).toBe(11);
  });

  it("refuses the move when the reviewed file cannot be read", () => {
    const { moved } = reanchorComments(
      [{ path: "main.tf", line: 47, existing_code: '  acl = "private"' }],
      mapFor(PATCH),
      () => null,
    );
    expect(moved).toEqual([]);
  });

  it("preserves unrelated fields on a moved comment", () => {
    const { comments } = reanchorComments(
      [
        {
          path: "main.tf",
          line: 47,
          body: "unencrypted",
          suggestion: "x",
          existing_code: '  acl = "private"',
        },
      ],
      mapFor(PATCH),
    );
    expect(comments[0]).toMatchObject({ body: "unencrypted", suggestion: "x", line: 11 });
  });
});

describe("formatReanchoredNote", () => {
  it("renders one line per move", () => {
    expect(
      formatReanchoredNote([
        {
          path: "main.tf",
          side: "RIGHT",
          from: { startLine: 47, line: 47 },
          to: { startLine: 11, line: 11 },
        },
      ]),
    ).toBe("re-anchored main.tf RIGHT 47-47 → 11-11 by existing_code match");
  });
});
