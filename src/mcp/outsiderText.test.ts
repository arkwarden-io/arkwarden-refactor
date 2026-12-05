import { describe, expect, it, vi } from "vitest";
import { noteReadFrom } from "#app/mcp/outsiderText";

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
