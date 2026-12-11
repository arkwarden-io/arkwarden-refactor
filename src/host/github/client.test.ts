// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import { GitHubClient } from "#app/host/github/client";
import { AnchorNotInDiffError, HostUnsupportedError } from "#app/host/types";
import type { OctokitWithPlugins } from "#app/utils/github/github";

const PULL = {
  number: 7,
  title: "Tighten the bucket",
  body: null,
  state: "open",
  merged: false,
  draft: false,
  user: { login: "octocat" },
  base: { ref: "main", repo: { full_name: "arkwarden-io/example" } },
  head: { ref: "fix/bucket", sha: "dddd", repo: { full_name: "arkwarden-io/example" } },
  labels: [{ name: "infra" }],
};

function setup(pull: Record<string, unknown> = PULL) {
  const rest = {
    repos: {
      get: vi.fn(async () => ({ data: { default_branch: "main", private: true } })),
      createCommitStatus: vi.fn(async () => ({})),
    },
    pulls: {
      get: vi.fn(async () => ({ data: pull })),
      listFiles: vi.fn(),
      createReviewComment: vi.fn(async () => ({ data: { id: 501 } })),
      create: vi.fn(async () => ({
        data: {
          number: 9,
          id: 9001,
          node_id: "PR_node",
          html_url: "https://github.com/arkwarden-io/example/pull/9",
          title: "A fix",
          head: { ref: "fix/a" },
          base: { ref: "main" },
        },
      })),
      update: vi.fn(async () => ({
        data: { number: 9, html_url: "https://github.com/arkwarden-io/example/pull/9" },
      })),
      requestReviewers: vi.fn(async () => ({})),
    },
    issues: {
      createComment: vi.fn(async () => ({ data: { id: 401 } })),
      addLabels: vi.fn(async () => ({ data: [{ name: "bug" }, { name: "infra" }] })),
    },
  };
  const paginate = vi.fn(async () => [
    { filename: "a.tf", status: "modified" },
    { filename: "b.tf", status: "renamed", previous_filename: "old.tf" },
    { filename: "c.tf", status: "added" },
    { filename: "d.tf", status: "removed" },
    { filename: "e.tf", status: "copied" },
    { filename: "f.tf", status: "changed" },
  ]);
  const octokit = { rest, paginate } as unknown as OctokitWithPlugins;
  return {
    rest,
    paginate,
    client: new GitHubClient(octokit, { owner: "arkwarden-io", name: "example" }),
  };
}

