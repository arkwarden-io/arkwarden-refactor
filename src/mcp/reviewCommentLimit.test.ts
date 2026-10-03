import { describe, expect, it } from "vitest";
import { formatOverflowNote, limitInlineComments } from "#app/mcp/reviewCommentLimit";

const at = (line: number, body: string) => ({ path: "main.tf", line, body });

describe("limitInlineComments", () => {
  it("keeps everything at or under the limit, and when the limit is 0 or unset", () => {
    const three = [at(1, "ℹ️ a"), at(2, "ℹ️ b"), at(3, "ℹ️ c")];
    for (const limit of [3, 10, 0, undefined]) {
      expect(limitInlineComments(three, limit)).toEqual({ kept: three, overflow: [] });
    }
  });

  it("keeps 🚨 before ⚠️ before the rest, and posts them in the order written", () => {
    const comments = [at(1, "ℹ️ note"), at(2, "⚠️ warn"), at(3, "🚨 block"), at(4, "plain")];
    const { kept, overflow } = limitInlineComments(comments, 2);
    expect(kept.map((c) => c.line)).toEqual([2, 3]);
    expect(overflow.map((c) => c.line)).toEqual([1, 4]);
  });

  it("puts a proven fix ahead of an equal comment without one", () => {
    const proven = "⚠️ warn\n\n```suggestion\nx\n```\n\n✅ **Proven by re-scan** — gone";
    const { kept } = limitInlineComments([at(1, "⚠️ warn"), at(2, proven)], 1);
    expect(kept.map((c) => c.line)).toEqual([2]);
  });

  it("never lets a proven fix outrank a more severe comment", () => {
    const provenNote = "ℹ️ note\n\n✅ **Proven by re-scan** — gone";
    const { kept } = limitInlineComments([at(1, provenNote), at(2, "🚨 block")], 1);
    expect(kept.map((c) => c.line)).toEqual([2]);
  });

  it("breaks ties by the order the reviewer wrote them", () => {
    const { kept } = limitInlineComments([at(1, "⚠️ a"), at(2, "⚠️ b"), at(3, "⚠️ c")], 2);
    expect(kept.map((c) => c.line)).toEqual([1, 2]);
  });

  it("reads the unqualified ⚠ marker as a warning", () => {
    const { kept } = limitInlineComments([at(1, "plain"), at(2, "⚠ warn")], 1);
    expect(kept.map((c) => c.line)).toEqual([2]);
  });
});

describe("formatOverflowNote", () => {
  it("says nothing when nothing overflowed", () => {
    expect(formatOverflowNote([], 25)).toBe("");
  });

  it("names the limit and the setting, and lists each folded comment by place and gist", () => {
    const note = formatOverflowNote([at(4, "ℹ️ tags missing\n\nmore detail")], 25);
    expect(note).toContain("posts at most 25 inline comments (`review_comment_limit`)");
    expect(note).toContain("so 1 more is listed here instead:");
    expect(note).toContain("- `main.tf:4` — ℹ️ tags missing");
    expect(note).not.toContain("more detail");
  });

  it("agrees in number", () => {
    const note = formatOverflowNote([at(1, "a"), at(2, "b")], 1);
    expect(note).toContain("so 2 more are listed here instead:");
  });

  it("caps the list and counts the rest", () => {
    const many = Array.from({ length: 53 }, (_, i) => at(i + 1, `c${i}`));
    const note = formatOverflowNote(many, 5);
    expect(note.split("\n").filter((l) => l.startsWith("- `main.tf:"))).toHaveLength(50);
    expect(note).toContain("- …and 3 more not shown");
  });

  it("cannot be broken out of by markup in a path or a comment", () => {
    const note = formatOverflowNote([{ path: "a`b.tf", line: 1, body: "<details><summary>x" }], 1);
    expect(note).toContain("- `a'b.tf:1`");
    expect(note).not.toContain("<details>");
  });

  it("lists a comment with no line by its path alone", () => {
    expect(formatOverflowNote([{ path: "main.tf", body: "x" }], 1)).toContain("- `main.tf` — x");
  });

  it("renders the whole note, under a rule, with no count line when nothing is left over", () => {
    expect(formatOverflowNote([at(4, "ℹ️ tags missing"), { path: "main.tf", line: 9 }], 3)).toBe(
      "\n\n---\n\n" +
        "**Note:** this review posts at most 3 inline comments (`review_comment_limit`), " +
        "so 2 more are listed here instead:\n" +
        "- `main.tf:4` — ℹ️ tags missing\n" +
        "- `main.tf:9`",
    );
  });
});
