import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTriggerText, readTriggerText } from "#app/utils/github/triggerEvent";

describe("parseTriggerText", () => {
  it("reads the association and login of a comment on a plain issue", () => {
    expect(
      parseTriggerText("issue_comment", {
        action: "created",
        issue: { number: 4 },
        comment: { author_association: "NONE", user: { login: "mallory" } },
      }),
    ).toEqual({ eventName: "issue_comment", association: "NONE", author: "mallory" });
  });

  it.each([
    ["issues", { issue: { author_association: "CONTRIBUTOR", user: { login: "ivy" } } }],
    ["discussion", { discussion: { author_association: "CONTRIBUTOR", user: { login: "ivy" } } }],
    [
      "discussion_comment",
      { comment: { author_association: "CONTRIBUTOR", user: { login: "ivy" } } },
    ],
    [
      "pull_request_review",
      { review: { author_association: "CONTRIBUTOR", user: { login: "ivy" } } },
    ],
    [
      "pull_request_review_comment",
      { comment: { author_association: "CONTRIBUTOR", user: { login: "ivy" } } },
    ],
  ])("reads where a %s keeps its text's author", (eventName, raw) => {
    expect(parseTriggerText(eventName, raw)).toEqual({
      eventName,
      association: "CONTRIBUTOR",
      author: "ivy",
    });
  });

  it.each([
    ["pull_request", { number: 3, pull_request: { number: 3 } }],
    ["pull_request_target", { pull_request: { number: 3 } }],
    ["pull_request_review", { pull_request: { number: 3 }, review: {} }],
    ["pull_request_review_comment", { pull_request: { number: 3 }, comment: {} }],
    ["pull_request_review_thread", { pull_request: { number: 3 }, thread: {} }],
    ["issue_comment", { action: "edited", issue: { number: 3, pull_request: {} }, comment: {} }],
  ])("names the pull request a %s event is about", (eventName, raw) => {
    expect(parseTriggerText(eventName, raw)?.pullNumber).toBe(3);
  });

  it("names no pull request for a plain issue, an issue's comment or a malformed number", () => {
    expect(parseTriggerText("issues", { issue: { number: 3 } })?.pullNumber).toBeUndefined();
    expect(
      parseTriggerText("issue_comment", { issue: { number: 3 }, comment: {} })?.pullNumber,
    ).toBeUndefined();
    expect(
      parseTriggerText("pull_request_review", { pull_request: { number: "3" } })?.pullNumber,
    ).toBeUndefined();
    expect(
      parseTriggerText("pull_request_review", { pull_request: { number: 0 } })?.pullNumber,
    ).toBeUndefined();
  });

  it("returns the event name alone when the payload does not say", () => {
    expect(parseTriggerText("issues", {})).toEqual({ eventName: "issues" });
    expect(parseTriggerText("issues", { issue: { author_association: "" } })).toEqual({
      eventName: "issues",
    });
    expect(parseTriggerText("issue_comment", "not an object")).toEqual({
      eventName: "issue_comment",
    });
  });

  it("names an event with no known carrier, so its association is unknown", () => {
    for (const name of ["release", "gollum", "workflow_run", "a_new_event"]) {
      expect(parseTriggerText(name, { release: { author_association: "OWNER" } })).toEqual({
        eventName: name,
      });
    }
  });

  it("returns nothing for an event with no outside-controlled text", () => {
    for (const name of [
      "push",
      "schedule",
      "workflow_dispatch",
      "repository_dispatch",
      "merge_group",
      undefined,
    ]) {
      expect(parseTriggerText(name, { issue: { author_association: "OWNER" } })).toBeUndefined();
    }
  });
});

describe("readTriggerText", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "iw-trigger-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the runner's event file", () => {
    const file = join(dir, "event.json");
    writeFileSync(
      file,
      JSON.stringify({ comment: { author_association: "OWNER", user: { login: "o" } } }),
    );
    expect(
      readTriggerText({ GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: file }),
    ).toEqual({
      eventName: "issue_comment",
      association: "OWNER",
      author: "o",
    });
  });

  it("names the event alone when its file is missing, empty or not JSON", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{");
    for (const path of [undefined, join(dir, "missing.json"), bad]) {
      expect(
        readTriggerText({
          GITHUB_EVENT_NAME: "issues",
          ...(path === undefined ? {} : { GITHUB_EVENT_PATH: path }),
        }),
      ).toEqual({ eventName: "issues" });
    }
  });

  it("is undefined for an event with no outside-controlled text, or none at all", () => {
    expect(readTriggerText({ GITHUB_EVENT_NAME: "schedule" })).toBeUndefined();
    expect(readTriggerText({})).toBeUndefined();
  });
});
