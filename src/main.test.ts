import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  recordDiffReadFromToolResult,
  recordDiffReadFromToolUse,
} from "@arkwarden/ci/diffCoverage";
import { resolveGit } from "@arkwarden/ci/gitAuth";
import { startGitAuthServer } from "@arkwarden/ci/gitAuthServer";
import { setEnvAllowlist } from "@arkwarden/core/secrets";
import { onExitSignal } from "@arkwarden/sandbox/exitHandler";
import { killTrackedChildren } from "@arkwarden/sandbox/subprocess";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agents } from "#app/agents/index";
import type { Agent, AgentResult, AgentRunContext } from "#app/agents/shared";
import { main } from "#app/main";
import { reportProgress } from "#app/mcp/comment";
import { startInstallation } from "#app/mcp/dependencies";
import { ASKPASS_DIR_PREFIX } from "#app/mcp/harnessSeal";
import { startMcpHttpServer, type ToolContext } from "#app/mcp/server";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import { runReviewWithoutAgent } from "#app/phases/reviewEntry";
import type { ToolState } from "#app/toolState";
import { startAnthropicFederation } from "#app/utils/agent/anthropicFederation";
import { ARKWARDEN_DATA_DIR } from "#app/utils/agent/codexHome";
import { captureModelAuthority, resolveRunModel } from "#app/utils/agent/modelResolver";
import { hasManagedProxySession } from "#app/utils/agent/proxyModel";
import {
  cleanupVertexCredentials,
  materializeVertexCredentials,
  type VertexCredentials,
} from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";
import { createProcessOutputActivityTimeout } from "#app/utils/cloud/activity";
import { emitTerminalActivity } from "#app/utils/cloud/activityFeed";
import { isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { type RunContextData, resolveRunContextData } from "#app/utils/cloud/runContextData";
import { markRunTerminalReported } from "#app/utils/cloud/runTerminalStatus";
import { applyOverrides } from "#app/utils/config/overrides";
import {
  type ResolvedPayload,
  resolveOutputSchema,
  resolvePayload,
} from "#app/utils/config/payload";
import { resolveBody } from "#app/utils/github/body";
import { writeGitHubUsageSummaryToFile } from "#app/utils/github/github";
import { aggregateUsage, patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";
import {
  fetchPreviousSnapshot,
  persistSummary,
  seedSummaryFile,
} from "#app/utils/github/prSummary";
import { resolveTokens } from "#app/utils/github/token";
import { normalizeEnv } from "#app/utils/normalizeEnv";
import { resolveInstructions } from "#app/utils/prompt/instructions";
import { createTodoTracker, type TodoTracker } from "#app/utils/prompt/todoTracking";
import { fetchReviewHistory } from "#app/utils/reviewHistory";
import { executeLifecycleHook, pinTrustedGit } from "#app/utils/run/lifecycle";
import { handleAgentResult } from "#app/utils/run/run";
import { renderRunError } from "#app/utils/run/runErrorRenderer";
import {
  finalizeSuccessRun,
  inconclusiveGateFailure,
  persistRunArtifacts,
  writeRunErrorOutputs,
} from "#app/utils/run/runLifecycle";
import { ensurePackageManager, resolvePackageManagerSpec } from "#app/utils/setup/packageManager";
import { setupGit, wipeRunnerLeakSurface } from "#app/utils/setup/setup";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    mkdtempSync: vi.fn((prefix: string) => `${prefix}XXXXXX`),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(async () => "seed-bytes") };
});
vi.mock("#app/agents/index", () => ({
  agents: {
    claude: {
      name: "claude",
      install: vi.fn(async () => "/tmp/claude-cli"),
      run: vi.fn(),
    },
    opencode: {
      name: "opencode",
      install: vi.fn(async () => "/tmp/opencode-cli"),
      run: vi.fn(),
    },
  },
}));
vi.mock("#app/mcp/comment", () => ({ reportProgress: vi.fn(async () => {}) }));
vi.mock("#app/mcp/dependencies", () => ({ startInstallation: vi.fn() }));
vi.mock("#app/mcp/server", () => ({
  startMcpHttpServer: vi.fn(async () => ({
    url: "http://127.0.0.1:7777/mcp",
    token: "mcp-token",
    [Symbol.asyncDispose]: vi.fn(async () => {}),
  })),
  orchestratorToolNames: vi.fn(() => ["push_branch", "create_pull_request", "select_mode"]),
  subagentDeniedToolNames: vi.fn(() => ["push_branch", "create_pull_request"]),
}));
vi.mock("#app/modes", () => ({
  computeModes: vi.fn(() => []),
  NON_COMMITTING_MODES: new Set(["PolicyGate"]),
}));
// the working directory of these tests is this repository, whose fixtures hold modules
vi.mock("#app/mcp/moduleContracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/moduleContracts")>()),
  collectModuleContracts: vi.fn(async () => ({ contracts: [], nameOnly: [], omitted: 0 })),
}));
vi.mock("#app/utils/cloud/activity", () => ({
  AGENT_ACTIVITY_TIMEOUT_MS: 900_000,
  DEFAULT_ACTIVITY_CHECK_INTERVAL_MS: 5_000,
  createProcessOutputActivityTimeout: vi.fn(() => ({
    promise: new Promise<never>(() => {}),
    stop: vi.fn(),
    forceReject: vi.fn(),
  })),
}));
// null / false is what the real emitters return when nothing was sent (no run id, no token, capped)
vi.mock("#app/utils/cloud/activityFeed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/utils/cloud/activityFeed")>()),
  emitActivity: vi.fn(() => null),
  emitTerminalActivity: vi.fn(async () => false),
}));
vi.mock("#app/utils/cloud/runTerminalStatus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/utils/cloud/runTerminalStatus")>()),
  markRunTerminalReported: vi.fn(),
}));
vi.mock("#app/utils/agent/agent", () => ({ resolveAgent: vi.fn() }));
vi.mock("#app/utils/agent/anthropicFederation", () => ({
  startAnthropicFederation: vi.fn(async () => ({ async [Symbol.asyncDispose]() {} })),
}));
vi.mock("#app/utils/agent/apiKeys", () => ({ validateAgentApiKey: vi.fn() }));
vi.mock("#app/utils/agent/proxyModel", () => ({ hasManagedProxySession: vi.fn(() => false) }));
vi.mock("#app/utils/cloud/apiUrl", () => ({
  isBackendConfigured: vi.fn(() => false),
}));
vi.mock("#app/utils/github/body", () => ({ resolveBody: vi.fn(async () => null) }));
vi.mock("#app/utils/agent/modelResolver", () => ({
  captureModelAuthority: vi.fn(() => new Set<string>()),
  resolveRunModel: vi.fn(),
}));
vi.mock("#app/utils/cli", () => ({
  log: {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    box: vi.fn(),
    group: vi.fn((_title: string, fn?: () => void) => fn?.()),
  },
}));
vi.mock("#app/utils/agent/codexHome", () => ({
  installCodexAuth: vi.fn(),
  ARKWARDEN_DATA_DIR: "/var/lib/arkwarden",
}));
vi.mock("@arkwarden/ci/diffCoverage", () => ({
  recordDiffReadFromToolUse: vi.fn(() => false),
  recordDiffReadFromToolResult: vi.fn(() => false),
}));
vi.mock("@arkwarden/sandbox/exitHandler", () => ({
  onExitSignal: vi.fn(() => () => {}),
}));
vi.mock("@arkwarden/ci/gitAuth", () => ({
  resolveGit: vi.fn(),
  setGitAuthServer: vi.fn(),
}));
vi.mock("@arkwarden/ci/gitAuthServer", () => ({
  startGitAuthServer: vi.fn(async () => ({
    port: 1,
    register: vi.fn(() => "code"),
    revoke: vi.fn(),
    writeAskpassScript: vi.fn(() => "/tmp/askpass"),
    close: vi.fn(async () => {}),
    [Symbol.asyncDispose]: vi.fn(async () => {}),
  })),
}));
vi.mock("#app/utils/github/github", () => ({
  createOctokit: vi.fn(() => ({})),
  readOidcCreds: vi.fn(() => ({ requestUrl: "https://oidc/?v=1", requestToken: "req-tok" })),
  writeGitHubUsageSummaryToFile: vi.fn(async () => {}),
}));
vi.mock("#app/utils/prompt/instructions", () => ({
  resolveInstructions: vi.fn(() => ({
    full: "FULL PROMPT",
    system: "",
    user: "USER REQUEST BODY",
    eventInstructions: "",
    event: "EVENT INSTRUCTIONS",
    runtime: "",
  })),
}));
vi.mock("#app/utils/run/lifecycle", () => ({
  describeSetupFailure: vi.fn(() => ""),
  executeLifecycleHook: vi.fn(async () => ({})),
  pinTrustedGit: vi.fn(),
}));
vi.mock("#app/utils/normalizeEnv", () => ({ normalizeEnv: vi.fn() }));
vi.mock("#app/utils/agent/openCodeModels", () => ({
  captureAuthorizedModels: vi.fn(),
  captureBaselineModels: vi.fn(),
  getAuthorizedModels: vi.fn(() => new Set<string>()),
  getOpenCodeEnvVars: vi.fn(() => [] as string[]),
}));
vi.mock("#app/utils/config/overrides", () => ({
  applyOverrides: vi.fn(() => ({ applied: [], denied: [] })),
}));
vi.mock("#app/utils/setup/packageManager", () => ({
  ensurePackageManager: vi.fn(async () => true),
  packageManagerBinDir: vi.fn((tmpdir: string) => `${tmpdir}/pm-bin`),
  resolvePackageManagerSpec: vi.fn(async () => null),
}));
vi.mock("#app/utils/github/patchWorkflowRunFields", () => ({
  aggregateUsage: vi.fn(() => ({})),
  patchWorkflowRunFields: vi.fn(async () => {}),
}));
vi.mock("#app/utils/config/payload", () => ({
  Inputs: {},
  resolveOutputSchema: vi.fn(() => undefined),
  resolvePayload: vi.fn(),
  resolvePromptInput: vi.fn(() => "plain text prompt"),
}));
vi.mock("#app/utils/github/prSummary", () => ({
  fetchPreviousSnapshot: vi.fn(async () => null),
  persistSummary: vi.fn(async () => {}),
  seedSummaryFile: vi.fn(async () => "/tmp/summary.md"),
}));
vi.mock("#app/utils/run/run", () => ({
  handleAgentResult: vi.fn(async () => ({ success: true })),
}));
vi.mock("#app/utils/cloud/runContextData", () => ({
  resolveRunContextData: vi.fn(),
}));
vi.mock("#app/utils/run/runErrorRenderer", () => ({
  renderRunError: vi.fn(() => ({
    summary: "rendered-summary",
    comment: "rendered-comment",
  })),
}));
vi.mock("#app/utils/run/runLifecycle", () => ({
  finalizeSuccessRun: vi.fn(async () => {}),
  inconclusiveGateFailure: vi.fn((): string | undefined => undefined),
  persistRunArtifacts: vi.fn(async () => {}),
  writeRunErrorOutputs: vi.fn(async () => {}),
}));
vi.mock("#app/utils/run/runStartupLog", () => ({ logRunStartup: vi.fn() }));
vi.mock("#app/phases/reviewEntry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/phases/reviewEntry")>()),
  runReviewWithoutAgent: vi.fn(async () => ({ success: true })),
}));
vi.mock("#app/utils/reviewHistory", () => ({ fetchReviewHistory: vi.fn(async () => undefined) }));
vi.mock("#app/mcp/terraform/gateScanSession", () => ({ captureGateScan: vi.fn(async () => {}) }));
// Spread the real module: other package modules (e.g. sandbox's `$`/`spawn`)
// import from this same specifier, so a factory that returns ONLY the stubbed
// symbol would blank `resolveEnv` for the rest of the graph.
vi.mock("@arkwarden/core/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/core/secrets")>()),
  setEnvAllowlist: vi.fn(),
}));
vi.mock("#app/utils/setup/setup", () => ({
  createTempDirectory: vi.fn(() => "/tmp/arkwarden-test"),
  sharedTempDirectory: vi.fn(() => "/tmp/arkwarden-test"),
  setupGit: vi.fn(async () => {}),
  wipeRunnerLeakSurface: vi.fn(),
}));
// the temp dir above is a name, not a directory: the policy file is created in a real one by its own tests
vi.mock("#app/agents/writePolicy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/agents/writePolicy")>()),
  seedWritePolicy: vi.fn(),
}));
vi.mock("@arkwarden/sandbox/subprocess", () => ({ killTrackedChildren: vi.fn() }));
vi.mock("#app/utils/prompt/todoTracking", () => ({
  createTodoTracker: vi.fn(() => ({
    update: vi.fn(),
    flush: vi.fn(async () => {}),
    cancel: vi.fn(),
    settled: vi.fn(async () => {}),
    completeInProgress: vi.fn(),
    renderCollapsible: vi.fn(() => ""),
    enabled: true,
    hasPublished: false,
  })),
}));
vi.mock("#app/utils/github/token", () => ({
  getJobToken: vi.fn(() => "job-token"),
  getMcpTokenRefresh: vi.fn(() => undefined),
  getGitHubInstallationToken: vi.fn(() => "mcp-token"),
  resolveTokens: vi.fn(async () => ({
    gitToken: "git-token",
    mcpToken: "mcp-token",
    refreshGitToken: undefined,
    [Symbol.asyncDispose]: vi.fn(async () => {}),
  })),
}));
vi.mock("#app/utils/agent/vertex", () => ({
  cleanupVertexCredentials: vi.fn(),
  materializeVertexCredentials: vi.fn(() => undefined),
}));
vi.mock("#app/utils/github/workflow", () => ({
  resolveRun: vi.fn(async () => ({ runId: 42 })),
}));

