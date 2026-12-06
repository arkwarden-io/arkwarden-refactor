// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { githubCiContext } from "#app/host/github/context";

const BASE = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "arkwarden-io/example",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_API_URL: "https://api.github.com",
  GITHUB_RUN_ID: "991",
  GITHUB_RUN_ATTEMPT: "3",
  GITHUB_RUN_NUMBER: "57",
  GITHUB_SHA: "cccccccccccccccccccccccccccccccccccccccc",
  GITHUB_REF: "refs/pull/7/merge",
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_BASE_REF: "main",
  GITHUB_HEAD_REF: "fix/thing",
  GITHUB_ACTOR: "octocat",
  GITHUB_WORKSPACE: "/home/runner/work/example/example",
  RUNNER_TEMP: "/home/runner/work/_temp",
};

describe("githubCiContext", () => {
  it("reads a pull request run", () => {
    expect(githubCiContext(BASE)).toEqual({
      host: "github",
      serverUrl: "https://github.com",
      apiUrl: "https://api.github.com",
      repo: { owner: "arkwarden-io", name: "example", id: undefined },
      run: {
        id: "991",
        attempt: 3,
        number: "57",
        url: "https://github.com/arkwarden-io/example/actions/runs/991",
      },
      commit: { sha: BASE.GITHUB_SHA, ref: "refs/pull/7/merge" },
      event: { kind: "pull_request", name: "pull_request" },
      pullRequest: {
        number: 7,
        baseRef: "main",
        headRef: "fix/thing",
        headSha: undefined,
        isFork: undefined,
      },
      actor: "octocat",
      workspace: "/home/runner/work/example/example",
      tempDir: "/home/runner/work/_temp",
    });
  });

  it("reads a push with no pull request and defaults the URLs", () => {
    const ctx = githubCiContext({
      ...BASE,
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_BASE_REF: "",
      GITHUB_HEAD_REF: "",
      GITHUB_SERVER_URL: undefined,
      GITHUB_API_URL: undefined,
      GITHUB_RUN_ATTEMPT: undefined,
    });
    expect(ctx.event.kind).toBe("push");
    expect(ctx.pullRequest).toBeUndefined();
    expect(ctx.serverUrl).toBe("https://github.com");
    expect(ctx.apiUrl).toBe("https://api.github.com");
    expect(ctx.run.attempt).toBe(1);
  });

  it("keeps a GitHub Enterprise Server URL without the trailing slash", () => {
    const ctx = githubCiContext({
      ...BASE,
      GITHUB_SERVER_URL: "https://ghe.example/",
      GITHUB_API_URL: "https://ghe.example/api/v3/",
    });
    expect(ctx.serverUrl).toBe("https://ghe.example");
    expect(ctx.apiUrl).toBe("https://ghe.example/api/v3");
  });

  it("gives a comment event no pull request number", () => {
    const ctx = githubCiContext({
      ...BASE,
      GITHUB_EVENT_NAME: "issue_comment",
      GITHUB_REF: "refs/heads/main",
      GITHUB_BASE_REF: undefined,
      GITHUB_HEAD_REF: undefined,
    });
    expect(ctx.event.kind).toBe("comment");
    expect(ctx.pullRequest).toBeUndefined();
  });

  it("rejects a repository that is not owner/name", () => {
    expect(() => githubCiContext({ ...BASE, GITHUB_REPOSITORY: "example" })).toThrow(/owner\/name/);
    expect(() => githubCiContext({ ...BASE, GITHUB_REPOSITORY: "a/" })).toThrow(/owner\/name/);
  });

  it("names the variable that is missing", () => {
    expect(() => githubCiContext({ ...BASE, RUNNER_TEMP: undefined })).toThrow(/RUNNER_TEMP/);
  });
});
