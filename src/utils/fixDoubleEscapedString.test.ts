import { describe, expect, it } from "vitest";
import { fixDoubleEscapedString } from "#app/utils/fixDoubleEscapedString";

describe("fixDoubleEscapedString", () => {
  it("unescapes a JSON-double-escaped string", () => {
    expect(fixDoubleEscapedString('a\\nb \\"c\\"')).toBe('a\nb "c"');
  });

  it("unescapes a body whose markdown arrived HTML-escaped", () => {
    // seen live: the callout and the metadata comment rendered as literal text.
    expect(
      fixDoubleEscapedString("&gt; [!CAUTION]\n&gt; destroys the bucket\n\n&lt;!--\nmeta\n--&gt;"),
    ).toBe("> [!CAUTION]\n> destroys the bucket\n\n<!--\nmeta\n-->");
    expect(fixDoubleEscapedString("a &amp;&amp; b &gt; c")).toBe("a && b > c");
  });

  it("leaves an entity alone when the body already uses raw markup", () => {
    // a writer who types `>` themselves meant any `&lt;` they wrote.
    const body = "> [!NOTE]\n> write `&lt;` to show a literal <";
    expect(fixDoubleEscapedString(body)).toBe(body);
  });

  it("leaves plain text alone", () => {
    expect(fixDoubleEscapedString("fine\ntext")).toBe("fine\ntext");
  });
});
