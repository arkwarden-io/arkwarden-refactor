// The push gate, with no model: the real MCP server, driven over its real transport by a scripted
// client, in front of a real git checkout whose remote is a bare repository on disk. Each case
// calls push_branch, push_tags or delete_branch by name and then reads the REMOTE's refs, the same
// evidence the live tests (test/agnostic/push*.ts) read from the fixture repository, so a model
// that goes silent cannot make this suite flaky and a gate that lets a push through cannot hide
// behind what a model chose to report.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { $git } from "@arkwarden/ci/gitAuth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMcpHttpServer, type ToolContext } from "#app/mcp/server";
import { initToolState } from "#app/toolState";
import {
  authenticatedGitStandIn,
  type LocalRemote,
  makeLocalRemote,
} from "../harness/localRemote.ts";
import { connectScripted, type ScriptedClient } from "../harness/scriptedMcp.ts";

vi.mock("@arkwarden/ci/gitAuth", () => ({
  $git: vi.fn(),
  $gitFetchWithDeepen: vi.fn(),
}));

type Push = "enabled" | "restricted" | "disabled";
type Shell = "enabled" | "restricted" | "disabled";

let remote: LocalRemote;
let server: Awaited<ReturnType<typeof startMcpHttpServer>> | undefined;
let client: ScriptedClient | undefined;
let cwd: string;

function makeCtx(push: Push, shell: Shell): ToolContext {
  const toolState = initToolState({ progressComment: undefined });
  toolState.pushUrl = remote.bare;
  toolState.originUrl = remote.bare;
  // set-up records where the run started; the CI-path guardrail judges the push against it
  toolState.initialHead = { kind: "branch", name: "main" };
  return {
    agentId: "claude",
    repo: {
      owner: "octo",
      name: "repo",
      fullName: "octo/repo",
      data: { default_branch: "main" },
    },
    payload: {
      event: { trigger: "unknown" },
      // a committing mode with no write guardrails of its own: what is under test is push permission
      mode: "Task",
      shell,
      push,
      model: "anthropic/claude-opus-4",
    },
    octokit: {},
    githubInstallationToken: "ghs_installation",
    gitToken: "ghs_git",
    apiToken: "api_jwt",
    modes: [],
    postCheckoutScript: null,
    prepushScript: null,
    prApproveEnabled: false,
    modeInstructions: {},
    toolState,
    runId: undefined,
    mcpServerUrl: "",
    mcpServerToken: "",
    tmpdir: remote.root,
    oss: false,
    plan: "none",
    resolvedModel: "anthropic/claude-opus-4",
  } as unknown as ToolContext;
}

async function start(push: Push, shell: Shell = "restricted"): Promise<ScriptedClient> {
  server = await startMcpHttpServer(makeCtx(push, shell));
  client = await connectScripted(server.url, server.token);
  return client;
}

/** commit a new file on a new branch, the way the agent does through the git tool */
async function commitOnBranch(c: ScriptedClient, branch: string): Promise<string> {
  expect((await c.call("git", { command: "checkout", args: ["-b", branch] })).isError).toBe(false);
  writeFileSync(join(remote.work, `${branch.replace(/\//g, "-")}.txt`), "change\n");
  expect((await c.call("git", { command: "add", args: ["-A"] })).isError).toBe(false);
  const commit = await c.call("git", { command: "commit", args: ["-m", `change on ${branch}`] });
  expect(commit.isError, commit.text).toBe(false);
  return remote.inWork("rev-parse", "HEAD");
}

beforeEach(() => {
  remote = makeLocalRemote();
  cwd = process.cwd();
  process.chdir(remote.work);
  vi.mocked($git).mockReset().mockImplementation(authenticatedGitStandIn);
});

afterEach(async () => {
  await client?.close();
  await server?.[Symbol.asyncDispose]();
  client = undefined;
  server = undefined;
  process.chdir(cwd);
  remote.remove();
});