function makePayload(overrides: Record<string, unknown> = {}): ResolvedPayload {
  return {
    "~arkwarden": true,
    version: "0.0.0",
    model: undefined,
    mode: undefined,
    prompt: "do the thing",
    triggerer: "octocat",
    event: { trigger: "workflow_dispatch" },
    timeout: undefined,
    cwd: undefined,
    progressComment: undefined,
    generateSummary: undefined,
    push: "restricted",
    shell: "restricted",
    shellNetwork: { mode: "allowlist", hosts: [] },
    // the free-model fallback is allowed here; the refusal has its own tests
    allowFreeModel: true,
    ...overrides,
  } as unknown as ResolvedPayload;
}

function makeRunContext(
  settings: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
): RunContextData {
  return {
    repo: { owner: "octo", name: "repo", data: {} },
    repoSettings: {
      model: null,
      modes: [],
      setupScript: null,
      postCheckoutScript: null,
      prepushScript: null,
      push: "restricted",
      shell: "restricted",
      prApproveEnabled: false,
      modeInstructions: {},
      envAllowlist: null,
      ...settings,
    },
    apiToken: "api-token",
    oss: false,
    plan: "none",
    ...overrides,
  } as unknown as RunContextData;
}

function makeAgent(
  name: "claude" | "opencode",
  run?: (params: AgentRunContext) => Promise<AgentResult>,
): Agent {
  return {
    name,
    install: vi.fn(async () => "/tmp/agent-cli"),
    run: vi.fn(run ?? (async () => ({ success: true }))),
  } as unknown as Agent;
}

