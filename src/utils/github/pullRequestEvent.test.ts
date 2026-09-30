import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePullRequestEvent, readPullRequestEvent } from "#app/utils/github/pullRequestEvent";

const fixture = (name: string) =>
  join(import.meta.dirname, "__fixtures__", `pull_request.${name}.json`);
const load = (name: string): unknown => JSON.parse(readFileSync(fixture(name), "utf-8"));

describe("parsePullRequestEvent", () => {
  it("binds a same-repo PR to its number and records base and head", () => {
    const parsed = parsePullRequestEvent("pull_request", load("opened"));
    expect(parsed?.event).toMatchObject({
      trigger: "pull_request_opened",
      issue_number: 42,
      is_pr: true,
      title: "Add S3 access-log bucket",
      branch: "feature/s3-logs",
    });
    expect(parsed?.pr).toEqual({
      number: 42,
      action: "opened",
      draft: false,
      fork: false,
      baseSha: "2222222222222222222222222222222222222222",
      headSha: "1111111111111111111111111111111111111111",
      baseRef: "main",
    });
  });

  it("detects a fork PR by the head repository", () => {
    expect(parsePullRequestEvent("pull_request", load("fork"))?.pr.fork).toBe(true);
  });

  it("treats a deleted head repository as a fork", () => {
    const raw = load("opened") as { pull_request: { head: { repo: unknown } } };
    raw.pull_request.head.repo = null;
    expect(parsePullRequestEvent("pull_request", raw)?.pr.fork).toBe(true);
  });

  it("falls back to full_name when repository ids are absent", () => {
    const raw = load("opened") as {
      pull_request: {
        head: { repo: Record<string, unknown> };
        base: { repo: Record<string, unknown> };
      };
    };
    delete raw.pull_request.head.repo.id;
    delete raw.pull_request.base.repo.id;
    expect(parsePullRequestEvent("pull_request", raw)?.pr.fork).toBe(false);
    raw.pull_request.head.repo.full_name = "mallory/infra";
    expect(parsePullRequestEvent("pull_request", raw)?.pr.fork).toBe(true);
  });

  it("reads the draft flag", () => {
    expect(parsePullRequestEvent("pull_request", load("draft"))?.pr.draft).toBe(true);
  });

  it("carries a synchronize event's before SHA into the incremental-review trigger", () => {
    const parsed = parsePullRequestEvent("pull_request", load("synchronize"));
    expect(parsed?.event).toMatchObject({
      trigger: "pull_request_synchronize",
      before_sha: "3333333333333333333333333333333333333333",
    });
    expect(parsed?.pr.beforeSha).toBe("3333333333333333333333333333333333333333");
  });

  it("maps ready_for_review and reopened", () => {
    expect(parsePullRequestEvent("pull_request", load("ready_for_review"))?.event.trigger).toBe(
      "pull_request_ready_for_review",
    );
    const reopened = { ...(load("opened") as object), action: "reopened" };
    expect(parsePullRequestEvent("pull_request", reopened)?.event.trigger).toBe(
      "pull_request_opened",
    );
  });

  it("still binds the PR number on an action the review has no trigger for", () => {
    const parsed = parsePullRequestEvent("pull_request", load("labeled"));
    expect(parsed?.event).toMatchObject({ trigger: "unknown", issue_number: 42, is_pr: true });
  });

  it("ignores every other event, pull_request_target included", () => {
    expect(parsePullRequestEvent("pull_request_target", load("opened"))).toBeUndefined();
    expect(parsePullRequestEvent("push", load("opened"))).toBeUndefined();
    expect(parsePullRequestEvent(undefined, load("opened"))).toBeUndefined();
  });

  it("rejects a payload missing the PR number or either SHA", () => {
    expect(parsePullRequestEvent("pull_request", {})).toBeUndefined();
    expect(parsePullRequestEvent("pull_request", { number: 42 })).toBeUndefined();
    const noBase = load("opened") as { pull_request: { base: { sha?: string } } };
    delete noBase.pull_request.base.sha;
    expect(parsePullRequestEvent("pull_request", noBase)).toBeUndefined();
  });
});

describe("readPullRequestEvent", () => {
  it("reads the runner's event file", () => {
    const parsed = readPullRequestEvent({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: fixture("opened"),
    });
    expect(parsed?.pr.number).toBe(42);
  });

  it("returns undefined for a missing or unreadable file", () => {
    expect(readPullRequestEvent({ GITHUB_EVENT_NAME: "pull_request" })).toBeUndefined();
    expect(
      readPullRequestEvent({
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: join(import.meta.dirname, "does-not-exist.json"),
      }),
    ).toBeUndefined();
  });
});
