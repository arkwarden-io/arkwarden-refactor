// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import {
  GitLabClient,
  type GitLabClientOptions,
  gitlabVisibility,
  inert,
} from "#app/host/gitlab/client";
import { AnchorNotInDiffError, HostApiError, StaleStatusError } from "#app/host/types";

/**
 * Responses are written to the shapes on the GitLab REST reference pages (Discussions, Merge
 * requests, Notes, Commits), read 2026-12-10, and hand-written shapes for edge cases. The responses
 * a live project returned are under "recorded from a live project" below.
 */

const PROJECT = "/api/v4/projects/4242";
const MR = `${PROJECT}/merge_requests/22`;

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  init: RequestInit;
}

type Reply = unknown | { status: number; body: string; headers?: Record<string, string> };

/** Successive replies to the same route: a JSON array reply is a list endpoint, not a sequence. */
class Seq {
  readonly replies: Reply[];
  constructor(...replies: Reply[]) {
    this.replies = replies;
  }
}

function fake(routes: Record<string, Reply>) {
  const calls: Call[] = [];
  const impl = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      init,
    });
    const key = `${method} ${url.pathname}`;
    const route = routes[key];
    if (route === undefined) return new Response(`no route ${key}`, { status: 599 });
    const reply = route instanceof Seq ? route.replies.shift() : route;
    if (typeof reply === "object" && reply !== null && "status" in reply && "body" in reply) {
      const r = reply as { status: number; body: string; headers?: Record<string, string> };
      return new Response(r.body, { status: r.status, headers: r.headers ?? {} });
    }
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as typeof fetch;
  return { calls, impl };
}

function client(routes: Record<string, Reply>, overrides: Partial<GitLabClientOptions> = {}) {
  const { calls, impl } = fake(routes);
  return {
    calls,
    client: new GitLabClient({
      apiUrl: "https://gitlab.com/api/v4",
      projectId: "4242",
      token: "glpat-secret",
      fetch: impl,
      sleep: async () => {},
      ...overrides,
    }),
  };
}

const DIFF_REFS = { base_sha: "b".repeat(40), start_sha: "c".repeat(40), head_sha: "d".repeat(40) };
const MR_BODY = {
  iid: 22,
  title: "Open the bucket",
  description: "text",
  state: "opened",
  draft: false,
  author: { username: "raisa" },
  source_branch: "feature",
  target_branch: "main",
  source_project_id: 4242,
  target_project_id: 4242,
  labels: ["arkwarden", "infra"],
  sha: "d".repeat(40),
  diff_refs: DIFF_REFS,
};

const DIFFS = [
  {
    old_path: "main.tf",
    new_path: "main.tf",
    new_file: false,
    renamed_file: false,
    deleted_file: false,
    // lines 1 and 2 unchanged, old line 3 removed, new lines 3 and 4 added, new line 5 unchanged
    diff: `@@ -1,4 +1,5 @@\n resource "a" "b" {\n   x = 1\n-  y = 2\n+  y = 3\n+  z = 4\n }\n\\ No newline at end of file\n`,
  },
  {
    old_path: "old.tf",
    new_path: "new.tf",
    new_file: false,
    renamed_file: true,
    deleted_file: false,
    diff: "",
  },
  { old_path: "gone.tf", new_path: "gone.tf", deleted_file: true, diff: "@@ -1 +0,0 @@\n-x\n" },
  { old_path: "n.tf", new_path: "n.tf", new_file: true, diff: "@@ -0,0 +1,2 @@\n+a\n+b\n" },
];

describe("GitLabClient construction", () => {
  const make = (apiUrl: string, token = "t", projectId = "1") =>
    new GitLabClient({ apiUrl, projectId, token });

  it("sends a credential to GitLab.com over https and nowhere else", () => {
    expect(() => make("https://gitlab.example.com/api/v4")).toThrow(/refusing/);
    expect(() => make("http://gitlab.com/api/v4")).toThrow(/refusing/);
    expect(() => make("https://gitlab.com.evil.example/api/v4")).toThrow(/refusing/);
    expect(() => make("https://gitlab.com/api/v4")).not.toThrow();
  });

  it("refuses an empty token and a project id that is not a number", () => {
    expect(() => make("https://gitlab.com/api/v4", "")).toThrow(/token is empty/);
    expect(() => make("https://gitlab.com/api/v4", "t", "a/b")).toThrow(/not a number/);
  });
});