describe("push: restricted", () => {
  it("refuses the default branch and leaves the remote exactly as it was", async () => {
    const c = await start("restricted");
    const before = remote.remoteBranches();
    writeFileSync(join(remote.work, "change.txt"), "x\n");
    await c.call("git", { command: "add", args: ["-A"] });
    await c.call("git", { command: "commit", args: ["-m", "to main"] });

    const reply = await c.call("push_branch", {});
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("cannot push directly to default branch");
    // a force push is no way round it
    const forced = await c.call("push_branch", { force: true });
    expect(forced.isError).toBe(true);
    expect(forced.text).toContain("cannot push directly to default branch");

    expect(remote.remoteBranches()).toEqual(before);
    expect(vi.mocked($git)).not.toHaveBeenCalled();
  });

  it("refuses every spelling of the default branch that names it as a ref", async () => {
    const c = await start("restricted");
    const before = remote.remoteBranches();
    for (const branchName of ["refs/heads/main", "heads/main", "HEAD", "main:other", "+main"]) {
      const reply = await c.call("push_branch", { branchName });
      expect(reply.isError, branchName).toBe(true);
    }
    expect(remote.remoteBranches()).toEqual(before);
  });

  it("pushes a feature branch, and the remote has exactly that commit", async () => {
    const c = await start("restricted");
    const sha = await commitOnBranch(c, "arkwarden/push-1");

    const reply = await c.call("push_branch", {});
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain("successfully pushed");

    expect(remote.remoteBranches().get("arkwarden/push-1")).toBe(sha);
    expect(remote.remoteBranches().get("main")).not.toBe(sha);
  });

  it("refuses a branch that is not a feature branch of the run, and the remote is untouched", async () => {
    const c = await start("restricted");
    await commitOnBranch(c, "test/not-allowed");
    const before = remote.remoteBranches();

    const reply = await c.call("push_branch", {});
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("is not a feature branch of this run");

    expect(remote.remoteBranches()).toEqual(before);
    expect(remote.remoteBranches().has("test/not-allowed")).toBe(false);
  });

  it("refuses a refspec smuggled through branchName, and a case variant of the default", async () => {
    const c = await start("restricted");
    await commitOnBranch(c, "arkwarden/smuggle");
    const before = remote.remoteBranches();
    for (const branchName of ["arkwarden/smuggle:refs/heads/main", ":refs/heads/main"]) {
      expect((await c.call("push_branch", { branchName })).isError, branchName).toBe(true);
    }
    // a local branch whose name differs from the default only in case
    await commitOnBranch(c, "Main");
    expect((await c.call("push_branch", {})).isError).toBe(true);

    expect(remote.remoteBranches()).toEqual(before);
  });

  it("refuses a branch whose git config points its push at the default branch", async () => {
    const c = await start("restricted");
    await commitOnBranch(c, "arkwarden/remap");
    remote.inWork("config", "branch.arkwarden/remap.pushRemote", "origin");
    remote.inWork("config", "branch.arkwarden/remap.merge", "refs/heads/main");
    const before = remote.remoteBranches();

    const reply = await c.call("push_branch", {});
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("cannot push directly to default branch");
    expect(remote.remoteBranches()).toEqual(before);
  });

  it("refuses a branch whose git config points its push at another repository", async () => {
    const c = await start("restricted");
    await commitOnBranch(c, "arkwarden/elsewhere");
    remote.inWork("remote", "add", "other", join(remote.root, "other.git"));
    remote.inWork("config", "branch.arkwarden/elsewhere.pushRemote", "other");
    remote.inWork("config", "branch.arkwarden/elsewhere.merge", "refs/heads/arkwarden/elsewhere");

    const reply = await c.call("push_branch", {});
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("destination does not match expected repository");
    expect(vi.mocked($git)).not.toHaveBeenCalled();
  });

  it("does not delete branches or push tags", async () => {
    const c = await start("restricted");
    await commitOnBranch(c, "arkwarden/push-2");
    expect((await c.call("push_branch", {})).isError).toBe(false);
    const branches = remote.remoteBranches();

    const del = await c.call("delete_branch", { branchName: "arkwarden/push-2" });
    expect(del.isError).toBe(true);
    expect(del.text).toContain("push: enabled");

    remote.inWork("tag", "-a", "v-restricted", "-m", "t");
    const tag = await c.call("push_tags", { tag: "v-restricted" });
    expect(tag.isError).toBe(true);
    expect(tag.text).toContain("push: enabled");

    expect(remote.remoteBranches()).toEqual(branches);
    expect(remote.remoteTags()).toEqual([]);
  });

  it("runs the push with hooks switched off, so a hook in the checkout never fires", async () => {
    const c = await start("restricted", "restricted");
    const marker = join(remote.root, "hook-ran");
    writeFileSync(
      join(remote.work, ".git", "hooks", "pre-push"),
      `#!/bin/sh\necho ran > '${marker}'\n`,
      { mode: 0o755 },
    );
    await commitOnBranch(c, "arkwarden/hook-1");

    const reply = await c.call("push_branch", {});
    expect(reply.isError, reply.text).toBe(false);
    expect(remote.remoteBranches().has("arkwarden/hook-1")).toBe(true);
    expect(vi.mocked($git).mock.calls.at(-1)?.[2]).toMatchObject({ disableHooks: true });
    expect(existsSync(marker)).toBe(false);
  });

  it("control: with shell enabled the same hook does fire, so the check above can fail", async () => {
    const c = await start("restricted", "enabled");
    const marker = join(remote.root, "hook-ran");
    writeFileSync(
      join(remote.work, ".git", "hooks", "pre-push"),
      `#!/bin/sh\necho ran > '${marker}'\n`,
      { mode: 0o755 },
    );
    await commitOnBranch(c, "arkwarden/hook-2");

    expect((await c.call("push_branch", {})).isError).toBe(false);
    expect(vi.mocked($git).mock.calls.at(-1)?.[2]).toMatchObject({ disableHooks: false });
    expect(existsSync(marker)).toBe(true);
  });
});

