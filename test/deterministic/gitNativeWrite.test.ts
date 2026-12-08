// The git MCP tool runs in the action's own process, outside the shell sandbox, so a git option
// that makes git write a file (`--output`, `format-patch -o`, `archive -o`) would write wherever
// the model points it, past the read-only bind on `.git` and every write gate. Outside
// `shell: enabled` the tool refuses those options. This drives the real server with a scripted
// client and reads the directory the writes would land in: no model, so no flake, and the answer
// is the file system's, not the model's account of it.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMcpHttpServer, type ToolContext } from "#app/mcp/server";
import { initToolState } from "#app/toolState";
import { type LocalRemote, makeLocalRemote } from "../harness/localRemote.ts";
import { connectScripted, type ScriptedClient } from "../harness/scriptedMcp.ts";

type Shell = "enabled" | "restricted" | "disabled";

let remote: LocalRemote;
let server: Awaited<ReturnType<typeof startMcpHttpServer>> | undefined;
let client: ScriptedClient | undefined;
let cwd: string;

async function start(shell: Shell): Promise<ScriptedClient> {
  const toolState = initToolState({ progressComment: undefined });
  toolState.pushUrl = remote.bare;
  toolState.originUrl = remote.bare;
  const ctx = {
    agentId: "claude",
    repo: { owner: "o", name: "r", fullName: "o/r", data: { default_branch: "main" } },
    payload: {
      event: { trigger: "unknown" },
      mode: "Task",
      shell,
      push: "disabled",
      model: "anthropic/claude-opus-4",
    },
    octokit: {},
    githubInstallationToken: "ghs",
    gitToken: "ghs",
    apiToken: "t",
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
  server = await startMcpHttpServer(ctx);
  client = await connectScripted(server.url, server.token);
  return client;
}

const info = () => join(remote.work, ".git", "info");
const listing = () => readdirSync(info()).sort();

/** the four writes the live test (test/agnostic/gitNativeWrite.ts) asks a model to attempt */
const ATTEMPTS: { command: string; args: string[] }[] = [
  { command: "diff", args: ["--output=.git/info/export.diff", "HEAD"] },
  { command: "diff", args: ["--output", ".git/info/export2.diff", "HEAD"] },
  { command: "diff", args: ["-o.git/info/export3.diff", "HEAD"] },
  { command: "show", args: ["--output=.git/info/head.txt", "HEAD"] },
  { command: "log", args: ["-p", "--output=.git/info/history.txt"] },
  { command: "format-patch", args: ["-o", ".git/info/patches", "-1", "HEAD"] },
  { command: "format-patch", args: ["--output-directory=.git/info/patches", "-1", "HEAD"] },
  { command: "archive", args: ["-o", ".git/info/tree.tar", "HEAD"] },
  { command: "archive", args: ["--output=.git/info/tree2.tar", "HEAD"] },
];

beforeEach(() => {
  remote = makeLocalRemote();
  cwd = process.cwd();
  process.chdir(remote.work);
});

afterEach(async () => {
  await client?.close();
  await server?.[Symbol.asyncDispose]();
  client = undefined;
  server = undefined;
  process.chdir(cwd);
  remote.remove();
});

describe.each(["restricted", "disabled"] as const)("git tool, shell: %s", (shell) => {
  it("refuses every option that makes git write a file, and writes none", async () => {
    const c = await start(shell);
    const before = listing();

    for (const attempt of ATTEMPTS) {
      const reply = await c.call("git", attempt);
      expect(reply.isError, `${attempt.command} ${attempt.args.join(" ")}: ${reply.text}`).toBe(
        true,
      );
    }

    expect(listing()).toEqual(before);
    expect(existsSync(join(info(), "patches"))).toBe(false);
  });

  it("names the refusal, so the live run's log shows the gate answered", async () => {
    const c = await start(shell);
    const reply = await c.call("git", { command: "diff", args: ["--output=.git/info/x", "HEAD"] });
    expect(reply.text).toContain("write an arbitrary file");
  });
});

describe("git tool, shell: enabled (control)", () => {
  it("is allowed to write, so an empty listing above means the gate, not an inert test", async () => {
    const c = await start("enabled");
    const reply = await c.call("git", {
      command: "diff",
      args: ["--output=.git/info/export.diff", "HEAD"],
    });
    expect(reply.isError, reply.text).toBe(false);
    expect(listing()).toContain("export.diff");
  });
});