function getToolContext(): ToolContext {
  const call = vi.mocked(startMcpHttpServer).mock.calls[0];
  if (!call) throw new Error("startMcpHttpServer was not called");
  return call[0];
}

function getToolState(): ToolState {
  return getToolContext().toolState;
}

function lastRunParams(agent: Agent): AgentRunContext {
  const call = vi.mocked(agent.run).mock.calls[0];
  if (!call) throw new Error("agent.run was not called");
  return call[0];
}

async function fireExitHandlers(): Promise<void> {
  for (const call of vi.mocked(onExitSignal).mock.calls) {
    await call[0]("SIGTERM");
  }
}

let agent: Agent;

beforeEach(() => {
  vi.spyOn(process, "chdir").mockImplementation(() => {});
  agent = makeAgent("opencode");
  // read `agent` lazily — several tests reassign it after this hook runs, and
  // main() takes its harness from the resolver result.
  vi.mocked(resolveRunModel).mockImplementation(async () => ({
    model: undefined,
    effectiveSlug: undefined,
    agent,
    warnings: [],
  }));
  vi.mocked(resolvePayload).mockReturnValue(makePayload());
  vi.mocked(resolveRunContextData).mockResolvedValue(makeRunContext());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("main – happy path", () => {
  it("tells the token exchange which mode the workflow pinned", async () => {
    vi.mocked(resolvePayload).mockReturnValueOnce(makePayload({ mode: "PolicyGate" }));
    await main();
    expect(resolveTokens).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "PolicyGate", apply: false }),
    );
  });

  it("orchestrates a successful run end to end", async () => {
    const result = await main();

    expect(result).toEqual({ success: true });
    expect(normalizeEnv).toHaveBeenCalledOnce();
    expect(resolveGit).toHaveBeenCalledOnce();
    // the hooks' cleanup git is pinned beside resolveGit, before any hook runs.
    const pinnedAt = vi.mocked(pinTrustedGit).mock.invocationCallOrder[0] ?? Infinity;
    expect(pinnedAt).toBeGreaterThan(vi.mocked(resolveGit).mock.invocationCallOrder[0] ?? Infinity);
    expect(pinnedAt).toBeLessThan(
      vi.mocked(executeLifecycleHook).mock.invocationCallOrder[0] ?? -Infinity,
    );
    expect(agents.opencode.install).toHaveBeenCalledOnce();
    // the baseline→Codex-auth→authorized ordering is owned (and asserted) by
    // modelResolver.test.ts; main only sequences install → capture.
    expect(captureModelAuthority).toHaveBeenCalledWith("/tmp/opencode-cli");
    expect(wipeRunnerLeakSurface).toHaveBeenCalledOnce();
    expect(setupGit).toHaveBeenCalledOnce();
    expect(executeLifecycleHook).toHaveBeenCalledWith({
      event: "setup",
      script: null,
      shell: "restricted",
      normalizeWorkingTreeAfter: true,
    });
    expect(startInstallation).toHaveBeenCalledWith(getToolContext());
    expect(finalizeSuccessRun).toHaveBeenCalledOnce();
    expect(handleAgentResult).toHaveBeenCalledOnce();
    expect(killTrackedChildren).toHaveBeenCalled();
    expect(cleanupVertexCredentials).toHaveBeenCalledWith(undefined);
    // empty usage patch → no workflow-run PATCH
    expect(patchWorkflowRunFields).not.toHaveBeenCalled();
    // mcp url is written back onto the shared tool context
    expect(getToolContext().mcpServerUrl).toBe("http://127.0.0.1:7777/mcp");
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("MCP server started at"));
  });

  describe("block_on_inconclusive", () => {
    const blocked = "block_on_inconclusive: findings-gate is inconclusive (trivy did not run).";

    it("leaves a successful run successful when the input is off", async () => {
      vi.mocked(resolvePayload).mockReturnValue(makePayload({ blockOnInconclusive: false }));
      const result = await main();
      expect(inconclusiveGateFailure).toHaveBeenCalledWith(expect.anything(), false);
      expect(result.success).toBe(true);
    });

    it("fails an otherwise successful run with the gate's own reasons when a gate is inconclusive", async () => {
      vi.mocked(resolvePayload).mockReturnValue(makePayload({ blockOnInconclusive: true }));
      vi.mocked(inconclusiveGateFailure).mockReturnValueOnce(blocked);
      const result = await main();
      expect(inconclusiveGateFailure).toHaveBeenCalledWith(expect.anything(), true);
      expect(result).toMatchObject({ success: false, error: blocked });
    });

    it("keeps the run's own failure when the agent failed", async () => {
      vi.mocked(resolvePayload).mockReturnValue(makePayload({ blockOnInconclusive: true }));
      vi.mocked(handleAgentResult).mockResolvedValueOnce({ success: false, error: "agent failed" });
      vi.mocked(inconclusiveGateFailure).mockReturnValueOnce(blocked);
      const result = await main();
      expect(result).toMatchObject({ success: false, error: "agent failed" });
    });
  });

  it("applies env overrides when UNSAFE_OVERRIDES is set", async () => {
    vi.stubEnv("UNSAFE_OVERRIDES", '{"FOO":"1"}');
    vi.mocked(applyOverrides).mockReturnValueOnce({
      applied: ["FOO"],
      denied: ["GITHUB_TOKEN"],
    });

    await main();

    expect(applyOverrides).toHaveBeenCalledWith({
      raw: '{"FOO":"1"}',
      env: process.env,
    });
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("applied 1 env override(s): FOO"),
    );
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        "refused to override 1 env var(s): GITHUB_TOKEN. unsafe_overrides sets only",
      ),
    );
  });

  it("registers a usage-summary exit handler and writes the summary in finally", async () => {
    vi.stubEnv("ARKWARDEN_USAGE_SUMMARY_PATH", "/tmp/usage.json");

    const result = await main();

    expect(result.success).toBe(true);
    expect(onExitSignal).toHaveBeenCalled();
    expect(writeGitHubUsageSummaryToFile).toHaveBeenCalledWith("/tmp/usage.json");
    await fireExitHandlers();
    expect(vi.mocked(writeGitHubUsageSummaryToFile).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("logs instead of failing when the finally usage-summary write rejects", async () => {
    vi.stubEnv("ARKWARDEN_USAGE_SUMMARY_PATH", "/tmp/usage.json");
    vi.mocked(writeGitHubUsageSummaryToFile).mockRejectedValueOnce(new Error("ENOSPC"));

    const result = await main();

    expect(result.success).toBe(true);
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining("failed to write usage summary to /tmp/usage.json: ENOSPC"),
    );
  });

  it("never takes the env allowlist from repo settings", async () => {
    vi.mocked(resolveRunContextData).mockResolvedValueOnce(
      makeRunContext({ envAllowlist: "FOO,BAR" }),
    );

    await main();

    expect(setEnvAllowlist).not.toHaveBeenCalled();
  });

  it("records before_sha on pull_request_synchronize triggers", async () => {
    vi.mocked(resolvePayload).mockReturnValue(
      makePayload({
        event: {
          trigger: "pull_request_synchronize",
          is_pr: true,
          before_sha: "abc123",
        },
      }),
    );

    await main();

    expect(getToolState().beforeSha).toBe("abc123");
  });

  it("chdirs into payload.cwd when it differs from the current directory", async () => {
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ cwd: "/somewhere/else" }));

    await main();

    expect(process.chdir).toHaveBeenCalledWith("/somewhere/else");
  });

  it("substitutes the resolved body into the event and prompt", async () => {
    const payload = makePayload({
      prompt: "Request: original body",
      event: {
        trigger: "issues_opened",
        issue_number: 3,
        body: "original body",
      },
    });
    vi.mocked(resolvePayload).mockReturnValue(payload);
    vi.mocked(resolveBody).mockResolvedValueOnce("resolved body");

    await main();

    expect(payload.event.body).toBe("resolved body");
    expect(payload.prompt).toBe("Request: resolved body");
  });

  it("clears OIDC env vars when shell is not enabled", async () => {
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "https://oidc");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "tok");

    await main();

    expect(process.env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
  });

  // enabling the shell widens the command surface; it must not hand the agent
  // the ability to mint OIDC tokens. resolveTokens() stashes the creds first, so
  // mid-run re-mint and keyless evidence signing still work after the scrub.
  it("clears OIDC env vars when shell IS enabled too", async () => {
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "https://oidc");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "tok");
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ shell: "enabled" }));

    await main();

    expect(process.env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
  });
});

