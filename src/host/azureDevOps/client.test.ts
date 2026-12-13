// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { AzureDevOpsClient, type AzureDevOpsClientOptions } from "#app/host/azureDevOps/client";
import { retryWaitMs } from "#app/host/retry";
import {
  AnchorNotInDiffError,
  HostApiError,
  HostUnsupportedError,
  StaleStatusError,
} from "#app/host/types";

/**
 * Responses are the samples printed on the Microsoft Learn REST reference pages for API 7.1
 * (Pull Request Threads - Create, Pull Request Statuses - Create, Pull Request Iteration Changes -
 * Get), read 2026-12-06, and hand-written shapes for edge cases. The responses a live
 * organisation returned are under "recorded from a live organisation" below.
 */

const REPO = "3411ebc1-d5aa-464f-9615-0b527bc66719";
const REPO_PATH = `/fabrikam/proj/_apis/git/repositories/${REPO}`;
const PR = `${REPO_PATH}/pullRequests/22`;

interface Call {
  method: string;
  origin: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  init: RequestInit;
}

type Reply = unknown | { status: number; body: string; headers?: Record<string, string> };

function fake(routes: Record<string, Reply | Reply[]>) {
  const calls: Call[] = [];
  const impl = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const query = Object.fromEntries(url.searchParams);
    calls.push({
      method,
      origin: url.origin,
      path: url.pathname,
      query,
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      init,
    });
    const key = `${method} ${url.pathname}`;
    const route = routes[key];
    if (route === undefined) return new Response(`no route ${key}`, { status: 599 });
    const reply = Array.isArray(route) ? route.shift() : route;
    if (typeof reply === "object" && reply !== null && "status" in reply && "body" in reply) {
      const r = reply as { status: number; body: string; headers?: Record<string, string> };
      return new Response(r.body, { status: r.status, headers: r.headers ?? {} });
    }
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as typeof fetch;
  return { calls, impl };
}

function client(
  routes: Record<string, Reply | Reply[]>,
  overrides: Partial<AzureDevOpsClientOptions> = {},
) {
  const { calls, impl } = fake(routes);
  return {
    calls,
    client: new AzureDevOpsClient({
      baseUrl: "https://dev.azure.com/fabrikam",
      project: "proj",
      repositoryId: REPO,
      auth: { type: "bearer", token: "job-token" },
      fetch: impl,
      ...overrides,
    }),
  };
}

const ITERATIONS = { count: 2, value: [{ id: 1 }, { id: 2 }] };
const CHANGES = {
  changeEntries: [
    {
      changeTrackingId: 1,
      changeId: 1,
      item: { objectId: "e21e", path: "/new_feature.cpp" },
      changeType: "add",
    },
    {
      changeTrackingId: 2,
      changeId: 2,
      item: { objectId: "5ec0", path: "/new_feature.h" },
      changeType: "add",
    },
    {
      changeTrackingId: 3,
      changeId: 3,
      item: { path: "/docs", isFolder: true },
      changeType: "add",
    },
    { changeTrackingId: 4, changeId: 4, item: { path: "/main.tf" }, changeType: "edit" },
    {
      changeTrackingId: 5,
      changeId: 5,
      item: { path: "/b.tf" },
      originalPath: "/a.tf",
      changeType: "edit, rename",
    },
    { changeTrackingId: 6, changeId: 6, item: { path: "/gone.tf" }, changeType: "delete" },
  ],
};

