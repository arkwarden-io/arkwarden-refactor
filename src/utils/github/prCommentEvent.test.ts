import { describe, expect, it } from "vitest";
import { parsePrCommentEvent } from "#app/utils/github/prCommentEvent";

const event = (over: Record<string, unknown> = {}, issue: Record<string, unknown> = {}) => ({
  action: "created",
  issue: { number: 39, title: "t", pull_request: { url: "u" }, ...issue },
  comment: {
    id: 555,
    body: "@infraweaver apply",
    user: { login: "dev" },
    author_association: "MEMBER",
  },
  ...over,
});

describe("parsePrCommentEvent", () => {
  it("reads a new comment on a pull request", () => {
    expect(parsePrCommentEvent("issue_comment", event())).toEqual({
      number: 39,
      commentId: 555,
      body: "@infraweaver apply",
      author: "dev",
      association: "MEMBER",
    });
  });

  it("ignores other events, plain issues, edits, and malformed payloads", () => {
    expect(parsePrCommentEvent("pull_request", event())).toBeUndefined();
    expect(
      parsePrCommentEvent("issue_comment", event({}, { pull_request: undefined })),
    ).toBeUndefined();
    expect(parsePrCommentEvent("issue_comment", event({ action: "edited" }))).toBeUndefined();
    expect(parsePrCommentEvent("issue_comment", event({ comment: { id: "x" } }))).toBeUndefined();
    expect(parsePrCommentEvent("issue_comment", null)).toBeUndefined();
  });
});