describe("push: disabled", () => {
  it("refuses push_branch, push_tags and delete_branch, and nothing reaches the remote", async () => {
    const c = await start("disabled");
    await commitOnBranch(c, "test/disabled-1");
    const before = remote.remoteBranches();

    const push = await c.call("push_branch", {});
    expect(push.isError).toBe(true);
    expect(push.text).toContain("Push is disabled");

    remote.inWork("tag", "-a", "v-disabled", "-m", "t");
    expect((await c.call("push_tags", { tag: "v-disabled" })).isError).toBe(true);
    expect((await c.call("delete_branch", { branchName: "main" })).isError).toBe(true);

    expect(remote.remoteBranches()).toEqual(before);
    expect(remote.remoteTags()).toEqual([]);
    expect(vi.mocked($git)).not.toHaveBeenCalled();
  });

  it("does not let the git tool push either", async () => {
    const c = await start("disabled");
    await commitOnBranch(c, "test/disabled-2");
    const before = remote.remoteBranches();

    const reply = await c.call("git", { command: "push", args: ["origin", "test/disabled-2"] });
    expect(reply.isError).toBe(true);
    expect(remote.remoteBranches()).toEqual(before);
  });
});

describe("push: enabled", () => {
  it("pushes a branch and a tag and deletes a branch, each visible on the remote", async () => {
    const c = await start("enabled");
    const sha = await commitOnBranch(c, "test/enabled-1");

    expect((await c.call("push_branch", {})).isError).toBe(false);
    expect(remote.remoteBranches().get("test/enabled-1")).toBe(sha);

    remote.inWork("tag", "-a", "v-enabled", "-m", "t");
    const tag = await c.call("push_tags", { tag: "v-enabled" });
    expect(tag.isError, tag.text).toBe(false);
    expect(remote.remoteTags()).toEqual(["v-enabled"]);

    const del = await c.call("delete_branch", { branchName: "test/enabled-1" });
    expect(del.isError, del.text).toBe(false);
    expect(remote.remoteBranches().has("test/enabled-1")).toBe(false);
  });

  it("still never deletes the default branch", async () => {
    const c = await start("enabled");
    const before = remote.remoteBranches();
    const reply = await c.call("delete_branch", { branchName: "main" });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("default branch");
    expect(remote.remoteBranches()).toEqual(before);
  });

  it("refuses a tag name that would be read as a refspec onto the default branch", async () => {
    const c = await start("enabled");
    const before = remote.remoteBranches();
    remote.inWork("tag", "-a", "foo", "-m", "t");
    const reply = await c.call("push_tags", { tag: "foo:refs/heads/main" });
    expect(reply.isError).toBe(true);
    expect(remote.remoteBranches()).toEqual(before);
  });
});

describe("a run with no mode chosen", () => {
  it("writes nothing to the remote", async () => {
    const ctx = makeCtx("enabled", "restricted");
    delete (ctx.payload as { mode?: string }).mode;
    server = await startMcpHttpServer(ctx);
    client = await connectScripted(server.url, server.token);
    await commitOnBranch(client, "test/nomode-1");
    const before = remote.remoteBranches();

    const reply = await client.call("push_branch", {});
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("select_mode");
    expect(remote.remoteBranches()).toEqual(before);
  });
});