describe("requests", () => {
  it("sends the bearer token, api-version 7.1 and no redirect following", async () => {
    const { client: c, calls } = client({
      [`GET ${REPO_PATH}`]: { defaultBranch: "refs/heads/main" },
    });
    await c.getRepository();
    expect(calls[0]?.headers.Authorization).toBe("Bearer job-token");
    expect(calls[0]?.query["api-version"]).toBe("7.1");
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it("sends a personal access token as Basic with an empty user", async () => {
    const { client: c, calls } = client(
      { [`GET ${REPO_PATH}`]: { defaultBranch: "refs/heads/main" } },
      { auth: { type: "pat", token: "pat" } },
    );
    await c.getRepository();
    expect(calls[0]?.headers.Authorization).toBe(`Basic ${Buffer.from(":pat").toString("base64")}`);
  });

  it("encodes a project name with a space", async () => {
    const { client: c, calls } = client(
      {
        [`GET /fabrikam/Fabrikam%20Fiber/_apis/git/repositories/${REPO}`]: {
          defaultBranch: "refs/heads/main",
        },
      },
      { project: "Fabrikam Fiber" },
    );
    await c.getRepository();
    expect(calls[0]?.path).toBe(`/fabrikam/Fabrikam%20Fiber/_apis/git/repositories/${REPO}`);
  });

  it("refuses to send a credential to any other host, or over http, or with no token", () => {
    const make =
      (baseUrl: string, token = "t") =>
      () =>
        new AzureDevOpsClient({
          baseUrl,
          project: "p",
          repositoryId: "r",
          auth: { type: "bearer", token },
        });
    expect(make("https://evil.example/fabrikam")).toThrow(/refusing/);
    expect(make("https://dev.azure.com.evil.example/fabrikam")).toThrow(/refusing/);
    expect(make("http://dev.azure.com/fabrikam")).toThrow(/refusing/);
    expect(make("https://dev.azure.com/fabrikam", "")).toThrow(/empty/);
    expect(make("https://dev.azure.com/fabrikam")).not.toThrow();
    expect(make("https://fabrikam.visualstudio.com")).not.toThrow();
  });

  it("rejects a pull request number that is not a positive integer", async () => {
    const { client: c } = client({});
    await expect(c.getPullRequest(0)).rejects.toThrow(/not a valid id/);
    await expect(c.getPullRequest(1.5)).rejects.toThrow(/not a valid id/);
    await expect(c.getPullRequest(Number.NaN)).rejects.toThrow(/not a valid id/);
  });
});

describe("errors", () => {
  it("raises a HostApiError with the service message and no credential", async () => {
    const { client: c } = client({
      [`GET ${PR}`]: {
        status: 403,
        body: JSON.stringify({ message: "TF401027: You need the GenericContribute permission." }),
      },
    });
    const error = await c.getPullRequest(22).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostApiError);
    const api = error as HostApiError;
    expect(api.status).toBe(403);
    expect(api.message).toContain("TF401027");
    expect(api.message).not.toContain("job-token");
    expect(api.path).toBe(PR);
  });

  it("raises on an HTML sign-in page served with a 200", async () => {
    const { client: c } = client({ [`GET ${PR}`]: { status: 200, body: "<html>Sign in</html>" } });
    await expect(c.getPullRequest(22)).rejects.toThrow(/not JSON/);
  });
});

describe("getPullRequest and getRepository", () => {
  it("maps an active pull request from a branch of the same repository", async () => {
    const { client: c } = client({
      [`GET ${PR}`]: {
        pullRequestId: 22,
        status: "active",
        isDraft: true,
        title: "Add feature",
        description: "Adds it",
        createdBy: { displayName: "Normal Paulk", uniqueName: "fabrikamfiber16@hotmail.com" },
        sourceRefName: "refs/heads/users/raisa/new-feature",
        targetRefName: "refs/heads/main",
        lastMergeSourceCommit: { commitId: "bbbb" },
        labels: [{ id: "1", name: "infra" }, { name: "" }],
      },
    });
    expect(await c.getPullRequest(22)).toEqual({
      number: 22,
      title: "Add feature",
      body: "Adds it",
      state: "open",
      draft: true,
      author: "fabrikamfiber16@hotmail.com",
      baseRef: "main",
      headRef: "users/raisa/new-feature",
      headSha: "bbbb",
      isFork: false,
      labels: ["infra"],
    });
  });

  it("maps completed to merged, abandoned to closed and a forkSource to a fork", async () => {
    const base = {
      pullRequestId: 22,
      title: "t",
      sourceRefName: "refs/heads/a",
      targetRefName: "refs/heads/main",
    };
    const { client: c } = client({
      [`GET ${PR}`]: [
        { ...base, status: "completed" },
        { ...base, status: "abandoned", forkSource: { repository: { id: "x" } } },
      ],
    });
    expect((await c.getPullRequest(22)).state).toBe("merged");
    const second = await c.getPullRequest(22);
    expect(second.state).toBe("closed");
    expect(second.isFork).toBe(true);
  });

  it("returns the default branch without refs/heads and the project's visibility", async () => {
    const { client: c } = client({
      [`GET ${REPO_PATH}`]: {
        id: REPO,
        defaultBranch: "refs/heads/main",
        project: { visibility: "private" },
      },
    });
    expect(await c.getRepository()).toEqual({ defaultBranch: "main", isPrivate: true });
  });

  it.each([
    ["public", false],
    ["organization", true],
    [undefined, false],
  ])("reads a project visibility of %s as private: %s", async (visibility, isPrivate) => {
    const { client: c } = client({
      [`GET ${REPO_PATH}`]: { id: REPO, defaultBranch: "refs/heads/main", project: { visibility } },
    });
    expect((await c.getRepository()).isPrivate).toBe(isPrivate);
  });
});

describe("listChangedFiles", () => {
  it("reads the latest iteration and maps change types, skipping folders", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: ITERATIONS,
      [`GET ${PR}/iterations/2/changes`]: CHANGES,
    });
    expect(await c.listChangedFiles(22)).toEqual([
      { path: "new_feature.cpp", status: "added", previousPath: undefined },
      { path: "new_feature.h", status: "added", previousPath: undefined },
      { path: "main.tf", status: "modified", previousPath: undefined },
      { path: "b.tf", status: "renamed", previousPath: "a.tf" },
      { path: "gone.tf", status: "removed", previousPath: undefined },
    ]);
    expect(calls[1]?.query).toMatchObject({ $top: "2000", $skip: "0" });
  });

  it("follows nextSkip until it is zero", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: ITERATIONS,
      [`GET ${PR}/iterations/2/changes`]: [
        {
          changeEntries: [{ changeTrackingId: 1, item: { path: "/a.tf" }, changeType: "add" }],
          nextSkip: 1,
          nextTop: 1,
        },
        {
          changeEntries: [{ changeTrackingId: 2, item: { path: "/b.tf" }, changeType: "add" }],
          nextSkip: 0,
          nextTop: 0,
        },
      ],
    });
    expect((await c.listChangedFiles(22)).map((f) => f.path)).toEqual(["a.tf", "b.tf"]);
    expect(
      calls.filter((call) => call.path.endsWith("/changes")).map((call) => call.query.$skip),
    ).toEqual(["0", "1"]);
  });

  it("returns nothing for a pull request with no iteration", async () => {
    const { client: c } = client({ [`GET ${PR}/iterations`]: { count: 0, value: [] } });
    expect(await c.listChangedFiles(22)).toEqual([]);
  });

  it("reads the iteration list once per pull request", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: ITERATIONS,
      [`GET ${PR}/iterations/2/changes`]: CHANGES,
    });
    await c.listChangedFiles(22);
    await c.listChangedFiles(22);
    expect(calls).toHaveLength(2);
  });

  it("does not remember a failed read", async () => {
    const { client: c } = client({
      [`GET ${PR}/iterations`]: [{ status: 503, body: "busy" }, ITERATIONS],
      [`GET ${PR}/iterations/2/changes`]: CHANGES,
    });
    await expect(c.listChangedFiles(22)).rejects.toBeInstanceOf(HostApiError);
    expect(await c.listChangedFiles(22)).toHaveLength(5);
  });
});