describe("GitHubClient", () => {
  it("declares what it maps", () => {
    expect(setup().client.capabilities).toEqual({
      threads: false,
      atomicReview: true,
      threadProperties: false,
      labels: true,
      resolveThreads: false,
      commitStatuses: true,
      prLabelsOnCreate: false,
      statusDescriptionMax: 140,
      reviewersByLogin: true,
      pullRequestHeadRef: true,
    });
  });

  it("reads the repository", async () => {
    const { client, rest } = setup();
    expect(await client.getRepository()).toEqual({ defaultBranch: "main", isPrivate: true });
    expect(rest.repos.get).toHaveBeenCalledWith({ owner: "arkwarden-io", repo: "example" });
  });

  it("maps a pull request", async () => {
    expect(await setup().client.getPullRequest(7)).toEqual({
      number: 7,
      title: "Tighten the bucket",
      body: "",
      state: "open",
      draft: false,
      author: "octocat",
      baseRef: "main",
      headRef: "fix/bucket",
      headSha: "dddd",
      isFork: false,
      labels: ["infra"],
    });
  });

  it("maps merged, closed and fork pull requests", async () => {
    const merged = await setup({ ...PULL, state: "closed", merged: true }).client.getPullRequest(7);
    expect(merged.state).toBe("merged");
    const closed = await setup({ ...PULL, state: "closed" }).client.getPullRequest(7);
    expect(closed.state).toBe("closed");
    const fork = await setup({
      ...PULL,
      head: { ...PULL.head, repo: { full_name: "someone/example" } },
    }).client.getPullRequest(7);
    expect(fork.isFork).toBe(true);
    const deleted = await setup({
      ...PULL,
      head: { ...PULL.head, repo: null },
    }).client.getPullRequest(7);
    expect(deleted.isFork).toBe(true);
  });

  it("lists the changed files through pagination", async () => {
    const { client, paginate, rest } = setup();
    expect(await client.listChangedFiles(7)).toEqual([
      { path: "a.tf", status: "modified", previousPath: undefined },
      { path: "b.tf", status: "renamed", previousPath: "old.tf" },
      { path: "c.tf", status: "added", previousPath: undefined },
      { path: "d.tf", status: "removed", previousPath: undefined },
      { path: "e.tf", status: "added", previousPath: undefined },
      { path: "f.tf", status: "modified", previousPath: undefined },
    ]);
    expect(paginate).toHaveBeenCalledWith(rest.pulls.listFiles, {
      owner: "arkwarden-io",
      repo: "example",
      pull_number: 7,
      per_page: 100,
    });
  });

  it("posts an unanchored thread as a conversation comment", async () => {
    const { client, rest } = setup();
    expect(await client.createThread(7, { body: "hello" })).toBe(401);
    expect(rest.issues.createComment).toHaveBeenCalledWith({
      owner: "arkwarden-io",
      repo: "example",
      issue_number: 7,
      body: "hello",
    });
  });

  it("posts an anchored thread as a review comment on the head commit", async () => {
    const { client, rest } = setup();
    expect(await client.createThread(7, { body: "hello", anchor: { path: "a.tf", line: 3 } })).toBe(
      501,
    );
    expect(rest.pulls.createReviewComment).toHaveBeenCalledWith({
      owner: "arkwarden-io",
      repo: "example",
      pull_number: 7,
      body: "hello",
      commit_id: "dddd",
      path: "a.tf",
      line: 3,
      side: "RIGHT",
    });
  });

  it("turns a 422 on an inline comment into AnchorNotInDiffError and passes other errors through", async () => {
    const { client, rest } = setup();
    rest.pulls.createReviewComment.mockRejectedValueOnce(
      Object.assign(new Error("Unprocessable"), { status: 422 }),
    );
    await expect(
      client.createThread(7, { body: "x", anchor: { path: "a.tf", line: 99 } }),
    ).rejects.toBeInstanceOf(AnchorNotInDiffError);
    rest.pulls.createReviewComment.mockRejectedValueOnce(
      Object.assign(new Error("boom"), { status: 500 }),
    );
    await expect(
      client.createThread(7, { body: "x", anchor: { path: "a.tf", line: 1 } }),
    ).rejects.toThrow("boom");
  });

  it("sets a commit status named arkwarden/<name> on the head commit, within the 140 character limit", async () => {
    const { client, rest } = setup();
    await client.setStatus(7, {
      name: "policy-gate",
      state: "failure",
      description: "x".repeat(300),
      targetUrl: "https://example.test/r",
    });
    const call = (
      rest.repos.createCommitStatus.mock.calls[0] as unknown as [Record<string, unknown>]
    )[0];
    expect(call).toMatchObject({
      sha: "dddd",
      state: "failure",
      context: "arkwarden/policy-gate",
      target_url: "https://example.test/r",
    });
    expect((call.description as string).length).toBe(140);
  });

  it("sets the status on the commit it is given and does not look the head up again", async () => {
    const { client, rest } = setup();
    await client.setStatus(7, {
      name: "plan-verdict",
      state: "success",
      description: "ok",
      commitSha: "cccc",
    });
    const call = (
      rest.repos.createCommitStatus.mock.calls[0] as unknown as [Record<string, unknown>]
    )[0];
    expect(call).toMatchObject({ sha: "cccc", context: "arkwarden/plan-verdict" });
    expect(rest.pulls.get).not.toHaveBeenCalled();
  });

  it("does not map review threads yet", async () => {
    const { client } = setup();
    await expect(client.listThreads(7)).rejects.toBeInstanceOf(HostUnsupportedError);
    await expect(client.replyToThread(7, 1, "x")).rejects.toBeInstanceOf(HostUnsupportedError);
    await expect(client.setThreadResolved(7, 1, true)).rejects.toBeInstanceOf(HostUnsupportedError);
  });

  describe("writer", () => {
    it("opens a pull request with the arguments Octokit takes and maps the answer", async () => {
      const { client, rest } = setup();
      const created = await client.createPullRequest({
        title: "A fix",
        body: "Body",
        head: "fix/a",
        base: "main",
      });
      expect(rest.pulls.create).toHaveBeenCalledWith({
        owner: "arkwarden-io",
        repo: "example",
        title: "A fix",
        body: "Body",
        head: "fix/a",
        base: "main",
        draft: false,
      });
      expect(created).toEqual({
        number: 9,
        id: 9001,
        url: "https://github.com/arkwarden-io/example/pull/9",
        title: "A fix",
        head: "fix/a",
        base: "main",
        nodeId: "PR_node",
      });
    });

    it("sends only the fields an update names", async () => {
      const { client, rest } = setup();
      await client.updatePullRequest(9, { body: "New" });
      expect(rest.pulls.update).toHaveBeenLastCalledWith({
        owner: "arkwarden-io",
        repo: "example",
        pull_number: 9,
        body: "New",
      });
      const result = await client.updatePullRequest(9, { state: "closed", draft: true });
      expect(rest.pulls.update).toHaveBeenLastCalledWith({
        owner: "arkwarden-io",
        repo: "example",
        pull_number: 9,
        state: "closed",
        draft: true,
      });
      expect(result).toEqual({ number: 9, url: "https://github.com/arkwarden-io/example/pull/9" });
    });

    it("adds labels through the issues API and returns the resulting names", async () => {
      const { client, rest } = setup();
      await expect(client.addLabels(9, ["bug", "infra"])).resolves.toEqual(["bug", "infra"]);
      expect(rest.issues.addLabels).toHaveBeenCalledWith({
        owner: "arkwarden-io",
        repo: "example",
        issue_number: 9,
        labels: ["bug", "infra"],
      });
    });

    it("requests reviewers by login", async () => {
      const { client, rest } = setup();
      await client.requestReviewers(9, ["octocat"]);
      expect(rest.pulls.requestReviewers).toHaveBeenCalledWith({
        owner: "arkwarden-io",
        repo: "example",
        pull_number: 9,
        reviewers: ["octocat"],
      });
    });

    it("names the pull request head ref and the fork's remote URL", () => {
      const { client } = setup();
      expect(client.fetchPullRequestRefspec(5, "pr-5")).toBe("+pull/5/head:pr-5");
      expect(client.fetchPullRequestRefspec(5)).toBe("pull/5/head");
      expect(client.pushUrl("fork/r")).toBe("https://github.com/fork/r.git");
    });

    it("derives the fork's remote URL from GITHUB_SERVER_URL on an Enterprise Server run", () => {
      vi.stubEnv("GITHUB_SERVER_URL", "https://ghe.example.com/");
      try {
        const { client } = setup();
        expect(client.pushUrl("fork/r")).toBe("https://ghe.example.com/fork/r.git");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("reports what it can do", () => {
      const { capabilities } = setup().client;
      expect(capabilities).toMatchObject({
        labels: true,
        commitStatuses: true,
        prLabelsOnCreate: false,
        statusDescriptionMax: 140,
        reviewersByLogin: true,
        pullRequestHeadRef: true,
      });
    });
  });
});