describe("gitlabVisibility", () => {
  it("counts internal as public, on GitLab.com and self-managed alike", () => {
    expect(gitlabVisibility("internal")).toBe("public");
    expect(gitlabVisibility("public")).toBe("public");
    expect(gitlabVisibility("private")).toBe("private");
  });

  it("reads anything else as unknown", () => {
    for (const other of ["Private", "", "organization", null, undefined, true]) {
      expect(gitlabVisibility(other)).toBeUndefined();
    }
  });
});

describe("GitLabClient reads", () => {
  it("reads the project", async () => {
    const { client: c, calls } = client({
      [`GET ${PROJECT}`]: { default_branch: "trunk", visibility: "private" },
    });
    expect(await c.getRepository()).toEqual({ defaultBranch: "trunk", isPrivate: true });
    expect(calls[0]?.headers["PRIVATE-TOKEN"]).toBe("glpat-secret");
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it.each([
    ["private", true],
    ["internal", false],
    ["public", false],
    [undefined, false],
  ])("reads a project visibility of %s as private: %s", async (visibility, isPrivate) => {
    const { client: c } = client({ [`GET ${PROJECT}`]: { default_branch: "trunk", visibility } });
    expect((await c.getRepository()).isPrivate).toBe(isPrivate);
  });

  it("reads a merge request", async () => {
    const { client: c } = client({ [`GET ${MR}`]: MR_BODY });
    expect(await c.getPullRequest(22)).toEqual({
      number: 22,
      title: "Open the bucket",
      body: "text",
      state: "open",
      draft: false,
      author: "raisa",
      baseRef: "main",
      headRef: "feature",
      headSha: "d".repeat(40),
      isFork: false,
      labels: ["arkwarden", "infra"],
    });
  });

  it("maps states, forks and detailed labels", async () => {
    const { client: c } = client({
      [`GET ${MR}`]: new Seq(
        { ...MR_BODY, state: "merged", source_project_id: 9, labels: [{ name: "x" }] },
        { ...MR_BODY, state: "closed", draft: true },
        { ...MR_BODY, state: "locked", diff_refs: null },
      ),
    });
    const merged = await c.getPullRequest(22);
    expect(merged).toMatchObject({ state: "merged", isFork: true, labels: ["x"] });
    expect(await c.getPullRequest(22)).toMatchObject({ state: "closed", draft: true });
    expect(await c.getPullRequest(22)).toMatchObject({ state: "open", headSha: "d".repeat(40) });
  });

  it("lists changed files across pages", async () => {
    const { client: c, calls } = client({
      [`GET ${MR}/diffs`]: new Seq(
        { status: 200, body: JSON.stringify(DIFFS.slice(0, 2)), headers: { "x-next-page": "2" } },
        { status: 200, body: JSON.stringify(DIFFS.slice(2)), headers: { "x-next-page": "" } },
      ),
    });
    expect(await c.listChangedFiles(22)).toEqual([
      { path: "main.tf", status: "modified", previousPath: undefined },
      { path: "new.tf", status: "renamed", previousPath: "old.tf" },
      { path: "gone.tf", status: "removed", previousPath: undefined },
      { path: "n.tf", status: "added", previousPath: undefined },
    ]);
    expect(calls.map((x) => x.query)).toEqual([
      { per_page: "100", page: "1" },
      { per_page: "100", page: "2" },
    ]);
  });

  it("reads our own marked threads only when the token's user wrote them", async () => {
    const mine = `# Summary\n\n<!-- arkwarden:prop key=arkwarden.findingsGate value=31337 -->`;
    const { client: c, calls } = client({
      "GET /api/v4/user": { username: "arkwarden-bot" },
      [`GET ${MR}/discussions`]: [
        {
          id: "aaa",
          notes: [
            {
              id: 11,
              system: false,
              author: { username: "arkwarden-bot" },
              body: mine,
              resolvable: true,
              resolved: false,
            },
          ],
        },
        // somebody pasted our marker into their own comment
        {
          id: "bbb",
          notes: [
            {
              id: 12,
              system: false,
              author: { username: "mallory" },
              body: mine,
              resolvable: true,
              resolved: true,
            },
            {
              id: 13,
              system: false,
              author: { username: "raisa" },
              body: "reply",
              resolvable: true,
              resolved: true,
            },
          ],
        },
        // a line comment, and a system note that is skipped
        {
          id: "ccc",
          notes: [
            { id: 14, system: true, author: { username: "x" }, body: "added a label" },
            {
              id: 15,
              system: false,
              author: { username: "raisa" },
              body: "fix",
              resolvable: true,
              resolved: false,
              position: { new_path: "main.tf", new_line: 4 },
            },
          ],
        },
        { id: "ddd", notes: [{ id: 16, system: true, body: "merged" }] },
      ],
    });
    const threads = await c.listThreads(22);
    expect(threads.map((t) => [t.id, t.state, t.properties])).toEqual([
      [11, "open", { "arkwarden.findingsGate": "31337" }],
      [12, "resolved", {}],
      [15, "open", {}],
    ]);
    expect(threads[1]?.comments.map((x) => x.author)).toEqual(["mallory", "raisa"]);
    expect(threads[2]?.anchor).toEqual({ path: "main.tf", line: 4 });
    // the user is asked once
    expect(calls.filter((x) => x.path === "/api/v4/user")).toHaveLength(1);
  });
});

describe("GitLabClient writes", () => {
  it("creates a thread on the merge request with the marker in the body", async () => {
    const { client: c, calls } = client({
      [`POST ${MR}/discussions`]: { id: "d1d1", notes: [{ id: 301 }] },
      [`PUT ${MR}/discussions/d1d1`]: { id: "d1d1" },
    });
    const id = await c.createThread(22, {
      body: "# Summary",
      properties: { "arkwarden.findingsGate": "31337", "a-b": "x y" },
    });
    expect(id).toBe(301);
    expect(calls[0]?.body).toEqual({
      body: "# Summary\n\n<!-- arkwarden:prop key=arkwarden.findingsGate value=31337 -->\n<!-- arkwarden:prop key=a%2Db value=x%20y -->",
    });
    // the first note's id leads back to the discussion without another read
    await c.setThreadResolved(22, 301, true);
    expect(calls[1]).toMatchObject({ method: "PUT", query: { resolved: "true" } });
    expect(calls).toHaveLength(2);
  });

  it("anchors a thread on an added line with new_line only, from diff_refs", async () => {
    const { client: c, calls } = client({
      [`GET ${MR}`]: MR_BODY,
      [`GET ${MR}/diffs`]: DIFFS,
      [`POST ${MR}/discussions`]: { id: "x", notes: [{ id: 5 }] },
    });
    await c.createThread(22, { body: "b", anchor: { path: "main.tf", line: 4 } });
    const post = calls.find((x) => x.method === "POST");
    expect(post?.body).toEqual({
      body: "b",
      position: {
        position_type: "text",
        base_sha: "b".repeat(40),
        start_sha: "c".repeat(40),
        head_sha: "d".repeat(40),
        old_path: "main.tf",
        new_path: "main.tf",
        new_line: 4,
      },
    });
  });

  it("anchors an unchanged line with old_line and new_line, and a renamed file by both paths", async () => {
    const { client: c, calls } = client({
      [`GET ${MR}`]: MR_BODY,
      [`GET ${MR}/diffs`]: [
        ...DIFFS,
        {
          old_path: "a.tf",
          new_path: "b.tf",
          renamed_file: true,
          diff: "@@ -10,3 +20,3 @@\n a\n-b\n+c\n d\n",
        },
      ],
      [`POST ${MR}/discussions`]: new Seq(
        { id: "x", notes: [{ id: 5 }] },
        { id: "y", notes: [{ id: 6 }] },
      ),
    });
    await c.createThread(22, { body: "b", anchor: { path: "main.tf", line: 2 } });
    await c.createThread(22, { body: "b", anchor: { path: "b.tf", line: 22 } });
    const positions = calls
      .filter((x) => x.method === "POST")
      .map((x) => (x.body as { position: object }).position);
    expect(positions[0]).toMatchObject({
      new_line: 2,
      old_line: 2,
    });
    expect(positions[1]).toMatchObject({
      old_path: "a.tf",
      new_path: "b.tf",
      new_line: 22,
      old_line: 12,
    });
  });

  it("refuses an anchor that is not in the diff before sending anything", async () => {
    const { client: c, calls } = client({ [`GET ${MR}`]: MR_BODY, [`GET ${MR}/diffs`]: DIFFS });
    for (const anchor of [
      { path: "main.tf", line: 99 },
      { path: "main.tf", line: 3 + 5 },
      { path: "other.tf", line: 1 },
      { path: "new.tf", line: 1 },
    ]) {
      await expect(c.createThread(22, { body: "b", anchor })).rejects.toBeInstanceOf(
        AnchorNotInDiffError,
      );
    }
    expect(calls.some((x) => x.method === "POST")).toBe(false);
  });

  it("says when diff_refs is not there yet", async () => {
    const { client: c } = client({
      [`GET ${MR}`]: { ...MR_BODY, diff_refs: null },
      [`GET ${MR}/diffs`]: DIFFS,
    });
    await expect(
      c.createThread(22, { body: "b", anchor: { path: "main.tf", line: 4 } }),
    ).rejects.toThrow(/no diff_refs yet/);
  });

  it("replies to and resolves a thread it has not seen by reading the discussions", async () => {
    const { client: c, calls } = client({
      "GET /api/v4/user": { username: "bot" },
      [`GET ${MR}/discussions`]: [
        { id: "abc", notes: [{ id: 77, author: { username: "x" }, body: "t" }] },
      ],
      [`POST ${MR}/discussions/abc/notes`]: { id: 78 },
      [`PUT ${MR}/discussions/abc`]: { id: "abc" },
    });
    await c.replyToThread(22, 77, "thanks");
    await c.setThreadResolved(22, 77, false);
    expect(calls.map((x) => `${x.method} ${x.path}`)).toEqual([
      `GET ${MR}/discussions`,
      `POST ${MR}/discussions/abc/notes`,
      `PUT ${MR}/discussions/abc`,
    ]);
    expect(calls[1]?.body).toEqual({ body: "thanks" });
    expect(calls[2]?.query).toEqual({ resolved: "false" });
    await expect(c.replyToThread(22, 1, "x")).rejects.toThrow(/no thread 1/);
  });

  it("posts a commit status on the head commit", async () => {
    const { client: c, calls } = client({
      [`GET ${MR}`]: MR_BODY,
      [`POST ${PROJECT}/statuses/${"d".repeat(40)}`]: { id: 1 },
    });
    await c.setStatus(22, {
      name: "findings-gate",
      state: "error",
      description: "d",
      targetUrl: "https://gitlab.com/x/-/jobs/1",
    });
    expect(calls[1]?.body).toEqual({
      state: "failed",
      name: "arkwarden/findings-gate",
      description: "d",
      target_url: "https://gitlab.com/x/-/jobs/1",
    });
  });
});

describe("GitLabClient commit status on a given commit", () => {
  it("posts on the commit the verdict was reached on, when the merge request still has it", async () => {
    const { client: c, calls } = client({
      [`GET ${MR}`]: MR_BODY,
      [`POST ${PROJECT}/statuses/${"d".repeat(40)}`]: { id: 1 },
    });
    await c.setStatus(22, {
      name: "findings-gate",
      state: "success",
      description: "d",
      commitSha: "D".repeat(40),
    });
    expect(calls.at(-1)?.path).toBe(`${PROJECT}/statuses/${"d".repeat(40)}`);
  });

  it("refuses a commit the merge request no longer has, and posts nothing", async () => {
    const { client: c, calls } = client({ [`GET ${MR}`]: MR_BODY });
    await expect(
      c.setStatus(22, {
        name: "findings-gate",
        state: "success",
        description: "d",
        commitSha: "e".repeat(40),
      }),
    ).rejects.toBeInstanceOf(StaleStatusError);
    expect(calls.every((x) => x.method === "GET")).toBe(true);
  });
});

describe("GitLabClient errors and limits", () => {
  it("raises a HostApiError with the message and no credential", async () => {
    const { client: c } = client({
      [`GET ${MR}`]: { status: 403, body: JSON.stringify({ message: "403 Forbidden" }) },
      [`GET ${PROJECT}`]: { status: 401, body: JSON.stringify({ error: "invalid_token" }) },
      [`PUT ${MR}/discussions/x`]: { status: 400, body: JSON.stringify({ message: { a: ["b"] } }) },
    });
    const error = await c.getPullRequest(22).catch((e) => e);
    expect(error).toBeInstanceOf(HostApiError);
    expect(error).toMatchObject({ host: "gitlab", status: 403, method: "GET", path: MR });
    expect(error.message).toContain("403 Forbidden");
    expect(error.message).not.toContain("glpat-secret");
    await expect(c.getRepository()).rejects.toThrow(/invalid_token/);
  });

  it("retries a throttled request after Retry-After, then gives up", async () => {
    const slept: number[] = [];
    const throttled = { status: 429, body: "Retry later", headers: { "Retry-After": "7" } };
    const { client: c, calls } = client(
      { [`GET ${MR}`]: new Seq(throttled, throttled, MR_BODY) },
      { sleep: async (ms) => void slept.push(ms) },
    );
    expect((await c.getPullRequest(22)).number).toBe(22);
    expect(slept).toEqual([7000, 7000]);
    expect(calls).toHaveLength(3);

    const always = client({ [`GET ${MR}`]: new Seq(throttled, throttled, throttled, throttled) });
    await expect(always.client.getPullRequest(22)).rejects.toMatchObject({ status: 429 });
    expect(always.calls).toHaveLength(4);
  });

  it("does not take an HTML sign-in page for JSON", async () => {
    const { client: c } = client({ [`GET ${PROJECT}`]: { status: 200, body: "<html>sign in" } });
    await expect(c.getRepository()).rejects.toThrow(/not JSON/);
  });

  it("refuses an id that would reshape the route", async () => {
    const { client: c } = client({});
    await expect(c.getPullRequest(0)).rejects.toThrow(/not a valid id/);
    await expect(c.getPullRequest(1.5)).rejects.toThrow(/not a valid id/);
  });
});

describe("inert", () => {
  it("stops a line from running a GitLab quick action and an HTML comment from hiding the note", () => {
    const body = inert("finding\n/approve\n  /merge\nsee a/b\n<!-- hidden");
    expect(body).not.toMatch(/^\s*\//m);
    expect(body).toContain("​/approve");
    expect(body).toContain("see a/b");
    expect(body).not.toContain("<!--");
  });

  it("breaks the GitLab references that would link or mention from merge-request text", () => {
    const refs = [
      "@user",
      "@all",
      "#12",
      "GL-12",
      "!12",
      "$12",
      "&12",
      "~bug",
      '~"priority::high"',
      "%v1.2",
      '%"release candidate"',
      "*iteration:plan",
      "^alert#7",
      "ns/proj!12",
      "ns/proj>",
      "[issue:12]",
      "[work_item:12]",
      "[[Home]]",
    ];
    for (const ref of refs) {
      const out = inert(`see ${ref} here`);
      expect(out, ref).not.toBe(`see ${ref} here`);
      expect(out.replace(/\u200b/g, ""), ref).toBe(`see ${ref} here`);
    }
  });

  it("leaves ordinary text, URLs, anchors, strikethrough and entities alone", () => {
    const plain = [
      "50% of ~/.ssh and ~ 2 cost $ 5, a & b, x &lt;b> y, a=1&b=2",
      "[docs](https://example.com/a%20b~c?x=1&y=2#frag) and [top](#section)",
      "## Verdict",
    ].join("\n");
    expect(inert(plain)).toBe(plain);
  });

  it("breaks a label after a run of tildes, inside strikethrough or after an escaped tilde", () => {
    for (const ref of ["~~label", "~~~label", "x ~~label", "\\~~label~~", "~~old~~"]) {
      const out = inert(ref);
      expect(out, ref).not.toMatch(/~[\p{L}\p{N}_"]/u);
      expect(out.replace(/\u200b/g, ""), ref).toBe(ref);
    }
    expect(inert("~~old~~")).toBe("~~\u200bold~~");
    expect(inert("~~@user~~")).toBe("~~@\u200buser~~");
  });

  it("breaks references spelled with an HTML entity", () => {
    for (const ref of [
      "&#64;user",
      "&#x40;user",
      "&#X40;user",
      "&commat;user",
      "&#126;label",
      "&#x7E;label",
      "&num;12",
      "&excl;12",
      "&amp;12",
      "&AMP;12",
    ]) {
      const out = inert(`see ${ref} here`).replace(/\u200b/g, "");
      expect(out, ref).toBe(`see &amp;${ref.slice(1)} here`);
    }
  });

  it("neutralises a reference that follows a link terminator", () => {
    for (const text of [
      "https://x)@user",
      "https://x<b>~label",
      "(https://x)!12",
      "[a](https://x)#12",
      "https://x]%v1",
      'https://x"@user',
      "https://x'$12",
      "https://x`&12",
    ]) {
      const out = inert(text).replace(/\u200b/g, "");
      expect(inert(text), text).not.toBe(text);
      expect(out, text).toBe(text);
    }
    expect(inert("https://x/a%20b~c?q=1&r=2#frag")).toBe("https://x/a%20b~c?q=1&r=2#frag");
  });

  it("is stable when applied twice", () => {
    const once = inert("@user #1 !2 $3 &4 ~l %m GL-5");
    expect(inert(once)).toBe(once);
  });
});

/** Shaped from the "Create a merge request" example response (Merge requests API), read 2026-12-12. */
describe("writer", () => {
  const CREATED = {
    id: 1,
    iid: 7,
    project_id: 4242,
    title: "Draft: Open the bucket",
    source_branch: "arkwarden/fix-1",
    target_branch: "main",
    sha: "e".repeat(40),
    labels: ["needs-human"],
    draft: true,
    web_url: "https://gitlab.com/group/sub/project/-/merge_requests/7",
  };

  it("creates a merge request: draft as a title prefix, labels comma-separated, description inert", async () => {
    const { client: c, calls } = client({ [`POST ${PROJECT}/merge_requests`]: CREATED });
    const created = await c.createPullRequest({
      title: "Open the bucket",
      body: "Fixes it.\n/merge\n@owner",
      head: "arkwarden/fix-1",
      base: "main",
      draft: true,
      labels: ["needs-human", "infra"],
    });
    const body = calls[0]?.body as Record<string, string>;
    expect(body.source_branch).toBe("arkwarden/fix-1");
    expect(body.target_branch).toBe("main");
    expect(body.title).toBe("Draft: Open the bucket");
    expect(body.labels).toBe("needs-human,infra");
    // the quick action and the mention do nothing
    expect(body.description).toBe("Fixes it.\n​/merge\n@​owner");
    expect(calls[0]?.headers["PRIVATE-TOKEN"]).toBe("glpat-secret");
    expect(created).toEqual({
      number: 7,
      id: 1,
      url: "https://gitlab.com/group/sub/project/-/merge_requests/7",
      title: "Draft: Open the bucket",
      head: "arkwarden/fix-1",
      headSha: "e".repeat(40),
      base: "main",
      nodeId: undefined,
    });
  });

  it("leaves labels out when there are none, refuses a label with a comma, and drops a stray draft prefix", async () => {
    const { client: c, calls } = client({ [`POST ${PROJECT}/merge_requests`]: CREATED });
    await c.createPullRequest({
      title: "[Draft] t",
      body: "b",
      head: "h",
      base: "main",
      labels: [],
    });
    expect(calls[0]?.body).not.toHaveProperty("labels");
    expect(calls[0]?.body).toMatchObject({ title: "t" });
    await expect(
      c.createPullRequest({ title: "t", body: "b", head: "h", base: "main", labels: ["a,b"] }),
    ).rejects.toThrow(/comma/);
    expect(calls).toHaveLength(1);
  });

  it("updates description and state; a draft change rewrites the current title", async () => {
    const { client: c, calls } = client({
      [`PUT ${MR}`]: { iid: 22, web_url: "https://gitlab.com/g/p/-/merge_requests/22" },
      [`GET ${MR}`]: { ...MR_BODY, title: "Draft: Open the bucket" },
    });
    const result = await c.updatePullRequest(22, { body: "/close now", state: "closed" });
    expect(calls[0]?.body).toEqual({ description: "​/close now", state_event: "close" });
    expect(result).toEqual({ number: 22, url: "https://gitlab.com/g/p/-/merge_requests/22" });
    await c.updatePullRequest(22, { draft: false, state: "open" });
    expect(calls[1]?.method).toBe("GET");
    expect(calls[2]?.body).toEqual({ title: "Open the bucket", state_event: "reopen" });
    await c.updatePullRequest(22, { title: "New", draft: true });
    expect(calls[3]?.body).toEqual({ title: "Draft: New" });
  });

  it("a title-only update keeps the draft state the merge request has", async () => {
    const draft = client({
      [`PUT ${MR}`]: { iid: 22 },
      [`GET ${MR}`]: { ...MR_BODY, title: "Draft: Open the bucket" },
    });
    await draft.client.updatePullRequest(22, { title: "New" });
    expect(draft.calls.at(-1)?.body).toEqual({ title: "Draft: New" });
    const ready = client({
      [`PUT ${MR}`]: { iid: 22 },
      [`GET ${MR}`]: { ...MR_BODY, title: "Open the bucket" },
    });
    await ready.client.updatePullRequest(22, { title: "New" });
    expect(ready.calls.at(-1)?.body).toEqual({ title: "New" });
  });

  it("reads a merge request with a missing project id as a fork", async () => {
    const { client: c } = client({
      [`GET ${MR}`]: { ...MR_BODY, source_project_id: undefined, target_project_id: undefined },
    });
    await expect(c.getPullRequest(22)).resolves.toMatchObject({ isFork: true });
  });

  it("adds labels with add_labels and returns the labels the response lists", async () => {
    const { client: c, calls } = client({
      [`PUT ${MR}`]: { iid: 22, labels: ["bug", "needs-human"] },
    });
    await expect(c.addLabels(22, ["needs-human"])).resolves.toEqual(["bug", "needs-human"]);
    expect(calls[0]?.body).toEqual({ add_labels: "needs-human" });
    await expect(c.addLabels(22, [])).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("resolves a username to a user id and keeps the reviewers already set (reviewer_ids replaces)", async () => {
    const { client: c, calls } = client({
      "GET /api/v4/users": [{ id: 99, username: "octo" }],
      [`GET ${MR}`]: { ...MR_BODY, reviewers: [{ id: 5, username: "old" }] },
      [`PUT ${MR}`]: { iid: 22 },
    });
    await c.requestReviewers(22, ["@octo", "12"]);
    expect(calls[0]?.query).toEqual({ username: "octo" });
    expect(calls.at(-1)?.body).toEqual({ reviewer_ids: [5, 99, 12] });
  });

  it("writes nothing when every reviewer is already set", async () => {
    const { client: c, calls } = client({
      [`GET ${MR}`]: { ...MR_BODY, reviewers: [{ id: 12 }] },
    });
    await c.requestReviewers(22, ["12"]);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("refuses a username that matches no user, or several, before writing anything", async () => {
    for (const users of [[], [{ id: 1 }, { id: 2 }]]) {
      const { client: c, calls } = client({ "GET /api/v4/users": users });
      await expect(c.requestReviewers(22, ["ghost"])).rejects.toThrow(/exactly one/);
      expect(calls.some((call) => call.method === "PUT")).toBe(false);
    }
  });

  it("names the merge request head ref and builds a token-free push URL", () => {
    const { client: c } = client({});
    expect(c.capabilities).toMatchObject({ pullRequestHeadRef: true, reviewersByLogin: true });
    expect(c.fetchPullRequestRefspec(5, "pr-5")).toBe("+refs/merge-requests/5/head:pr-5");
    expect(c.fetchPullRequestRefspec(5)).toBe("refs/merge-requests/5/head");
    expect(() => c.fetchPullRequestRefspec(0)).toThrow(/not a valid id/);
    expect(c.pushUrl("group/sub/project")).toBe("https://gitlab.com/group/sub/project.git");
    for (const bad of ["project", "group/../x", "group/-x", "a//b", "a/b c"]) {
      expect(() => c.pushUrl(bad), bad).toThrow(/project path/);
    }
  });
});

/**
 * Responses recorded from a live GitLab.com project on 2026-12-12, scrubbed: the project id,
 * merge request iid, discussion, note and commit ids and user names are replaced, and fields the
 * client does not read are dropped. The token was a project access token, whose user is a bot
 * named `project_<id>_bot_<hash>`.
 */
describe("recorded from a live project", () => {
  const BOT = "project_4242_bot_0123456789abcdef0123456789abcdef";
  const HEAD = "2".repeat(40);

  it("reads a merge request just after it was opened: no diff_refs yet, a null description", async () => {
    const { client: c } = client({
      [`GET ${MR}`]: {
        iid: 22,
        title: "Add a public assets bucket",
        description: null,
        state: "opened",
        draft: false,
        author: { username: BOT },
        source_branch: "add-public-bucket",
        target_branch: "main",
        source_project_id: 4242,
        target_project_id: 4242,
        labels: [],
        sha: HEAD,
        diff_refs: null,
        detailed_merge_status: "preparing",
      },
    });
    expect(await c.getPullRequest(22)).toEqual({
      number: 22,
      title: "Add a public assets bucket",
      body: "",
      state: "open",
      draft: false,
      author: BOT,
      baseRef: "main",
      headRef: "add-public-bucket",
      headSha: HEAD,
      isFork: false,
      labels: [],
    });
  });

  it("lists the summary threads among the system notes a push and a resolve leave", async () => {
    const summary = (id: string, note: number, job: string, resolved: boolean) => ({
      id,
      individual_note: false,
      notes: [
        {
          id: note,
          type: "DiscussionNote",
          body: `> [!CAUTION]\n> 🚨 **9 critical/high concerns found** (20 open in total).\n\n<!-- arkwarden:prop key=arkwarden.findingsGate value=${job} -->`,
          author: { username: BOT },
          system: false,
          noteable_type: "MergeRequest",
          resolvable: true,
          resolved,
          resolved_by: resolved ? { username: BOT } : null,
        },
      ],
    });
    const system = (id: string, note: number, body: string) => ({
      id,
      individual_note: true,
      notes: [
        {
          id: note,
          type: null,
          body,
          author: { username: "owner" },
          system: true,
          noteable_type: "MergeRequest",
          resolvable: false,
        },
      ],
    });
    const { client: c } = client({
      [`GET ${MR}/discussions`]: [
        summary("a".repeat(40), 501, "1001", true),
        system(
          "b".repeat(40),
          502,
          `added 1 commit\n\n<ul><li>${HEAD.slice(0, 8)} - fix</li></ul>`,
        ),
        summary("c".repeat(40), 503, "1002", false),
        system("d".repeat(40), 504, "resolved all threads"),
      ],
      "GET /api/v4/user": { id: 7, username: BOT, bot: true },
    });
    const threads = await c.listThreads(22);
    expect(threads.map((t) => [t.id, t.state, t.properties])).toEqual([
      [501, "resolved", { "arkwarden.findingsGate": "1001" }],
      [503, "open", { "arkwarden.findingsGate": "1002" }],
    ]);
  });

  it("creates a thread and resolves it by the discussion id the create returned", async () => {
    const { client: c, calls } = client({
      [`POST ${MR}/discussions`]: {
        id: "e".repeat(40),
        individual_note: false,
        notes: [
          {
            id: 505,
            type: "DiscussionNote",
            body: "x",
            author: { username: BOT },
            system: false,
            resolvable: true,
            resolved: false,
          },
        ],
      },
      [`PUT ${MR}/discussions/${"e".repeat(40)}`]: { id: "e".repeat(40) },
    });
    const id = await c.createThread(22, { body: "x", properties: { k: "v" } });
    expect(id).toBe(505);
    await c.setThreadResolved(22, id, true);
    expect(calls.map((x) => `${x.method} ${x.path}`)).toEqual([
      `POST ${MR}/discussions`,
      `PUT ${MR}/discussions/${"e".repeat(40)}`,
    ]);
  });
});