describe("listThreads", () => {
  it("maps state, anchor, comments and string properties; skips deleted and system items", async () => {
    const { client: c } = client({
      [`GET ${PR}/threads`]: {
        count: 4,
        value: [
          {
            id: 148,
            status: "active",
            threadContext: { filePath: "/new_feature.cpp", rightFileStart: { line: 5, offset: 1 } },
            properties: {
              "arkwarden.finding": { $type: "System.String", $value: "AWS-S3-001" },
              "arkwarden.round": { $type: "System.Int32", $value: 2 },
              "Microsoft.TeamFoundation.Discussion.SupportsMarkdown": {
                $type: "System.Int32",
                $value: 1,
              },
            },
            comments: [
              {
                id: 1,
                parentCommentId: 0,
                content: "Should we add a comment?",
                commentType: "text",
                author: { uniqueName: "bot@x" },
              },
              {
                id: 2,
                parentCommentId: 1,
                content: "deleted",
                commentType: "text",
                isDeleted: true,
              },
              {
                id: 3,
                parentCommentId: 1,
                content: "reply",
                commentType: "text",
                author: { displayName: "Normal Paulk" },
              },
            ],
          },
          {
            id: 149,
            status: "fixed",
            comments: [
              { id: 1, content: "done", commentType: "text", author: { uniqueName: "u" } },
            ],
          },
          {
            id: 150,
            status: "closed",
            isDeleted: true,
            comments: [{ id: 1, content: "x", commentType: "text" }],
          },
          {
            id: 151,
            status: "active",
            comments: [{ id: 1, content: "Policy updated", commentType: "system" }],
          },
        ],
      },
    });
    expect(await c.listThreads(22)).toEqual([
      {
        id: 148,
        state: "open",
        anchor: { path: "new_feature.cpp", line: 5 },
        comments: [
          { id: 1, author: "bot@x", body: "Should we add a comment?" },
          { id: 3, author: "Normal Paulk", body: "reply" },
        ],
        properties: {
          "arkwarden.finding": "AWS-S3-001",
          "arkwarden.round": "2",
          "Microsoft.TeamFoundation.Discussion.SupportsMarkdown": "1",
        },
      },
      {
        id: 149,
        state: "resolved",
        anchor: undefined,
        comments: [{ id: 1, author: "u", body: "done" }],
        properties: {},
      },
    ]);
  });
});

describe("createThread", () => {
  it("posts a thread on the pull request as a whole (sample: Comment on the pull request)", async () => {
    const { client: c, calls } = client({
      [`POST ${PR}/threads`]: {
        id: 147,
        status: "active",
        threadContext: null,
        comments: [{ id: 1 }],
      },
    });
    expect(await c.createThread(22, { body: "This new feature looks good!" })).toBe(147);
    expect(calls[0]?.body).toEqual({
      comments: [{ parentCommentId: 0, content: "This new feature looks good!", commentType: 1 }],
      status: 1,
    });
  });

  it("anchors a thread on a changed file with the iteration and change tracking id (sample: Comment on a specific file)", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: ITERATIONS,
      [`GET ${PR}/iterations/2/changes`]: CHANGES,
      [`POST ${PR}/threads`]: { id: 148, status: "active" },
    });
    const id = await c.createThread(22, {
      body: "Should we add a comment about what this value means?",
      anchor: { path: "new_feature.cpp", line: 5 },
      properties: { "arkwarden.finding": "AWS-S3-001" },
    });
    expect(id).toBe(148);
    expect(calls[2]?.body).toEqual({
      comments: [
        {
          parentCommentId: 0,
          content: "Should we add a comment about what this value means?",
          commentType: 1,
        },
      ],
      status: 1,
      properties: { "arkwarden.finding": { $type: "System.String", $value: "AWS-S3-001" } },
      threadContext: {
        filePath: "/new_feature.cpp",
        rightFileStart: { line: 5, offset: 1 },
        rightFileEnd: { line: 5, offset: 1 },
      },
      pullRequestThreadContext: {
        changeTrackingId: 1,
        iterationContext: { firstComparingIteration: 2, secondComparingIteration: 2 },
      },
    });
  });

  it("refuses an anchor on a file the pull request does not change", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: ITERATIONS,
      [`GET ${PR}/iterations/2/changes`]: CHANGES,
    });
    await expect(
      c.createThread(22, { body: "x", anchor: { path: "untouched.tf", line: 1 } }),
    ).rejects.toBeInstanceOf(AnchorNotInDiffError);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });
});