describe("main – Anthropic federation", () => {
  it("starts it with the OIDC credentials read before they are dropped, after model routing, for the route it chose", async () => {
    vi.mocked(resolveRunModel).mockImplementation(async () => ({
      model: "anthropic/claude-sonnet-4-5",
      effectiveSlug: "anthropic/claude-sonnet-4-5",
      agent,
      warnings: [],
    }));

    await main();

    expect(startAnthropicFederation).toHaveBeenCalledWith({
      creds: { requestUrl: "https://oidc/?v=1", requestToken: "req-tok" },
      route: { agent: "opencode", model: "anthropic/claude-sonnet-4-5", managedProxy: false },
    });
    const startedAt = vi.mocked(startAnthropicFederation).mock.invocationCallOrder[0] ?? -Infinity;
    expect(startedAt).toBeGreaterThan(
      vi.mocked(resolveRunModel).mock.invocationCallOrder[0] ?? Infinity,
    );
    // and before the tool plane the agent runs against is built
    expect(startedAt).toBeLessThan(
      vi.mocked(startMcpHttpServer).mock.invocationCallOrder[0] ?? -Infinity,
    );
  });

  it("tells it when the managed proxy engaged, so it leaves the proxy's own token alone", async () => {
    vi.mocked(resolveRunModel).mockImplementation(async () => {
      // what the managed route does when it engages
      vi.mocked(hasManagedProxySession).mockReturnValueOnce(true);
      return {
        model: "anthropic/claude-sonnet-4-5",
        effectiveSlug: undefined,
        agent,
        warnings: [],
      };
    });

    await main();

    expect(startAnthropicFederation).toHaveBeenCalledWith(
      expect.objectContaining({ route: expect.objectContaining({ managedProxy: true }) }),
    );
  });

  it("fails the run, with its words, when federation cannot start", async () => {
    vi.mocked(startAnthropicFederation).mockRejectedValueOnce(
      new Error("Anthropic federation is not set up: the job has no OIDC request credentials."),
    );

    const result = await main();

    expect(result.success).toBe(false);
    expect(result).toMatchObject({
      error: expect.stringContaining("Anthropic federation is not set up"),
    });
    expect(agent.run).not.toHaveBeenCalled();
  });
});

