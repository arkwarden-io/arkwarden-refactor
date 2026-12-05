import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lookupTriggererPermission } from "#app/utils/github/triggererPermission";

const repo = { owner: "o", name: "r" };

function octokitReturning(data: unknown) {
  const getCollaboratorPermissionLevel =
    data instanceof Error ? vi.fn().mockRejectedValue(data) : vi.fn().mockResolvedValue({ data });
  return {
    octokit: { rest: { repos: { getCollaboratorPermissionLevel } } } as never,
    getCollaboratorPermissionLevel,
  };
}

function commentEvent(association: string, eventName = "issue_comment") {
  const path = join(mkdtempSync(join(tmpdir(), "ih-trig-")), "event.json");
  writeFileSync(
    path,
    JSON.stringify({
      action: "created",
      issue: { number: 7, pull_request: {} },
      comment: {
        id: 1,
        body: "@arkwarden fix all",
        user: { login: "maya" },
        author_association: association,
      },
    }),
  );
  vi.stubEnv("GITHUB_EVENT_NAME", eventName);
  vi.stubEnv("GITHUB_EVENT_PATH", path);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("lookupTriggererPermission", () => {
  it.each(["MEMBER", "COLLABORATOR"])("asks the API for a %s's permission", async (association) => {
    commentEvent(association);
    const { octokit, getCollaboratorPermissionLevel } = octokitReturning({
      permission: "read",
      role_name: "read",
    });
    await expect(lookupTriggererPermission(octokit, repo)).resolves.toBe("read");
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      username: "maya",
    });
  });

  it.each(["OWNER", "CONTRIBUTOR", "NONE"])("makes no call for %s", async (association) => {
    commentEvent(association);
    const { octokit, getCollaboratorPermissionLevel } = octokitReturning({ permission: "admin" });
    await expect(lookupTriggererPermission(octokit, repo)).resolves.toBeUndefined();
    expect(getCollaboratorPermissionLevel).not.toHaveBeenCalled();
  });

  it("makes no call on a run with no comment or change behind it", async () => {
    vi.stubEnv("GITHUB_EVENT_NAME", "workflow_dispatch");
    const { octokit, getCollaboratorPermissionLevel } = octokitReturning({ permission: "admin" });
    await expect(lookupTriggererPermission(octokit, repo)).resolves.toBeUndefined();
    expect(getCollaboratorPermissionLevel).not.toHaveBeenCalled();
  });

  it("reads a custom role by the legacy permission it builds on", async () => {
    commentEvent("COLLABORATOR");
    const { octokit } = octokitReturning({ permission: "write", role_name: "release-manager" });
    await expect(lookupTriggererPermission(octokit, repo)).resolves.toBe("write");
  });

  it("fails closed when the lookup errors", async () => {
    commentEvent("MEMBER");
    const { octokit } = octokitReturning(new Error("Resource not accessible by integration"));
    await expect(lookupTriggererPermission(octokit, repo)).resolves.toBeUndefined();
  });
});