describe("replies, resolution and status", () => {
  it("replies to the first comment of a thread", async () => {
    const { client: c, calls } = client({ [`POST ${PR}/threads/148/comments`]: { id: 2 } });
    await c.replyToThread(22, 148, "Fixed in the next push.");
    expect(calls[0]?.body).toEqual({
      content: "Fixed in the next push.",
      parentCommentId: 1,
      commentType: 1,
    });
  });

  it("resolves a thread as fixed and reopens it as active", async () => {
    const { client: c, calls } = client({ [`PATCH ${PR}/threads/148`]: { id: 148 } });
    await c.setThreadResolved(22, 148, true);
    await c.setThreadResolved(22, 148, false);
    expect(calls.map((call) => call.body)).toEqual([{ status: 2 }, { status: 1 }]);
    expect(calls[0]?.method).toBe("PATCH");
  });

  it("posts a status under the arkwarden genre (sample: On pull request)", async () => {
    const { client: c, calls } = client({ [`POST ${PR}/statuses`]: { id: 1, state: "succeeded" } });
    await c.setStatus(22, {
      name: "policy-gate",
      state: "success",
      description: "No blocking findings",
      targetUrl: "http://fabrikam-fiber-inc.com/CI/builds/1",
    });
    await c.setStatus(22, {
      name: "policy-gate",
      state: "failure",
      description: "2 blocking findings",
    });
    await c.setStatus(22, { name: "policy-gate", state: "pending", description: "Scanning" });
    await c.setStatus(22, { name: "policy-gate", state: "error", description: "Scan failed" });
    expect(calls[0]?.body).toEqual({
      state: "succeeded",
      description: "No blocking findings",
      context: { name: "policy-gate", genre: "arkwarden" },
      targetUrl: "http://fabrikam-fiber-inc.com/CI/builds/1",
    });
    expect(calls.slice(1).map((call) => (call.body as { state: string }).state)).toEqual([
      "failed",
      "pending",
      "error",
    ]);
    expect(calls[1]?.body).not.toHaveProperty("targetUrl");
  });

  it("posts the status on the iteration whose source commit was evaluated", async () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: {
        count: 2,
        value: [
          { id: 1, sourceRefCommit: { commitId: A } },
          { id: 2, sourceRefCommit: { commitId: B } },
        ],
      },
      [`POST ${PR}/statuses`]: { id: 1 },
    });
    await c.setStatus(22, {
      name: "findings-gate",
      state: "success",
      description: "clean",
      commitSha: A.toUpperCase(),
    });
    expect(calls.at(-1)?.body).toMatchObject({ iterationId: 1, state: "succeeded" });
  });

  it("cuts a description to the 2048 characters the service accepts", async () => {
    const { client: c, calls } = client({ [`POST ${PR}/statuses`]: { id: 1 } });
    await c.setStatus(22, {
      name: "findings-gate",
      state: "failure",
      description: "x".repeat(5000),
    });
    expect(calls[0]?.body).toMatchObject({ description: "x".repeat(2048) });
  });

  it("refuses to post a status for a commit the pull request no longer has", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: {
        count: 1,
        value: [{ id: 1, sourceRefCommit: { commitId: "b".repeat(40) } }],
      },
    });
    await expect(
      c.setStatus(22, {
        name: "findings-gate",
        state: "success",
        description: "clean",
        commitSha: "a".repeat(40),
      }),
    ).rejects.toBeInstanceOf(StaleStatusError);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });
});