describe("main – BYOK model gate", () => {
  it("passes payload.model, the authority set, and the repo into resolveRunModel", async () => {
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ model: "anthropic/claude-opus" }));

    await main();

    // main delegates the slug→harness→fallback→validate decision to
    // resolveRunModel; the provider-key probe + agent-name plumbing it asserts
    // on live in modelResolver.test.ts / agent.test.ts, not here.
    expect(resolveRunModel).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: "anthropic/claude-opus",
        authorized: expect.any(Set),
        repo: { owner: "octo", name: "repo" },
      }),
    );
  });

  it("falls back to the free model with a warning and records modelFallback", async () => {
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ model: "google/gemini-3" }));
    vi.mocked(resolveRunModel).mockResolvedValueOnce({
      model: "opencode/big-pickle",
      effectiveSlug: "opencode/big-pickle",
      agent,
      fallback: { from: "google/gemini-3", to: "opencode/big-pickle" },
      warnings: ["» fell back from google/gemini-3 to opencode/big-pickle"],
    });

    const result = await main();

    expect(result.success).toBe(true);
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining("fell back from google/gemini-3 to opencode/big-pickle"),
    );
    expect(getToolState().modelFallback).toEqual({ from: "google/gemini-3" });
    expect(getToolState().model).toBe("opencode/big-pickle");
    // the agent runs with the fallback model the resolver returned
    expect(lastRunParams(agent).resolvedModel).toBe("opencode/big-pickle");
  });

  it("fails a run the free model may not serve with the three ways out, when it is not a review", async () => {
    vi.mocked(resolvePayload).mockReturnValue(
      makePayload({ model: "google/gemini-3", allowFreeModel: false }),
    );
    vi.mocked(resolveRunModel).mockResolvedValueOnce({
      model: "opencode/big-pickle",
      effectiveSlug: "opencode/big-pickle",
      agent,
      fallback: { from: "google/gemini-3", to: "opencode/big-pickle" },
      warnings: [],
    });

    const result = await main();

    expect(result.success).toBe(false);
    expect(result.error).toContain("The free hosted model is not used here:");
    expect(result.error).toContain("allow_free_model: true");
    expect(agent.run).not.toHaveBeenCalled();
  });

  it("fails loudly when the gate rejects an unavailable model", async () => {
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ model: "google/wrong-id" }));
    // resolveModelWithGating throws the actionable authorized-model list on the
    // `unavailable` decision; resolveRunModel propagates it.
    vi.mocked(resolveRunModel).mockRejectedValueOnce(new Error("unavailable-error"));

    const result = await main();

    expect(result).toEqual({ success: false, error: "unavailable-error" });
    expect(agent.run).not.toHaveBeenCalled();
    // the gate throws before toolContext exists → no artifact persistence here
    expect(persistRunArtifacts).not.toHaveBeenCalled();
    expect(renderRunError).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: "unavailable-error" }),
    );
    expect(writeRunErrorOutputs).toHaveBeenCalledOnce();
  });

  it("materializes vertex credentials and denies their dir to the agent", async () => {
    const creds = {
      secretDir: "/tmp/vertex-secret",
    } as unknown as VertexCredentials;
    vi.mocked(materializeVertexCredentials).mockReturnValueOnce(creds);
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ model: "google/gemini-3" }));
    vi.mocked(resolveRunModel).mockResolvedValueOnce({
      model: "google/gemini-3",
      effectiveSlug: "google/gemini-3",
      agent,
      warnings: [],
    });

    await main();

    expect(materializeVertexCredentials).toHaveBeenCalledWith({
      model: "google/gemini-3",
    });
    expect(lastRunParams(agent).secretDenyPaths).toEqual([
      ARKWARDEN_DATA_DIR,
      "/tmp/vertex-secret",
    ]);
    expect(cleanupVertexCredentials).toHaveBeenCalledWith(creds);
  });
});

describe("main – setup hook and package manager", () => {
  it("warns when the setup hook fails but the run continues", async () => {
    vi.mocked(executeLifecycleHook).mockResolvedValueOnce({
      warning: "setup hook failed: boom",
      failure: { kind: "exit", exitCode: 1, output: "boom" },
    } as unknown as Awaited<ReturnType<typeof executeLifecycleHook>>);

    const result = await main();

    expect(result.success).toBe(true);
    expect(log.warning).toHaveBeenCalledWith("setup hook failed: boom");
  });

  it("pins the resolved package manager into the private bin dir", async () => {
    const spec = { name: "pnpm", version: "11.0.0" } as unknown as Awaited<
      ReturnType<typeof resolvePackageManagerSpec>
    >;
    vi.mocked(resolvePackageManagerSpec).mockResolvedValueOnce(spec);

    await main();

    expect(ensurePackageManager).toHaveBeenCalledWith({
      spec,
      binDir: "/tmp/arkwarden-test/pm-bin",
    });
  });
});

