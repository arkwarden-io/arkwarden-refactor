import { describe, expect, it, vi } from "vitest";
import { noteReadFrom, noteReadRoot } from "#app/mcp/outsiderText";

type State = { untrustedTextReason?: string };

function makeRun(permissions: Record<string, string | Error>) {
  const getCollaboratorPermissionLevel = vi.fn(async ({ username }: { username: string }) => {
    const p = permissions[username];
    if (p === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
    if (p instanceof Error) throw p;
    return { data: { permission: p, role_name: p } };
  });
  const toolState: State = {};
  const run = {
    toolState,
    octokit: { rest: { repos: { getCollaboratorPermissionLevel } } },
    repo: { owner: "octo", name: "repo" },
  };
  return { run, toolState, getCollaboratorPermissionLevel };
}

describe("noteReadFrom", () => {
  it("marks the run for a COLLABORATOR whose repository permission is read", async () => {
    const { run, toolState, getCollaboratorPermissionLevel } = makeRun({ rita: "read" });
    await noteReadFrom(
      run,
      { login: "rita", association: "COLLABORATOR", type: "User" },
      "a comment",
    );
    expect(toolState.untrustedTextReason).toMatch(/written by @rita \(collaborator\)/);
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledWith({
      owner: "octo",
      repo: "repo",
      username: "rita",
    });
  });

  it("marks the run for an org MEMBER with only triage permission", async () => {
    const { run, toolState } = makeRun({ tom: "triage" });
    await noteReadFrom(run, { login: "tom", association: "MEMBER", type: "User" }, "a comment");
    expect(toolState.untrustedTextReason).toBeDefined();
  });

  it.each(["write", "maintain", "admin"])("trusts a %s collaborator", async (permission) => {
    const { run, toolState } = makeRun({ wes: permission });
    await noteReadFrom(run, { login: "wes", association: "COLLABORATOR", type: "User" }, "x");
    expect(toolState.untrustedTextReason).toBeUndefined();
  });

  it("treats a failed permission lookup as untrusted", async () => {
    const { run, toolState } = makeRun({ bob: new Error("boom") });
    await noteReadFrom(run, { login: "bob", association: "MEMBER", type: "User" }, "x");
    expect(toolState.untrustedTextReason).toBeDefined();
  });

  it("treats an author with no login as untrusted without a lookup", async () => {
    const { run, toolState, getCollaboratorPermissionLevel } = makeRun({});
    await noteReadFrom(run, { login: null }, "x");
    expect(toolState.untrustedTextReason).toMatch(/an unknown author/);
    expect(getCollaboratorPermissionLevel).not.toHaveBeenCalled();
  });

  it("looks each login up once per run", async () => {
    const { run, getCollaboratorPermissionLevel } = makeRun({ wes: "write", rita: "read" });
    for (let i = 0; i < 3; i++) {
      await noteReadFrom(run, { login: "wes", type: "User" }, "x");
      await noteReadFrom(run, { login: "rita", type: "User" }, "x");
    }
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(2);
  });

  it("does not look up the engine's own Bot accounts", async () => {
    const { run, toolState, getCollaboratorPermissionLevel } = makeRun({});
    await noteReadFrom(run, { login: "arkwarden[bot]", type: "Bot" }, "x");
    await noteReadFrom(run, { login: "github-actions[bot]", type: "Bot" }, "x");
    expect(toolState.untrustedTextReason).toBeUndefined();
    expect(getCollaboratorPermissionLevel).not.toHaveBeenCalled();
  });

  it("does not trust a Bot that is not the engine's own, even as a collaborator", async () => {
    const { run, toolState } = makeRun({ "dependabot[bot]": "read" });
    await noteReadFrom(run, { login: "dependabot[bot]", type: "Bot" }, "x");
    expect(toolState.untrustedTextReason).toBeDefined();
  });

  describe("an engine bot's comment on a thread", () => {
    const botComment = { login: "arkwarden[bot]", type: "Bot" };

    it("is judged by the thread's author: an outsider's thread marks the run", async () => {
      const { run, toolState } = makeRun({ rita: "read" });
      await noteReadFrom(run, botComment, "a comment", async () => ({
        login: "rita",
        type: "User",
      }));
      expect(toolState.untrustedTextReason).toMatch(/posted by @arkwarden\[bot\] on a thread/);
    });

    it("stays trusted on a thread a writer started", async () => {
      const { run, toolState } = makeRun({ wes: "write" });
      await noteReadFrom(run, botComment, "a comment", async () => ({
        login: "wes",
        type: "User",
      }));
      expect(toolState.untrustedTextReason).toBeUndefined();
    });

    it("stays trusted on a thread an engine bot started", async () => {
      const { run, toolState } = makeRun({});
      await noteReadFrom(run, botComment, "a comment", async () => ({
        login: "github-actions[bot]",
        type: "Bot",
      }));
      expect(toolState.untrustedTextReason).toBeUndefined();
    });

    it("marks the run when the thread has no known author or cannot be looked up", async () => {
      const a = makeRun({});
      await noteReadFrom(a.run, botComment, "a comment", async () => undefined);
      expect(a.toolState.untrustedTextReason).toBeDefined();
      const b = makeRun({});
      await noteReadFrom(b.run, botComment, "a comment", async () => {
        throw new Error("boom");
      });
      expect(b.toolState.untrustedTextReason).toBeDefined();
    });

    it("does not look the thread up for a comment by a person, or when the run is already marked", async () => {
      const { run, toolState } = makeRun({ wes: "write" });
      const thread = vi.fn(async () => ({ login: "wes", type: "User" }));
      await noteReadFrom(run, { login: "wes", type: "User" }, "a comment", thread);
      toolState.untrustedTextReason = "earlier";
      await noteReadFrom(run, botComment, "a comment", thread);
      expect(thread).not.toHaveBeenCalled();
      expect(toolState.untrustedTextReason).toBe("earlier");
    });
  });
});

describe("noteReadRoot", () => {
  const bot = { login: "arkwarden[bot]", type: "Bot" };

  function makeRootRun(
    permissions: Record<string, string>,
    issues: Record<number, { login: string; type: string } | Error>,
  ) {
    const base = makeRun(permissions);
    const get = vi.fn(async ({ issue_number }: { issue_number: number }) => {
      const found = issues[issue_number];
      if (found === undefined || found instanceof Error) throw found ?? new Error("Not Found");
      return { data: { user: found, author_association: "NONE" } };
    });
    const run = {
      ...base.run,
      octokit: { rest: { ...base.run.octokit.rest, issues: { get } } },
    };
    return { run, toolState: base.toolState, get };
  }

  it("marks the run when a bot's body links an outsider's issue without closing it", async () => {
    const { run, toolState } = makeRootRun(
      { rita: "read" },
      { 7: { login: "rita", type: "User" } },
    );
    await noteReadRoot(run, bot, "pull request #9", { number: 9, body: "Follow-up to #7." });
    expect(toolState.untrustedTextReason).toMatch(/written by @rita/);
  });

  it.each([
    "see Octo/Repo#7",
    "see GH-7",
    "see gh-7",
    "see https://github.com/Octo/Repo/issues/7",
    "see https://github.com/octo/repo/issues/7#issuecomment-1",
    "see https://github.com/octo/repo/pull/7/files",
    "see https://github.com/octo/repo/pulls/7?x=1",
  ])("follows the reference form in %s", async (body) => {
    const { run, toolState, get } = makeRootRun(
      { rita: "read" },
      { 7: { login: "rita", type: "User" } },
    );
    await noteReadRoot(run, bot, "issue #9", { number: 9, body });
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ issue_number: 7 }));
    expect(toolState.untrustedTextReason).toMatch(/written by @rita/);
  });

  // a number is followed whole, whatever its length
  it.each([
    "see #1234",
    "see GH-1234",
    "see Octo/Repo#1234",
    "see https://github.com/octo/repo/pull/1234",
  ])("follows every digit of the number in %s", async (body) => {
    const { run, toolState, get } = makeRootRun(
      { rita: "read" },
      { 1234: { login: "rita", type: "User" } },
    );
    await noteReadRoot(run, bot, "issue #9", { number: 9, body });
    expect(get.mock.calls.map(([params]) => params.issue_number)).toEqual([1234]);
    expect(toolState.untrustedTextReason).toMatch(/written by @rita/);
  });

  it.each([
    "see other/repo#7",
    "see https://github.com/other/repo/pull/7",
    "see https://github.com/other/repo/issues/7#issuecomment-1",
  ])("marks the run for a reference it cannot check: %s", async (body) => {
    const { run, toolState, get } = makeRootRun({}, {});
    await noteReadRoot(run, bot, "issue #9", { number: 9, body });
    expect(get).not.toHaveBeenCalled();
    expect(toolState.untrustedTextReason).toMatch(/cannot be checked/);
  });

  it("marks the run when a referenced item cannot be looked up", async () => {
    const { run, toolState } = makeRootRun({}, {});
    await noteReadRoot(run, bot, "pull request #9", { number: 9, body: "re #4" });
    expect(toolState.untrustedTextReason).toMatch(/unknown author/);
  });

  it("trusts references authored by a writer or an engine bot", async () => {
    const { run, toolState } = makeRootRun(
      { wes: "write" },
      {
        3: { login: "wes", type: "User" },
        4: { login: "github-actions[bot]", type: "Bot" },
      },
    );
    await noteReadRoot(run, bot, "pull request #9", { number: 9, body: "#3 #4" });
    expect(toolState.untrustedTextReason).toBeUndefined();
  });

  it("marks nothing, and looks nothing up, for a bot body with no references", async () => {
    const { run, toolState, get } = makeRootRun({}, {});
    await noteReadRoot(run, bot, "pull request #9", {
      number: 9,
      body: "Bumps a#b, colour #fff, and mentions itself as #9.",
    });
    await noteReadRoot(run, bot, "issue #10", { number: 10, body: null });
    expect(get).not.toHaveBeenCalled();
    expect(toolState.untrustedTextReason).toBeUndefined();
  });

  it("does not follow references in a person's body or once the run is marked", async () => {
    const a = makeRootRun({ wes: "write" }, {});
    await noteReadRoot(a.run, { login: "wes", type: "User" }, "issue #9", {
      number: 9,
      body: "#4",
    });
    expect(a.get).not.toHaveBeenCalled();
    const b = makeRootRun({}, {});
    b.toolState.untrustedTextReason = "earlier";
    await noteReadRoot(b.run, bot, "issue #9", { number: 9, body: "#4" });
    expect(b.get).not.toHaveBeenCalled();
  });

  it("looks at most the first ten references up, each once per run, and marks the run for more", async () => {
    const issues = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [i + 1, { login: "arkwarden[bot]", type: "Bot" }]),
    );
    const { run, toolState, get } = makeRootRun({}, issues);
    const body = Array.from({ length: 12 }, (_, i) => `#${i + 1}`).join(" ");
    await noteReadRoot(run, bot, "pull request #99", { number: 99, body });
    await noteReadRoot(run, bot, "pull request #99", { number: 99, body });
    expect(get).toHaveBeenCalledTimes(10);
    expect(toolState.untrustedTextReason).toMatch(/cannot be checked/);
  });

  it("does not mark ten trusted references", async () => {
    const issues = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [i + 1, { login: "arkwarden[bot]", type: "Bot" }]),
    );
    const { run, toolState } = makeRootRun({}, issues);
    const body = Array.from({ length: 10 }, (_, i) => `#${i + 1}`).join(" ");
    await noteReadRoot(run, bot, "pull request #99", { number: 99, body });
    expect(toolState.untrustedTextReason).toBeUndefined();
  });
});