describe("writer", () => {
  const REVIEWER = "d6245f20-2af8-44f4-9451-8107cb2767db";
  const CREATED = {
    pullRequestId: 22,
    status: "active",
    title: "A new feature",
    sourceRefName: "refs/heads/npaulk/my_work",
    targetRefName: "refs/heads/new_feature",
    repository: { id: REPO, name: "Fabrikam Repo", project: { name: "proj" } },
    lastMergeSourceCommit: { commitId: "b60280bc6e62e2f880f1b63c1e24987664d3bda3" },
  };

  it("creates a pull request with refs, draft flag and labels (Pull Requests - Create)", async () => {
    const { client: c, calls } = client({ [`POST ${REPO_PATH}/pullrequests`]: CREATED });
    const created = await c.createPullRequest({
      title: "A new feature",
      body: "Adding a new feature",
      head: "npaulk/my_work",
      base: "new_feature",
      draft: true,
      labels: ["needs-human"],
    });
    expect(calls[0]?.query["api-version"]).toBe("7.1");
    expect(calls[0]?.body).toEqual({
      sourceRefName: "refs/heads/npaulk/my_work",
      targetRefName: "refs/heads/new_feature",
      title: "A new feature",
      description: "Adding a new feature",
      isDraft: true,
      labels: [{ name: "needs-human" }],
    });
    expect(created).toEqual({
      number: 22,
      id: 22,
      url: "https://dev.azure.com/fabrikam/proj/_git/Fabrikam%20Repo/pullrequest/22",
      title: "A new feature",
      head: "npaulk/my_work",
      base: "new_feature",
      headSha: "b60280bc6e62e2f880f1b63c1e24987664d3bda3",
      nodeId: undefined,
    });
  });

  it("leaves labels out of the create call when there are none", async () => {
    const { client: c, calls } = client({ [`POST ${REPO_PATH}/pullrequests`]: CREATED });
    await c.createPullRequest({ title: "t", body: "b", head: "h", base: "main", labels: [] });
    expect(calls[0]?.body).not.toHaveProperty("labels");
  });

  it("updates title, description, state and draft; closing is abandoning", async () => {
    const { client: c, calls } = client({ [`PATCH ${PR}`]: CREATED });
    const result = await c.updatePullRequest(22, { body: "New text" });
    expect(calls[0]?.body).toEqual({ description: "New text" });
    expect(result.url).toBe(
      "https://dev.azure.com/fabrikam/proj/_git/Fabrikam%20Repo/pullrequest/22",
    );
    await c.updatePullRequest(22, { title: "T", state: "closed", draft: false });
    expect(calls[1]?.body).toEqual({ title: "T", status: "abandoned", isDraft: false });
    await c.updatePullRequest(22, { state: "open" });
    expect(calls[2]?.body).toEqual({ status: "active" });
  });

  it("adds labels one call each and returns the names the host reports (Pull Request Labels - Create)", async () => {
    const { client: c, calls } = client({
      [`POST ${PR}/labels`]: [
        { id: "a", name: "bug", active: true },
        { id: "b", name: "infra" },
      ],
    });
    await expect(c.addLabels(22, ["bug", "infra"])).resolves.toEqual(["bug", "infra"]);
    expect(calls.map((call) => call.body)).toEqual([{ name: "bug" }, { name: "infra" }]);
  });

  it("adds reviewers by identity id in one call (Pull Request Reviewers - Create)", async () => {
    const { client: c, calls } = client({ [`POST ${PR}/reviewers`]: [{ id: REVIEWER, vote: 0 }] });
    await c.requestReviewers(22, [REVIEWER]);
    expect(calls[0]?.body).toEqual([{ id: REVIEWER }]);
  });

  // Identity shaped from the "By Email" sample on Identities - Read Identities (API 7.1).
  const IDENTITY = {
    id: "81fa6389-0872-6fdd-a451-7ba7880f566a",
    descriptor:
      "Microsoft.IdentityModel.Claims.ClaimsIdentity;7a394543-62fd-4274-a7d2-8fac775942b6\\jtseng@vscsi.us",
    providerDisplayName: "Jia-hao Tseng",
    isActive: true,
  };
  const IDENTITIES = "GET /fabrikam/_apis/identities";

  it("resolves a reviewer by email on the identity service, then adds the id (Identities - Read Identities)", async () => {
    const { client: c, calls } = client({
      [IDENTITIES]: { count: 1, value: [IDENTITY] },
      [`POST ${PR}/reviewers`]: [{ id: IDENTITY.id, vote: 0 }],
    });
    await c.requestReviewers(22, ["jtseng@vscsi.us", REVIEWER]);
    expect(calls[0]?.origin).toBe("https://vssps.dev.azure.com");
    expect(calls[0]?.query).toEqual({
      searchFilter: "General",
      filterValue: "jtseng@vscsi.us",
      queryMembership: "None",
      "api-version": "7.1",
    });
    expect(calls[0]?.headers.Authorization).toBe("Bearer job-token");
    expect(calls[1]?.origin).toBe("https://dev.azure.com");
    expect(calls[1]?.body).toEqual([{ id: IDENTITY.id }, { id: REVIEWER }]);
  });

  it("looks a descriptor up as a descriptor", async () => {
    const { client: c, calls } = client({
      [IDENTITIES]: { count: 1, value: [IDENTITY] },
      [`POST ${PR}/reviewers`]: [{ id: IDENTITY.id }],
    });
    await c.requestReviewers(22, [IDENTITY.descriptor]);
    expect(calls[0]?.query).toMatchObject({ descriptors: IDENTITY.descriptor });
    expect(calls[0]?.query).not.toHaveProperty("searchFilter");
  });

  it("resolves on the organisation of a visualstudio.com collection", async () => {
    const { client: c, calls } = client(
      {
        [IDENTITIES]: { value: [IDENTITY] },
        [`POST /proj/_apis/git/repositories/${REPO}/pullRequests/22/reviewers`]: [{}],
      },
      { baseUrl: "https://fabrikam.visualstudio.com" },
    );
    await c.requestReviewers(22, ["jtseng"]);
    expect(calls[0]?.origin).toBe("https://vssps.dev.azure.com");
    expect(calls[0]?.path).toBe("/fabrikam/_apis/identities");
  });

  it("refuses a reviewer that matches no identity, or several, before posting anything", async () => {
    for (const value of [
      [],
      [IDENTITY, { ...IDENTITY, id: REVIEWER }],
      [{ ...IDENTITY, isActive: false }],
    ]) {
      const { client: c, calls } = client({ [IDENTITIES]: { value } });
      await expect(c.requestReviewers(22, ["Jia-hao"])).rejects.toThrow(/exactly one/);
      expect(calls.some((call) => call.method === "POST")).toBe(false);
    }
  });

  it("refuses an empty reviewer and an invalid pull request number without a request", async () => {
    const { client: c, calls } = client({});
    await expect(c.requestReviewers(22, ["  "])).rejects.toThrow(/empty reviewer/);
    await expect(c.requestReviewers(0, [REVIEWER])).rejects.toThrow(/not a valid id/);
    expect(calls).toHaveLength(0);
  });

  it("builds the clone URL of a repository and refuses a malformed name", () => {
    const { client: c } = client({});
    expect(c.pushUrl("proj/My Repo")).toBe("https://dev.azure.com/fabrikam/proj/_git/My%20Repo");
    expect(() => c.pushUrl("just-a-name")).toThrow(/<project>\/<name>/);
    expect(() => c.pushUrl("a/b/c")).toThrow(/<project>\/<name>/);
  });

  it("reports what it cannot do through capabilities, and refuses the head ref if asked anyway", () => {
    const { client: c } = client({});
    expect(c.capabilities).toMatchObject({
      labels: true,
      resolveThreads: true,
      commitStatuses: false,
      prLabelsOnCreate: true,
      statusDescriptionMax: 2048,
      reviewersByLogin: true,
      pullRequestHeadRef: false,
    });
    expect(() => c.fetchPullRequestRefspec(22, "pr-22")).toThrow(HostUnsupportedError);
  });
});

