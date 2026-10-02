import { describe, expect, it } from "vitest";
import { parseDiffLines, parseHunkHeader } from "#app/utils/unifiedDiff";

describe("parseHunkHeader", () => {
  it("reads all four numbers, defaulting an omitted count to 1", () => {
    expect(parseHunkHeader("@@ -10,3 +12,5 @@ resource x")).toEqual({
      oldStart: 10,
      oldCount: 3,
      newStart: 12,
      newCount: 5,
    });
    expect(parseHunkHeader("@@ -1 +1 @@")).toEqual({
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 1,
    });
  });

  it("matches only at line start", () => {
    expect(parseHunkHeader('+  log.info("@@ -1,2 +3,4 @@")')).toBeNull();
    expect(parseHunkHeader(" @@ -1,2 +3,4 @@")).toBeNull();
    expect(parseHunkHeader("@@@ -1,2 -1,2 +1,3 @@@")).toBeNull();
  });
});

describe("parseDiffLines", () => {
  it("numbers a GitHub patch fragment (no file headers) per side", () => {
    const lines = parseDiffLines(["@@ -10,3 +10,4 @@", " a", "-b", "+B", "+C", " d"].join("\n"));
    expect(
      lines.map((l) => [
        l.kind,
        "oldLine" in l ? l.oldLine : null,
        "newLine" in l ? l.newLine : null,
      ]),
    ).toEqual([
      ["hunk", null, null],
      ["context", 10, 10],
      ["remove", 11, null],
      ["add", null, 11],
      ["add", null, 12],
      ["context", 12, 13],
    ]);
  });

  it("treats a hunk-header-shaped substring inside a content line as content", () => {
    const lines = parseDiffLines(
      ["@@ -1,1 +1,2 @@", " x", '+  log.info("@@ -1,2 +3,4 @@")'].join("\n"),
    );
    expect(lines.filter((l) => l.kind === "hunk")).toHaveLength(1);
    expect(lines[2]).toMatchObject({
      kind: "add",
      newLine: 2,
      text: '  log.info("@@ -1,2 +3,4 @@")',
    });
  });

  it("does not number `\\ No newline at end of file`", () => {
    const lines = parseDiffLines(
      ["@@ -1 +1 @@", "-old", "\\ No newline at end of file", "+new"].join("\n"),
    );
    expect(lines[2]?.kind).toBe("meta");
    expect(lines[3]).toMatchObject({ kind: "add", newLine: 1 });
  });

  it("tracks files across a multi-file git diff", () => {
    const diff = [
      "diff --git a/a.tf b/a.tf",
      "index 1..2 100644",
      "--- a/a.tf",
      "+++ b/a.tf",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "diff --git a/b.tf b/b.tf",
      "deleted file mode 100644",
      "--- a/b.tf",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-z",
      "",
    ].join("\n");
    const lines = parseDiffLines(diff);
    expect(lines.filter((l) => l.kind === "file").map((l) => l.kind === "file" && l.path)).toEqual([
      "a.tf",
      "/dev/null",
    ]);
    // the trailing newline's empty last line is not a context line
    expect(lines.at(-1)?.kind).toBe("meta");
  });

  it("reads `--- `/`+++ ` inside a hunk body as removed/added content", () => {
    const diff = [
      "--- a/x.md",
      "+++ b/x.md",
      "@@ -1,2 +1,2 @@",
      "--- old rule",
      "+++ new rule",
      " tail",
    ].join("\n");
    const lines = parseDiffLines(diff);
    expect(lines[3]).toMatchObject({ kind: "remove", text: "-- old rule", oldLine: 1 });
    expect(lines[4]).toMatchObject({ kind: "add", text: "++ new rule", newLine: 1 });
    expect(lines.filter((l) => l.kind === "file")).toHaveLength(1);
  });

  it("keeps numbering past a hunk's declared counts (truncated or hand-written hunks)", () => {
    const lines = parseDiffLines(["@@ -1,0 +1,1 @@", "+a", "+b", "+c"].join("\n"));
    expect(lines.slice(1).map((l) => l.kind === "add" && l.newLine)).toEqual([1, 2, 3]);
  });

  it("reads an empty line inside a hunk as context, except the last line", () => {
    const lines = parseDiffLines(["@@ -1,3 +1,3 @@", " a", "", " c"].join("\n"));
    expect(lines[2]).toMatchObject({ kind: "context", text: "", oldLine: 2, newLine: 2 });
    expect(lines[3]).toMatchObject({ kind: "context", oldLine: 3, newLine: 3 });
  });

  it("leaves lines before the first hunk unnumbered", () => {
    expect(parseDiffLines("+stray\n@@ -1 +1 @@\n+x")[0]?.kind).toBe("meta");
  });
});