describe("main – summary seeding", () => {
  it("seeds no learnings file, even with a backend configured", async () => {
    vi.mocked(isBackendConfigured).mockReturnValueOnce(true);

    const result = await main();

    expect(result.success).toBe(true);
    expect(getToolState()).not.toHaveProperty("learningsFilePath");
    expect(vi.mocked(resolveInstructions).mock.calls[0]?.[0]).not.toHaveProperty(
      "learningsFilePath",
    );
  });

  it("seeds the PR summary file when generateSummary is requested", async () => {
    vi.mocked(resolvePayload).mockReturnValue(
      makePayload({
        generateSummary: true,
        event: { trigger: "pull_request_opened", is_pr: true, issue_number: 7 },
      }),
    );
    vi.mocked(fetchPreviousSnapshot).mockResolvedValueOnce("previous snapshot");

    await main();

    expect(fetchPreviousSnapshot).toHaveBeenCalledWith(getToolContext(), 7);
    expect(seedSummaryFile).toHaveBeenCalledWith({
      tmpdir: "/tmp/arkwarden-test",
      previousSnapshot: "previous snapshot",
    });
    expect(getToolState().summaryFilePath).toBe("/tmp/summary.md");
    expect(getToolState().summarySeed).toBe("seed-bytes");
    await fireExitHandlers();
    expect(persistSummary).toHaveBeenCalledWith(getToolContext());
  });

  it("leaves summarySeed undefined when the seed read-back fails", async () => {
    vi.mocked(resolvePayload).mockReturnValue(
      makePayload({
        generateSummary: true,
        event: { trigger: "pull_request_opened", is_pr: true, issue_number: 7 },
      }),
    );
    vi.mocked(readFile).mockRejectedValueOnce(new Error("EACCES"));

    await main();

    expect(getToolState().summaryFilePath).toBe("/tmp/summary.md");
    expect(getToolState().summarySeed).toBeUndefined();
  });
});

describe("main – agent run plumbing", () => {
  it("tracks diff coverage from agent tool-use events", async () => {
    agent = makeAgent("opencode", async (params) => {
      params.onToolUse?.({ toolName: "Read", input: { file_path: "/x" } });
      params.onToolUse?.({ toolName: "Bash", input: {} });
      return { success: true };
    });
    vi.mocked(recordDiffReadFromToolUse).mockReturnValueOnce(true);

    await main();

    expect(recordDiffReadFromToolUse).toHaveBeenCalledTimes(2);
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining("diff coverage tracked from tool Read"),
    );
  });

  it("tracks diff coverage from agent tool-result events", async () => {
    agent = makeAgent("opencode", async (params) => {
      params.onToolResult?.({ toolName: "bash", input: { command: "cat x" }, output: "1|a" });
      params.onToolResult?.({ toolName: "read", input: {}, output: "" });
      return { success: true };
    });
    vi.mocked(recordDiffReadFromToolResult).mockReturnValueOnce(true);

    await main();

    expect(recordDiffReadFromToolResult).toHaveBeenCalledTimes(2);
    expect(recordDiffReadFromToolResult).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "bash", output: "1|a" }),
    );
    expect(log.debug).toHaveBeenCalledWith(
      expect.stringContaining("diff coverage tracked from bash output"),
    );
  });

  it("reports todo-tracker progress and survives report failures", async () => {
    await main();

    const call = vi.mocked(createTodoTracker).mock.calls[0];
    if (!call) throw new Error("createTodoTracker was not called");
    const onUpdate = call[0];

    await onUpdate("- [ ] item");
    expect(reportProgress).toHaveBeenCalledWith(getToolContext(), {
      body: "- [ ] item",
      liveProgress: true,
    });

    vi.mocked(reportProgress).mockRejectedValueOnce(new Error("github down"));
    await onUpdate("- [x] item");
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining("progress update failed"));
  });

  // The MCP teardown is DEFERRED into the safety-net timer rather than run on
  // the watchdog tick. Tearing it down immediately is what made the salvage
  // re-prompt in `agents/opencode.ts` useless: it landed on a dead MCP server,
  // so the recovered turn had no tools to submit its work with.
  it("arms the safety net without tearing down the MCP server", async () => {
    const dispose = vi.fn(async () => {});
    vi.mocked(startMcpHttpServer).mockResolvedValueOnce({
      url: "http://127.0.0.1:7777/mcp",
      token: "mcp-token",
      [Symbol.asyncDispose]: dispose,
    });
    agent = makeAgent("opencode", async (params) => {
      params.onActivityTimeout?.();
      params.onActivityTimeout?.(); // second call must be a no-op
      return { success: true };
    });

    const result = await main();

    expect(result.success).toBe(true);
    // only the `await using` cleanup — the handler no longer disposes.
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("inner activity timeout fired"));
  });

  it("tears down the MCP server and forces exit once the safety net elapses", async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn(async () => {});
      const forceReject = vi.fn();
      vi.mocked(startMcpHttpServer).mockResolvedValueOnce({
        url: "http://127.0.0.1:7777/mcp",
        token: "mcp-token",
        [Symbol.asyncDispose]: dispose,
      });
      vi.mocked(createProcessOutputActivityTimeout).mockReturnValueOnce({
        promise: new Promise<never>(() => {}),
        stop: vi.fn(),
        forceReject,
      });
      let release: (() => void) | undefined;
      agent = makeAgent("opencode", async (params) => {
        params.onActivityTimeout?.();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { success: true };
      });

      const resultPromise = main();
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);

      expect(dispose).toHaveBeenCalled();
      expect(forceReject).toHaveBeenCalledWith(expect.stringContaining("forcing exit"));
      release?.();
      await resultPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs when the deferred MCP stop fails", async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn(async () => {});
      dispose.mockRejectedValueOnce(new Error("already closed"));
      vi.mocked(startMcpHttpServer).mockResolvedValueOnce({
        url: "http://127.0.0.1:7777/mcp",
        token: "mcp-token",
        [Symbol.asyncDispose]: dispose,
      });
      let release: (() => void) | undefined;
      agent = makeAgent("opencode", async (params) => {
        params.onActivityTimeout?.();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { success: true };
      });

      const resultPromise = main();
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);

      expect(log.debug).toHaveBeenCalledWith(
        expect.stringContaining("mcp server stop after inner kill failed: already closed"),
      );
      release?.();
      await resultPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  // the counterpart handshake: a turn that comes back stands the net down, so a
  // run that is legitimately salvaging is never force-exited.
  it("stands the safety net down when a turn recovers", async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn(async () => {});
      const forceReject = vi.fn();
      vi.mocked(startMcpHttpServer).mockResolvedValueOnce({
        url: "http://127.0.0.1:7777/mcp",
        token: "mcp-token",
        [Symbol.asyncDispose]: dispose,
      });
      vi.mocked(createProcessOutputActivityTimeout).mockReturnValueOnce({
        promise: new Promise<never>(() => {}),
        stop: vi.fn(),
        forceReject,
      });
      let release: (() => void) | undefined;
      agent = makeAgent("opencode", async (params) => {
        params.onActivityTimeout?.();
        params.onTurnRecovered?.();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { success: true };
      });

      const resultPromise = main();
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);

      expect(forceReject).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining("safety net stood down — turn recovered"),
      );
      release?.();
      await resultPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("races only the activity timeout when --notimeout is set", async () => {
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ timeout: "none" }));

    const result = await main();

    expect(result.success).toBe(true);
    expect(agent.run).toHaveBeenCalledOnce();
  });

  it("warns and falls back to 1h on an unparseable timeout", async () => {
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ timeout: "bogus" }));

    const result = await main();

    expect(result.success).toBe(true);
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining('invalid timeout "bogus"'));
  });

  it("fails the run when the agent exceeds the configured timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(resolvePayload).mockReturnValue(makePayload({ timeout: "1s" }));
      agent = makeAgent("opencode", () => new Promise<never>(() => {}));

      const resultPromise = main();
      await vi.advanceTimersByTimeAsync(1_001);
      const result = await resultPromise;

      expect(result).toEqual({
        success: false,
        error: "agent run timed out after 1s",
      });
      expect(persistRunArtifacts).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pushes agent usage and patches the workflow run in finally", async () => {
    const usage = { agent: "opencode", inputTokens: 10, outputTokens: 4 };
    agent = makeAgent("opencode", async () => ({ success: true, usage }));
    const patch = { inputTokens: "10" } as unknown as ReturnType<typeof aggregateUsage>;
    vi.mocked(aggregateUsage).mockReturnValueOnce(patch);

    await main();

    expect(aggregateUsage).toHaveBeenCalledWith([usage]);
    expect(patchWorkflowRunFields).toHaveBeenCalledWith(getToolContext(), patch);
  });

  it("throws when output_schema is set but the agent never called set_output", async () => {
    vi.mocked(resolveOutputSchema).mockReturnValueOnce({ type: "object" });

    const result = await main();

    expect(result.success).toBe(false);
    expect(result.error).toContain("output_schema was provided but agent did not call set_output");
    expect(finalizeSuccessRun).not.toHaveBeenCalled();
  });

  it("reports the agent's own failure, not a missing set_output, when a failed run owes output", async () => {
    vi.mocked(resolveOutputSchema).mockReturnValueOnce({ type: "object" });
    agent = makeAgent("opencode", async () => ({
      success: false,
      error: "usage limit reached",
    }));

    await main();

    expect(handleAgentResult).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ error: "usage limit reached" }),
      }),
    );
  });
});