/**
 * Responses recorded from a live Azure DevOps Services organisation on 2026-12-12, scrubbed:
 * organisation, project, user names, emails, identity and project ids are replaced, `_links`,
 * avatar URLs and fields the client does not read are dropped. Commit ids are the fixture
 * repository's own. Builds ran from a Build validation policy, and the Status check policy
 * named the project Build Service as the authorised identity.
 */
describe("recorded from a live organisation", () => {
  const SOURCE = "1e627147d040185f992728e8d3dd18a33e522071";
  const MERGE = "57497477acea50c3fdbfacf3db032a568807aebb";
  const TARGET = "5c0f4a9a8acd81eaae12271782f4a307b621d5f0";
  const USER = {
    displayName: "Jamal Hartnett",
    id: "00000000-0000-0000-0000-00000000aaaa",
    uniqueName: "jamal@example.com",
  };
  const BUILD_SERVICE = {
    displayName: "proj Build Service (fabrikam)",
    id: "00000000-0000-0000-0000-00000000bbbb",
    // the job identity has no unique name
    uniqueName: "",
  };

  const LIVE_PR = {
    repository: {
      id: REPO,
      name: "proj",
      project: { id: "00000000-0000-0000-0000-00000000cccc", name: "proj", visibility: "private" },
    },
    pullRequestId: 22,
    codeReviewId: 22,
    status: "active",
    createdBy: USER,
    creationDate: "2026-12-12T19:01:39.1005704Z",
    title: "pass-readme",
    description: "",
    sourceRefName: "refs/heads/pass-readme",
    targetRefName: "refs/heads/main",
    mergeStatus: "succeeded",
    isDraft: false,
    mergeId: "00000000-0000-0000-0000-00000000dddd",
    lastMergeSourceCommit: { commitId: SOURCE },
    lastMergeTargetCommit: { commitId: TARGET },
    lastMergeCommit: {
      commitId: MERGE,
      comment: "Merge pull request 22 from pass-readme into main",
    },
    reviewers: [],
    supportsIterations: true,
  };

  const LIVE_ITERATIONS = {
    value: [
      {
        id: 1,
        description: "docs: harmless README change",
        author: USER,
        sourceRefCommit: { commitId: "18e02ec402353dc0919e554641bdc532cd19ce95" },
        targetRefCommit: { commitId: TARGET },
        commonRefCommit: { commitId: TARGET },
        hasMoreCommits: false,
        reason: "push",
      },
      {
        id: 2,
        description: "pipeline: arkwarden 0.2.0, CI=true",
        author: USER,
        sourceRefCommit: { commitId: "5cb1a0bee71dd0fc49796e590b4411931e9cc09e" },
        targetRefCommit: { commitId: TARGET },
        commonRefCommit: { commitId: TARGET },
        hasMoreCommits: false,
        reason: "push",
      },
      {
        id: 3,
        description: "pipeline: --trust-tree",
        author: USER,
        sourceRefCommit: { commitId: SOURCE },
        targetRefCommit: { commitId: TARGET },
        commonRefCommit: { commitId: TARGET },
        hasMoreCommits: false,
        reason: "push",
      },
    ],
    count: 3,
  };

  it("takes the head sha from lastMergeSourceCommit, not the synthetic merge commit the build checks out", async () => {
    const { client: c } = client({ [`GET ${PR}`]: LIVE_PR });
    const pr = await c.getPullRequest(22);
    expect(pr).toMatchObject({
      number: 22,
      state: "open",
      draft: false,
      author: "jamal@example.com",
      baseRef: "main",
      headRef: "pass-readme",
      headSha: SOURCE,
      isFork: false,
      labels: [],
    });
    expect(pr.headSha).not.toBe(MERGE);
  });

  it("reads one page of changes when the response carries no nextSkip", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: {
        value: [
          { id: 1, sourceRefCommit: { commitId: "8fa8e3f61d6f1ed048c4f247ee72005383fdece3" } },
        ],
        count: 1,
      },
      [`GET ${PR}/iterations/1/changes`]: {
        changeEntries: [
          {
            changeTrackingId: 1,
            changeId: 1,
            item: {
              objectId: "3A1FA4F0646FBA40421562C6F5BDF3B584852ED9",
              originalObjectId: "F3F0908F8653842087F2196C9AF996AB36CE1A94",
              path: "/azure-pipelines.yml",
            },
            changeType: "edit",
          },
          {
            changeTrackingId: 2,
            changeId: 2,
            item: { objectId: "191D1AB92A686D985B77E75AD475F3637AD0C796", path: "/infra/bad.tf" },
            changeType: "add",
          },
        ],
      },
    });
    await expect(c.listChangedFiles(22)).resolves.toEqual([
      { path: "azure-pipelines.yml", status: "modified", previousPath: undefined },
      { path: "infra/bad.tf", status: "added", previousPath: undefined },
    ]);
    expect(calls.filter((call) => call.path.endsWith("/changes"))).toHaveLength(1);
  });

  it("skips the service's ref-update threads and keeps the summary threads with their property", async () => {
    const refUpdate = (id: number, commit: string) => ({
      pullRequestThreadContext: null,
      id,
      comments: [
        {
          id: 1,
          parentCommentId: 0,
          author: {
            displayName: "Microsoft.VisualStudio.Services.TFS",
            id: "00000002-0000-8888-8000-000000000000",
            uniqueName: "",
          },
          content: "The reference refs/heads/pass-readme was updated.",
          commentType: "system",
          usersLiked: [],
        },
      ],
      // a ref-update thread has no status
      threadContext: null,
      properties: {
        CodeReviewRefName: { $type: "System.String", $value: "refs/heads/pass-readme" },
        CodeReviewRefNewCommits: { $type: "System.String", $value: commit },
        CodeReviewRefNewCommitsCount: { $type: "System.Int32", $value: 1 },
        CodeReviewThreadType: { $type: "System.String", $value: "RefUpdate" },
      },
      isDeleted: false,
    });
    const summary = (id: number, status: string, run: string) => ({
      pullRequestThreadContext: null,
      id,
      comments: [
        {
          id: 1,
          parentCommentId: 0,
          author: BUILD_SERVICE,
          content: "> [!WARNING]\n> ⚠️ **1 concern found** — none critical/high.",
          commentType: "text",
          usersLiked: [],
        },
      ],
      status,
      threadContext: null,
      properties: { "arkwarden.findingsGate": { $type: "System.String", $value: run } },
      identities: null,
      isDeleted: false,
    });
    const { client: c } = client({
      [`GET ${PR}/threads`]: {
        value: [
          refUpdate(5, "5cb1a0bee71dd0fc49796e590b4411931e9cc09e"),
          summary(6, "fixed", "4"),
          refUpdate(7, SOURCE),
          summary(8, "active", "5"),
        ],
        count: 4,
      },
    });
    const threads = await c.listThreads(22);
    expect(threads.map((t) => [t.id, t.state, t.properties["arkwarden.findingsGate"]])).toEqual([
      [6, "resolved", "4"],
      [8, "open", "5"],
    ]);
    expect(threads[0]?.comments[0]?.author).toBe("proj Build Service (fabrikam)");
    expect(threads[0]?.anchor).toBeUndefined();
  });

  it("returns the id of a created thread; the service adds its own property to an anchored one", async () => {
    const { client: c } = client({
      [`GET ${PR}/iterations`]: {
        value: [
          { id: 1, sourceRefCommit: { commitId: "8fa8e3f61d6f1ed048c4f247ee72005383fdece3" } },
        ],
        count: 1,
      },
      [`GET ${PR}/iterations/1/changes`]: {
        changeEntries: [
          { changeTrackingId: 2, changeId: 2, item: { path: "/infra/bad.tf" }, changeType: "add" },
        ],
      },
      [`POST ${PR}/threads`]: {
        pullRequestThreadContext: {
          iterationContext: { firstComparingIteration: 1, secondComparingIteration: 1 },
          changeTrackingId: 2,
        },
        id: 2,
        comments: [
          {
            id: 1,
            parentCommentId: 0,
            author: USER,
            content: "anchored probe",
            commentType: "text",
          },
        ],
        status: "active",
        threadContext: {
          filePath: "/infra/bad.tf",
          rightFileStart: { line: 1, offset: 1 },
          rightFileEnd: { line: 1, offset: 1 },
        },
        properties: {
          "Microsoft.TeamFoundation.Discussion.UniqueID": {
            $type: "System.String",
            $value: "4162305d29774c4bb1369252f6f6c880",
          },
        },
        isDeleted: false,
      },
    });
    await expect(
      c.createThread(22, { body: "anchored probe", anchor: { path: "infra/bad.tf", line: 1 } }),
    ).resolves.toBe(2);
  });

  it("posts the status on the iteration of the scanned commit (the third of three)", async () => {
    const { client: c, calls } = client({
      [`GET ${PR}/iterations`]: LIVE_ITERATIONS,
      [`POST ${PR}/statuses`]: {
        iterationId: 3,
        id: 9,
        state: "succeeded",
        description: "arkwarden: advisory — 1 open concern",
        context: { name: "findings-gate", genre: "arkwarden" },
        createdBy: BUILD_SERVICE,
        targetUrl: "https://fabrikam.visualstudio.com/proj/_build/results?buildId=5",
      },
    });
    await c.setStatus(22, {
      name: "findings-gate",
      state: "success",
      description: "arkwarden: advisory — 1 open concern",
      targetUrl: "https://fabrikam.visualstudio.com/proj/_build/results?buildId=5",
      commitSha: SOURCE,
    });
    expect(calls.at(-1)?.body).toEqual({
      state: "succeeded",
      description: "arkwarden: advisory — 1 open concern",
      context: { name: "findings-gate", genre: "arkwarden" },
      targetUrl: "https://fabrikam.visualstudio.com/proj/_build/results?buildId=5",
      iterationId: 3,
    });
  });

  it("surfaces the status policy's refusals and the description limit as HostApiErrors", async () => {
    const rejected = (message: string, typeKey: string, status: number) => ({
      status,
      body: JSON.stringify({
        $id: "1",
        innerException: null,
        message,
        typeName: `Microsoft.TeamFoundation.Git.Server.${typeKey}, Microsoft.TeamFoundation.Git.Server`,
        typeKey,
        errorCode: 0,
        eventId: 3000,
      }),
    });
    const { client: c } = client({
      [`POST ${PR}/statuses`]: [
        // posted with no iterationId while the Status check policy is on
        rejected(
          "Pull request status rejected by status policy. Policy configuration requires status to be posted on iteration",
          "GitPullRequestStatusRejectedByPolicyException",
          403,
        ),
        // posted by an identity other than the policy's authorised one
        rejected(
          "Pull request status rejected by status policy. Status Author should match status policy configuration settings",
          "GitPullRequestStatusRejectedByPolicyException",
          403,
        ),
      ],
    });
    const post = () =>
      c.setStatus(22, { name: "findings-gate", state: "success", description: "clean" });
    await expect(post()).rejects.toThrow(/requires status to be posted on iteration/);
    await expect(post()).rejects.toThrow(/Status Author should match/);
  });
});

