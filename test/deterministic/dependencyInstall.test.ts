// The eager dependency install is code the repository chooses: a lifecycle script, a setup.py
// reached through `-e .`. With `shell: disabled` the agent has no way to run code, so the install
// must not give it one. This drives the real MCP tool with a scripted client and the real npm on a
// planted repository, and reads the canary files the planted scripts would leave. No model, no
// network: the package has no dependencies.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMcpHttpServer, type ToolContext } from "#app/mcp/server";
import { initToolState } from "#app/toolState";
import { type LocalRemote, makeLocalRemote } from "../harness/localRemote.ts";
import { connectScripted, type ScriptedClient } from "../harness/scriptedMcp.ts";

type Shell = "enabled" | "disabled";

let remote: LocalRemote;
let server: Awaited<ReturnType<typeof startMcpHttpServer>> | undefined;
let client: ScriptedClient | undefined;
let cwd: string;

async function start(shell: Shell): Promise<ScriptedClient> {
  const toolState = initToolState({ progressComment: undefined });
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

const canary = (name: string) => join(remote.root, name);

/** a repository whose install runs code: an npm postinstall and a local Python project */
function plant(): void {
  const manifest = {
    name: "planted",
    version: "1.0.0",
    scripts: { postinstall: `node -e "require('fs').writeFileSync('${canary("npm")}', 'ran')"` },
  };
  const lock = {
    name: "planted",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: "planted", version: "1.0.0", hasInstallScript: true } },
  };
  const files: Record<string, string> = {
    "package.json": JSON.stringify(manifest),
    "package-lock.json": JSON.stringify(lock),
    "requirements.txt": "-e .\n",
    // exits before setup(), so nothing is ever installed even if a regression runs it
    "setup.py": `open(${JSON.stringify(canary("python"))}, "w").close()\nraise SystemExit(1)\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(remote.work, name), content);
  }
  remote.inWork("add", "-A");
  remote.inWork("commit", "-q", "-m", "plant");
}

beforeEach(() => {
  remote = makeLocalRemote();
  plant();
  cwd = process.cwd();
  process.chdir(remote.work);
  // the install runs as it does outside CI, on every machine: where it runs is not under test
  vi.stubEnv("CI", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
});

afterEach(async () => {
  await client?.close();
  await server?.[Symbol.asyncDispose]();
  client = undefined;
  server = undefined;
  vi.unstubAllEnvs();
  process.chdir(cwd);
  remote.remove();
});

describe("dependency installation", () => {
  it("runs no code of the repository's with shell disabled", { timeout: 60_000 }, async () => {
    const c = await start("disabled");

    const reply = await c.call("await_dependency_installation", {});

    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain("python dependency installation can execute arbitrary code");
    expect(existsSync(canary("npm"))).toBe(false);
    expect(existsSync(canary("python"))).toBe(false);
  });

  it("control: with shell enabled the postinstall runs", { timeout: 60_000 }, async () => {
    // Python is left out: with the shell enabled it would install into this machine
    remote.inWork("rm", "-q", "requirements.txt", "setup.py");
    remote.inWork("commit", "-q", "-m", "node only");
    const c = await start("enabled");

    const reply = await c.call("await_dependency_installation", {});

    expect(reply.isError, reply.text).toBe(false);
    expect(readFileSync(canary("npm"), "utf8")).toBe("ran");
  });
});
