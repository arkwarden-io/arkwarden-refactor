import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { FastMCP } from "fastmcp";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { SUBAGENT_GIT_SUBCOMMANDS } from "#app/agents/gateCore";
import { NOSHELL_ALLOWED_SUBCOMMANDS } from "#app/mcp/git";
import {
  orchestratorToolNames,
  startMcpHttpServer,
  subagentDeniedToolNames,
  type ToolContext,
} from "#app/mcp/server";
import { initToolState } from "#app/toolState";

type McpHandle = Awaited<ReturnType<typeof startMcpHttpServer>>;

type CtxOverrides = {
  trigger?: string;
  shell?: "restricted" | "enabled" | "disabled";
};

function makeCtx(overrides: CtxOverrides = {}): ToolContext {
  const ctx = {
    agentId: "claude",
    repo: {
      owner: "octo",
      name: "repo",
      fullName: "octo/repo",
      data: { default_branch: "main" },
    },
    payload: {
      event: { trigger: overrides.trigger ?? "unknown" },
      shell: overrides.shell ?? "restricted",
      push: "enabled",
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
    toolState: initToolState({ progressComment: undefined }),
    runId: undefined,
    mcpServerUrl: "",
    mcpServerToken: "",
    tmpdir: tmpdir(),
    oss: false,
    plan: "none",
    resolvedModel: "anthropic/claude-opus-4",
  };
  return ctx as unknown as ToolContext;
}

function occupyPort(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind blocker port"));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

let handle: McpHandle | undefined;
let addToolSpy: MockInstance<FastMCP["addTool"]>;

function registeredToolNames(): string[] {
  return addToolSpy.mock.calls.map((call) => (call[0] as { name: string }).name);
}

beforeEach(() => {
  addToolSpy = vi.spyOn(FastMCP.prototype, "addTool");
});

afterEach(async () => {
  if (handle) {
    await handle[Symbol.asyncDispose]();
    handle = undefined;
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("startMcpHttpServer", () => {
  it("starts on a loopback port and serves the /mcp endpoint", async () => {
    handle = await startMcpHttpServer(makeCtx());
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    // the port is actually listening — a GET reaches the http-stream transport
    const res = await fetch(handle.url);
    expect(res.status).toBeGreaterThanOrEqual(200);
  });

  it("requires the per-run bearer token to open a session", async () => {
    handle = await startMcpHttpServer(makeCtx());
    expect(handle.token).toMatch(/[0-9a-f-]{16,}/i);

    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
    const baseHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    // no Authorization header → the transport rejects before a session opens.
    const unauth = await fetch(handle.url, {
      method: "POST",
      headers: baseHeaders,
      body: initBody,
    });
    expect(unauth.status).toBe(401);

    // wrong token → still rejected.
    const wrong = await fetch(handle.url, {
      method: "POST",
      headers: { ...baseHeaders, authorization: "Bearer not-the-token" },
      body: initBody,
    });
    expect(wrong.status).toBe(401);

    // correct token → not rejected with 401 (the session proceeds).
    const authed = await fetch(handle.url, {
      method: "POST",
      headers: { ...baseHeaders, authorization: `Bearer ${handle.token}` },
      body: initBody,
    });
    expect(authed.status).not.toBe(401);
  });

  it("registers orchestrator tools including push/PR and standalone set_output", async () => {
    handle = await startMcpHttpServer(makeCtx({ trigger: "unknown", shell: "restricted" }));

    const names = registeredToolNames();
    expect(names).toContain("git");
    expect(names).toContain("push_branch");
    expect(names).toContain("create_pull_request");
    expect(names).toContain("select_mode");
    expect(names).toContain("report_progress");
    expect(names).toContain("terraform_scan");
    // standalone trigger → set_output available even without an output schema
    expect(names).toContain("set_output");
    // restricted shell → MCP shell + kill tools
    expect(names).toContain("shell");
  });

  it("omits set_output and shell tools when not standalone and shell is enabled", async () => {
    handle = await startMcpHttpServer(makeCtx({ trigger: "issue_comment", shell: "enabled" }));

    const names = registeredToolNames();
    expect(names).not.toContain("set_output");
    expect(names).not.toContain("shell");
    expect(names).not.toContain("kill_background");
  });

  it("registers set_output for event runs when an output schema is provided", async () => {
    handle = await startMcpHttpServer(makeCtx({ trigger: "issue_comment", shell: "enabled" }), {
      outputSchema: {
        type: "object",
        properties: { verdict: { type: "string" } },
        required: ["verdict"],
      },
    });

    expect(registeredToolNames()).toContain("set_output");
  });
});

describe("subagentDeniedToolNames", () => {
  // The canonical hand-verified set of state-mutating MCP tools subagents must
  // not call. The derivation reads each tool's `mutates: true` flag; this list is
  // the guardrail that a tool was neither mistagged nor forgotten. If a NEW
  // mutating tool is added, tag it `mutates: true` AND add it here.
  const EXPECTED_DENIED = [
    "add_labels",
    "checkout_pr",
    "close_pull_request",
    "create_issue",
    "create_issue_comment",
    "create_pull_request",
    "create_pull_request_review",
    "delete_branch",
    "edit_issue_comment",
    "kill_background",
    "push_branch",
    "push_tags",
    "reply_to_review_comment",
    "report_progress",
    "resolve_review_thread",
    "select_mode",
    "set_output",
    // not marked mutating, but a command can write the checkout and the gate cannot tell which
    // do: subagents read with read, grep, glob and the git tool's read-only subcommands.
    "shell",
    "start_dependency_installation",
    // writes cost.md into the working tree (part of the PR diff) — orchestrator-only.
    "terraform_emit_cost",
    // rewrites .tf files (folds resources into a for_each, adds moves.tf) — orchestrator-only.
    "terraform_fold_for_each",
    // writes a README into the working tree (part of the PR diff) — orchestrator-only.
    "terraform_module_docs",
    "update_pull_request_body",
    "upload_file",
    // Creates/updates the repo's dashboard ISSUE. Was missing its `mutates` flag
    // until the verb-name ratchet below caught it, so subagents could write it.
    "upsert_remediation_dashboard",
  ];

  it("derives exactly the known mutating tools when every conditional tool is registered", () => {
    // standalone trigger → set_output; restricted shell → kill_background; plus an
    // outputSchema so set_output is unconditionally present.
    const denied = subagentDeniedToolNames(makeCtx({ trigger: "unknown", shell: "restricted" }), {
      type: "object",
      properties: { v: { type: "string" } },
    });
    expect([...denied].sort()).toEqual(EXPECTED_DENIED);
  });

  it("leaves the git tool to subagents only for subcommands that read", () => {
    // the tool is not in the deny set (a subagent reads history with it); the gate refuses
    // every subcommand outside SUBAGENT_GIT_SUBCOMMANDS instead (gateAdapters.test.ts)
    const denied = subagentDeniedToolNames(makeCtx({ trigger: "unknown", shell: "restricted" }));
    expect(denied).not.toContain("git");
    for (const sub of SUBAGENT_GIT_SUBCOMMANDS) expect(NOSHELL_ALLOWED_SUBCOMMANDS).toContain(sub);
    for (const sub of [
      "add",
      "rm",
      "mv",
      "restore",
      "reset",
      "clean",
      "checkout",
      "switch",
      "branch",
      "commit",
      "merge",
      "cherry-pick",
      "revert",
      "stash",
      "tag",
      "apply",
      "format-patch",
      "reflog",
    ]) {
      expect(SUBAGENT_GIT_SUBCOMMANDS).not.toContain(sub);
    }
  });

  // Verbs that name a state change. A tool called `create_…` / `push_…` /
  // `delete_…` that is NOT in the deny set is almost certainly a missing
  // `mutates: true`, not a deliberate read-only tool.
  //
  // This is the ratchet the EXPECTED_DENIED list above cannot be. That list catches
  // a tool whose flag was REMOVED, and a tool added to one place but not the other
  // — but a brand-new mutating tool that is given neither the flag nor a list entry
  // passes both. Subagents would then reach it, silently, and the gate that exists
  // to stop exactly that would report nothing wrong.
  /** Every orchestrator tool registered for the widest run (standalone trigger +
   *  restricted shell + an output schema), so no conditional tool is missed. */
  function allToolNames(): string[] {
    return orchestratorToolNames(makeCtx({ trigger: "unknown", shell: "restricted" }), {
      type: "object",
      properties: { v: { type: "string" } },
    });
  }

  const MUTATING_VERBS = [
    "add_",
    "checkout_",
    "close_",
    "create_",
    "delete_",
    "edit_",
    "kill_",
    "push_",
    "reply_",
    "resolve_",
    "set_",
    "update_",
    "upload_",
    "upsert_",
  ];

  it("flags every verb-named tool that is not in the deny set", () => {
    const denied = new Set(
      subagentDeniedToolNames(makeCtx({ trigger: "unknown", shell: "restricted" }), {
        type: "object",
        properties: { v: { type: "string" } },
      }),
    );
    const suspicious = allToolNames().filter(
      (name) => MUTATING_VERBS.some((v) => name.startsWith(v)) && !denied.has(name),
    );
    expect(
      suspicious,
      "these tools are named for a state change but are not in the subagent deny set — " +
        "tag them `mutates: true` (and add them to EXPECTED_DENIED), or rename them if they " +
        "really are read-only.",
    ).toEqual([]);
  });

  it("every denied tool is actually registered for the run it was derived from", () => {
    // A deny entry for a tool that no longer exists is dead weight that makes the
    // set look more complete than it is.
    const denied = subagentDeniedToolNames(makeCtx({ trigger: "unknown", shell: "restricted" }), {
      type: "object",
      properties: { v: { type: "string" } },
    });
    for (const name of denied) {
      expect(allToolNames(), `${name} is denied but never registered`).toContain(name);
    }
  });

  it("omits conditional mutating tools that aren't registered for this run", () => {
    // event run, shell enabled, no outputSchema → no set_output, no kill_background
    const denied = subagentDeniedToolNames(makeCtx({ trigger: "issue_comment", shell: "enabled" }));
    expect(denied).not.toContain("set_output");
    expect(denied).not.toContain("kill_background");
    // the unconditional mutating tools are still all present
    expect(denied).toContain("push_branch");
    expect(denied).toContain("create_pull_request_review");
    expect(denied).toContain("report_progress");
  });
});

describe("port selection", () => {
  it("honors ARKWARDEN_MCP_PORT when the port is free", async () => {
    // find a free port, then release it for the server to claim
    const { server, port } = await occupyPort();
    await closeServer(server);

    vi.stubEnv("ARKWARDEN_MCP_PORT", String(port));
    handle = await startMcpHttpServer(makeCtx());
    expect(handle.url).toBe(`http://127.0.0.1:${port}/mcp`);
  });

  it("falls back to scanning when ARKWARDEN_MCP_PORT is occupied", async () => {
    const { server, port } = await occupyPort();
    try {
      vi.stubEnv("ARKWARDEN_MCP_PORT", String(port));
      handle = await startMcpHttpServer(makeCtx());
      expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(handle.url).not.toContain(`:${port}/`);
    } finally {
      await closeServer(server);
    }
  });

  it("rejects an invalid ARKWARDEN_MCP_PORT", async () => {
    vi.stubEnv("ARKWARDEN_MCP_PORT", "not-a-port");
    await expect(startMcpHttpServer(makeCtx())).rejects.toThrow(
      "invalid ARKWARDEN_MCP_PORT: not-a-port",
    );
  });

  it("rejects an out-of-range ARKWARDEN_MCP_PORT", async () => {
    vi.stubEnv("ARKWARDEN_MCP_PORT", "70000");
    await expect(startMcpHttpServer(makeCtx())).rejects.toThrow(
      "invalid ARKWARDEN_MCP_PORT: 70000",
    );
  });

  it("retries the scan when a start loses the bind race (EADDRINUSE)", async () => {
    const startSpy = vi.spyOn(FastMCP.prototype, "start");
    startSpy.mockRejectedValueOnce(new Error("listen EADDRINUSE: address already in use"));

    handle = await startMcpHttpServer(makeCtx());
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(startSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("fails with a diagnostic when every candidate port loses the bind race", async () => {
    // every start attempt loses the race: isPortAvailable says free, but the
    // transport bind fails with EADDRINUSE. exhausts the whole scan range.
    const startSpy = vi.spyOn(FastMCP.prototype, "start");
    startSpy.mockRejectedValue(new Error("listen EADDRINUSE: address already in use"));

    await expect(startMcpHttpServer(makeCtx())).rejects.toThrow(
      /could not find available mcp port starting at 3764/,
    );
  }, 30_000);

  it("rethrows non-EADDRINUSE start failures immediately", async () => {
    const startSpy = vi.spyOn(FastMCP.prototype, "start");
    startSpy.mockRejectedValue(new Error("transport exploded"));

    await expect(startMcpHttpServer(makeCtx())).rejects.toThrow("transport exploded");
  });
});

describe("disposal", () => {
  it("stops the server and is idempotent on repeated dispose", async () => {
    const localHandle = await startMcpHttpServer(makeCtx());
    const url = localHandle.url;

    await localHandle[Symbol.asyncDispose]();
    const err = await fetch(url).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);

    // second dispose is a no-op, not a crash
    await expect(localHandle[Symbol.asyncDispose]()).resolves.toBeUndefined();
  });

  it("SIGTERMs then SIGKILLs tracked background process groups on dispose", async () => {
    const ctx = makeCtx();
    ctx.toolState.backgroundProcesses.set("bg-1", {
      pid: 424242,
      outputPath: "/tmp/out.log",
      pidPath: "/tmp/out.pid",
    });

    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const localHandle = await startMcpHttpServer(ctx);
    await localHandle[Symbol.asyncDispose]();

    expect(killSpy).toHaveBeenCalledWith(-424242, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(-424242, "SIGKILL");
    expect(ctx.toolState.backgroundProcesses.size).toBe(0);
  });

  it("survives kill() throwing for already-dead processes", async () => {
    const ctx = makeCtx();
    ctx.toolState.backgroundProcesses.set("bg-dead", {
      pid: 434343,
      outputPath: "/tmp/out.log",
      pidPath: "/tmp/out.pid",
    });

    vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    const localHandle = await startMcpHttpServer(ctx);
    await expect(localHandle[Symbol.asyncDispose]()).resolves.toBeUndefined();
    expect(ctx.toolState.backgroundProcesses.size).toBe(0);
  });
});

describe("review modes are never offered a write tool", () => {
  const WRITE_TOOLS = [
    "push_branch",
    "push_tags",
    "delete_branch",
    "create_pull_request",
    "update_pull_request_body",
    "create_issue",
  ];

  function registeredFor(mode: string | undefined): string[] {
    const ctx = makeCtx({ trigger: "pull_request_opened", shell: "restricted" });
    (ctx.payload as { mode?: string | undefined }).mode = mode;
    return orchestratorToolNames(ctx);
  }

  it.each(["Review", "IncrementalReview", "TerraformCodeReview"])(
    "a pinned %s run lists none of them but keeps the review tool",
    (mode) => {
      const names = registeredFor(mode);
      expect(names.filter((n) => WRITE_TOOLS.includes(n))).toEqual([]);
      expect(names).toContain("create_pull_request_review");
      expect(names).toContain("checkout_pr");
    },
  );

  it("still offers them to a committing mode and to an unpinned run", () => {
    expect(registeredFor("Remediate")).toEqual(expect.arrayContaining(WRITE_TOOLS));
    expect(registeredFor(undefined)).toEqual(expect.arrayContaining(WRITE_TOOLS));
  });
});