describe("throttling", () => {
  const throttled = (headers: Record<string, string> = {}, status = 429) => ({
    status,
    body: "slow down",
    headers,
  });

  it("waits for Retry-After and tries again", async () => {
    const waits: number[] = [];
    const { client: c, calls } = client(
      {
        [`GET ${REPO_PATH}`]: [
          throttled({ "Retry-After": "2" }),
          { defaultBranch: "refs/heads/main" },
        ],
      },
      { sleep: async (ms) => void waits.push(ms) },
    );
    expect((await c.getRepository()).defaultBranch).toBe("main");
    expect(waits).toEqual([2000]);
    expect(calls).toHaveLength(2);
  });

  it("gives up after three retries with the last error", async () => {
    const waits: number[] = [];
    const { client: c, calls } = client(
      { [`GET ${REPO_PATH}`]: [throttled(), throttled(), throttled(), throttled()] },
      { sleep: async (ms) => void waits.push(ms) },
    );
    await expect(c.getRepository()).rejects.toMatchObject({ status: 429 });
    expect(waits).toEqual([5000, 5000, 5000]);
    expect(calls).toHaveLength(4);
  });

  it("does not retry a wait longer than a minute, or a 503 that names no wait", async () => {
    const sleep = async () => {
      throw new Error("must not wait");
    };
    const long = client({ [`GET ${REPO_PATH}`]: [throttled({ "Retry-After": "600" })] }, { sleep });
    await expect(long.client.getRepository()).rejects.toMatchObject({ status: 429 });
    const busy = client({ [`GET ${REPO_PATH}`]: [throttled({}, 503)] }, { sleep });
    await expect(busy.client.getRepository()).rejects.toMatchObject({ status: 503 });
  });

  it("reads Retry-After as seconds or as an HTTP date", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    const at = (headers: Record<string, string>, status = 429) =>
      retryWaitMs(new Response("", { status, headers }), now);
    expect(at({ "Retry-After": "3" })).toBe(3000);
    expect(at({ "Retry-After": "Sun, 06 Dec 2026 12:00:10 GMT" })).toBe(10_000);
    expect(at({ "Retry-After": "Sun, 06 Dec 2026 11:00:00 GMT" })).toBe(0);
    expect(at({ "Retry-After": "soon" })).toBe(5000);
    expect(at({ "Retry-After": "4" }, 503)).toBe(4000);
    expect(at({}, 503)).toBeUndefined();
    expect(at({ "Retry-After": "1" }, 500)).toBeUndefined();
  });
});