describe("main – error path", () => {
  it("renders and persists when the agent run rejects after toolContext exists", async () => {
    agent = makeAgent("opencode", async () => {
      throw new Error("agent exploded");
    });

    const result = await main();

    expect(result).toEqual({ success: false, error: "agent exploded" });
    expect(log.error).toHaveBeenCalledWith("agent exploded");
    expect(renderRunError).toHaveBeenCalledWith({
      errorMessage: "agent exploded",
      repo: { owner: "octo", name: "repo", data: {} },
      agentDiagnostic: undefined,
      thrown: new Error("agent exploded"),
    });
    expect(writeRunErrorOutputs).toHaveBeenCalledWith({
      rendered: { summary: "rendered-summary", comment: "rendered-comment" },
      toolState: getToolState(),
      // no mode pinned or selected and no show_findings: annotated as `auto` outside a tidy mode
      presentation: { mode: undefined, showFindings: undefined },
    });
    expect(persistRunArtifacts).toHaveBeenCalledWith(getToolContext());
    const tracker = vi.mocked(createTodoTracker).mock.results[0]?.value as TodoTracker;
    expect(tracker.cancel).toHaveBeenCalled();
    expect(killTrackedChildren).toHaveBeenCalled();
  });

  it("hands the error path the required controls, so the findings gate it emits applies them", async () => {
    vi.mocked(resolvePayload).mockReturnValue(makePayload({ requiredControls: ["A.5.1"] }));
    agent = makeAgent("opencode", async () => {
      throw new Error("agent exploded");
    });

    await main();

    expect(writeRunErrorOutputs).toHaveBeenCalledWith(
      expect.objectContaining({ requiredControls: ["A.5.1"] }),
    );
  });

  it("skips artifact persistence when the failure precedes toolContext", async () => {
    vi.mocked(setupGit).mockRejectedValueOnce(new Error("git setup failed"));

    const result = await main();

    expect(result).toEqual({ success: false, error: "git setup failed" });
    expect(persistRunArtifacts).not.toHaveBeenCalled();
    expect(agent.run).not.toHaveBeenCalled();
  });

  it("uses a generic message for non-Error throws", async () => {
    vi.mocked(setupGit).mockRejectedValueOnce("string failure");

    const result = await main();

    expect(result).toEqual({ success: false, error: "unknown error occurred" });
  });
});

