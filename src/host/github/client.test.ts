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
    },
    issues: { createComment: vi.fn(async () => ({ data: { id: 401 } })) },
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

  it("does not map review threads yet", async () => {
    const { client } = setup();
    await expect(client.listThreads(7)).rejects.toBeInstanceOf(HostUnsupportedError);
    await expect(client.replyToThread(7, 1, "x")).rejects.toBeInstanceOf(HostUnsupportedError);
    await expect(client.setThreadResolved(7, 1, true)).rejects.toBeInstanceOf(HostUnsupportedError);
  });
});
