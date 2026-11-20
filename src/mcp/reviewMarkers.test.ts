import { describe, expect, it } from "vitest";
import {
  findingKeysIn,
  isOwnReviewComment,
  parseCommentMarker,
  renderCommentMarker,
} from "#app/mcp/reviewMarkers";

const KEY = "trivy|AWS-0107|net--work|aws_security_group.bastion";

describe("comment markers", () => {
  it("round-trips a finding key, including characters an HTML comment cannot hold", () => {
    const marker = renderCommentMarker({ kind: "finding", key: KEY, proven: true });
    // the text between `<!--` and `-->` must hold no `--`
    expect(marker.slice(4, -3)).not.toContain("--");
    expect(parseCommentMarker(`🚨 open ingress\n\n${marker}`)).toEqual({
      kind: "finding",
      key: KEY,
      proven: true,
    });
    expect(
      parseCommentMarker(renderCommentMarker({ kind: "finding", key: "a|b", proven: false })),
    ).toEqual({ kind: "finding", key: "a|b", proven: false });
  });

  it("reads a judgement marker, and nothing from plain text or a malformed marker", () => {
    expect(parseCommentMarker(renderCommentMarker({ kind: "judgement" }))).toEqual({
      kind: "judgement",
    });
    expect(parseCommentMarker("just a comment")).toBeNull();
    expect(parseCommentMarker("<!-- infraweaver:finding -->")).toBeNull();
    expect(parseCommentMarker("<!-- infraweaver:finding key=%E0%A4%A -->")).toBeNull();
    expect(parseCommentMarker(null)).toBeNull();
  });

  it("round-trips a re-proof, and rejects one with a bad head or range", () => {
    const head = "0123abc".padEnd(40, "f");
    const marker = renderCommentMarker({ kind: "reproof", head, startLine: 3, line: 5 });
    expect(parseCommentMarker(`✅ still proven\n\n${marker}`)).toEqual({
      kind: "reproof",
      head,
      startLine: 3,
      line: 5,
    });
    expect(parseCommentMarker("<!-- infraweaver:reproof head=xyz start=1 line=1 -->")).toBeNull();
    expect(
      parseCommentMarker(`<!-- infraweaver:reproof head=${head} start=5 line=3 -->`),
    ).toBeNull();
    expect(
      parseCommentMarker(`<!-- infraweaver:reproof head=${head} start=0 line=3 -->`),
    ).toBeNull();
  });

  it("takes a re-proof head only when the WHOLE value is a hex sha", () => {
    const reproof = (h: string) =>
      parseCommentMarker(`<!-- infraweaver:reproof head=${h} start=1 line=1 -->`);
    expect(reproof("0123abc")).toEqual({ kind: "reproof", head: "0123abc", startLine: 1, line: 1 });
    expect(reproof("zz0123abcd")).toBeNull();
    expect(reproof("0123abcdzz")).toBeNull();
    expect(reproof("a".repeat(65))).toBeNull();
  });
});

describe("findingKeysIn", () => {
  it("reads every finding marker in a body, skipping other kinds and broken ones", () => {
    const body = [
      renderCommentMarker({ kind: "finding", key: KEY, proven: true }),
      renderCommentMarker({ kind: "judgement" }),
      "<!-- infraweaver:finding key=%E0%A4%A -->",
      renderCommentMarker({ kind: "finding", key: "k2", proven: false }),
    ].join("\n\n");
    expect(findingKeysIn(body)).toEqual([KEY, "k2"]);
    expect(findingKeysIn("no markers")).toEqual([]);
  });
});

describe("isOwnReviewComment", () => {
  const marked = `x\n${renderCommentMarker({ kind: "judgement" })}`;

  it("recognises the app by login, and a bot by the marker", () => {
    expect(isOwnReviewComment({ login: "infraweaver[bot]", type: "Bot" }, "no marker")).toBe(true);
    expect(isOwnReviewComment({ login: "github-actions[bot]", type: "Bot" }, marked)).toBe(true);
  });

  it("does not trust a marker a person wrote, or a bot comment without one", () => {
    expect(isOwnReviewComment({ login: "mallory", type: "User" }, marked)).toBe(false);
    expect(isOwnReviewComment({ login: "github-actions[bot]", type: "Bot" }, "x")).toBe(false);
    expect(isOwnReviewComment(null, marked)).toBe(false);
  });

  it("does not trust a marker another installed bot repeated", () => {
    expect(isOwnReviewComment({ login: "other-app[bot]", type: "Bot" }, marked)).toBe(false);
    expect(isOwnReviewComment({ login: "dependabot[bot]", type: "Bot" }, marked)).toBe(false);
    expect(isOwnReviewComment({ login: "github-actions", type: "Bot" }, marked)).toBe(true);
  });
});