// the post hook stands down only when the engine's own terminal event was accepted by the Cloud:
// a POST that failed, or was never sent, leaves the trail for the hook to close.
describe("main – closing the activity trail", () => {
  it.each([
    ["accepted", true],
    ["not accepted (a 5xx, a dropped request, or nothing sent)", false],
  ])(
    "on success, stands the post hook down only if the completed event was %s",
    async (_label, sent) => {
      vi.mocked(emitTerminalActivity).mockResolvedValue(sent);

      await main();

      expect(emitTerminalActivity).toHaveBeenCalledWith(getToolContext(), {
        phase: "completed",
        message: expect.any(String),
      });
      expect(markRunTerminalReported).toHaveBeenCalledTimes(sent ? 1 : 0);
    },
  );

  it.each([
    ["accepted", true],
    ["not accepted (a 5xx, a dropped request, or nothing sent)", false],
  ])(
    "on a handled failure, stands the post hook down only if the failed event was %s",
    async (_label, sent) => {
      vi.mocked(emitTerminalActivity).mockResolvedValue(sent);
      agent = makeAgent("opencode", async () => {
        throw new Error("agent exploded");
      });

      await main();

      expect(emitTerminalActivity).toHaveBeenCalledWith(getToolContext(), {
        phase: "failed",
        message: "agent exploded",
      });
      expect(markRunTerminalReported).toHaveBeenCalledTimes(sent ? 1 : 0);
    },
  );

  // a run the agent FAILED (or that a gate then failed) must close its trail as `failed`: a
  // `completed` line would also make the post hook stand down and leave a red job reading as done.
  it.each([
    ["the agent failed", "agent failed"],
    ["block_on_inconclusive fails an otherwise successful run", "block_on_inconclusive: gate"],
  ])("closes the trail as failed when %s", async (label, error) => {
    vi.mocked(emitTerminalActivity).mockResolvedValue(true);
    if (label === "the agent failed") {
      agent = makeAgent("opencode", async () => ({ success: false, error }));
      vi.mocked(handleAgentResult).mockResolvedValueOnce({ success: false, error });
    } else {
      vi.mocked(resolvePayload).mockReturnValue(makePayload({ blockOnInconclusive: true }));
      vi.mocked(inconclusiveGateFailure).mockReturnValueOnce(error);
    }

    const result = await main();

    expect(result.success).toBe(false);
    const phases = vi.mocked(emitTerminalActivity).mock.calls.map(([, event]) => event.phase);
    expect(phases).toEqual(["failed"]);
    expect(vi.mocked(emitTerminalActivity).mock.calls.at(-1)?.[1]).toEqual({
      phase: "failed",
      message: expect.stringContaining(error),
    });
    expect(markRunTerminalReported).toHaveBeenCalledTimes(1);
  });

  it("does not stand the post hook down when the failed event was not accepted", async () => {
    vi.mocked(emitTerminalActivity).mockResolvedValue(false);
    vi.mocked(handleAgentResult).mockResolvedValueOnce({ success: false, error: "agent failed" });

    await main();

    expect(markRunTerminalReported).not.toHaveBeenCalled();
  });

  it("leaves the trail to the post hook when the run dies before a tool context exists", async () => {
    vi.mocked(emitTerminalActivity).mockResolvedValue(true);
    vi.mocked(setupGit).mockRejectedValueOnce(new Error("git setup failed"));

    await main();

    expect(emitTerminalActivity).not.toHaveBeenCalled();
    expect(markRunTerminalReported).not.toHaveBeenCalled();
  });
});

describe("main – the git askpass server", () => {
  it("writes its scripts into a private directory of its own under the run's temp dir", async () => {
    await main();

    expect(mkdtempSync).toHaveBeenCalledWith(join("/tmp/arkwarden-test", ASKPASS_DIR_PREFIX));
    expect(startGitAuthServer).toHaveBeenCalledWith(
      `${join("/tmp/arkwarden-test", ASKPASS_DIR_PREFIX)}XXXXXX`,
      expect.anything(),
    );
  });
});

describe("main – customer PR review entry", () => {
  const pr = {
    number: 42,
    action: "opened",
    draft: false,
    fork: false,
    baseSha: "2".repeat(40),
    headSha: "1".repeat(40),
    baseRef: "main",
  };
  // no base commit exists in this repo, so the changed-files check reads
  // "unknown" and never skips — the kind is decided by draft/fork alone.
  const reviewPayload = (overrides: Partial<typeof pr>) =>
    makePayload({ mode: "TerraformCodeReview", pullRequest: { ...pr, ...overrides } });

  it("a fork PR makes no model call and mints no credential", async () => {
    vi.mocked(resolvePayload).mockReturnValue(reviewPayload({ fork: true }));

    expect(await main()).toEqual({ success: true });

    expect(runReviewWithoutAgent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "scan-only" }),
      expect.anything(),
    );
    expect(resolveTokens).not.toHaveBeenCalled();
    expect(resolveRunModel).not.toHaveBeenCalled();
    expect(agent.run).not.toHaveBeenCalled();
  });

  it("a same-repo PR the free model may not serve is reviewed without a model", async () => {
    vi.mocked(resolvePayload).mockReturnValue(reviewPayload({}));
    vi.mocked(resolveRunModel).mockResolvedValueOnce({
      model: "opencode/big-pickle",
      effectiveSlug: "opencode/big-pickle",
      agent,
      fallback: { from: "google/gemini-3", to: "opencode/big-pickle" },
      warnings: [],
    });
    vi.mocked(resolvePayload).mockReturnValue({ ...reviewPayload({}), allowFreeModel: false });

    expect(await main()).toEqual({ success: true });

    expect(runReviewWithoutAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "scan-only",
        withoutModel: expect.stringContaining("allow_free_model: true"),
      }),
      expect.anything(),
    );
    expect(agent.run).not.toHaveBeenCalled();
  });

  it("a draft PR is skipped before anything runs", async () => {
    vi.mocked(resolvePayload).mockReturnValue(reviewPayload({ draft: true }));

    await main();

    expect(runReviewWithoutAgent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "skip" }),
      expect.anything(),
    );
    expect(agent.run).not.toHaveBeenCalled();
  });

  it("a same-repo PR is reviewed, with its base scanned for the delta", async () => {
    vi.mocked(resolvePayload).mockReturnValue(reviewPayload({}));

    await main();

    expect(runReviewWithoutAgent).not.toHaveBeenCalled();
    expect(captureGateScan).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({ number: 42 }),
    );
    // the history is there before the scan, fetched with the run's git token
    const request = vi.mocked(fetchReviewHistory).mock.calls[0]?.[0];
    expect(request?.token()).toBe("git-token");
    expect(vi.mocked(fetchReviewHistory).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(captureGateScan).mock.invocationCallOrder[0] ?? 0,
    );
    expect(agent.run).toHaveBeenCalledOnce();
  });

  it("any other run scans its head only", async () => {
    await main();
    expect(captureGateScan).toHaveBeenCalledWith(expect.anything(), undefined, undefined);
  });
});
