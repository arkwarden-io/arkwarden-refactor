import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createTokenQuota, TokenQuotaExceededError } from "@arkwarden/models/tokenQuota";
import {
  type AssistantMessage,
  createOpencodeClient,
  type EventSubscribeResponse,
  type OpencodeClient,
  type Part,
} from "@opencode-ai/sdk/v2";
import { fetch as undiciFetch } from "undici";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallCapExceededError, createCallCap } from "#app/agents/callCap";
import { DispatchRecorder } from "#app/agents/dispatchMetrics";
import {
  bootOpencodeServer,
  buildSecurityConfig,
  buildUsage,
  consumeEvents,
  describeServerExit,
  dispatchEvent,
  extractTextFromParts,
  formatPartDuration,
  formatPromptError,
  newTurn,
  opencode,
  parseModel,
  processTerminalToolPart,
  type RunnerContext,
  runPromptTurn,
  runTurnGuarded,
  startInnerActivityWatchdog,
  TRANSPORT_RESUME_PROMPT,
} from "#app/agents/opencode";
import { ARKWARDEN_OPENCODE_GATE_PLUGIN_FILENAME } from "#app/agents/opencodePlugin";
import { runPostRunRetryLoop } from "#app/agents/postRun";
import { REVIEWER_AGENT_NAME } from "#app/agents/reviewer";
import { SessionLabeler } from "#app/agents/sessionLabeler";
import type { AgentRunContext } from "#app/agents/shared";
import { PRODUCT_NAME } from "#app/brand";
import { ASKPASS_DIR_PREFIX } from "#app/mcp/harnessSeal";
import type { ToolState } from "#app/toolState";
import { installCodexAuth } from "#app/utils/agent/codexHome";
import { seedModelsCatalog } from "#app/utils/agent/openCodeCatalog";
import { log } from "#app/utils/cli";
import {
  AGENT_ACTIVITY_TIMEOUT_MS,
  AGENT_FIRST_EVENT_TIMEOUT_MS,
  watchdogBudgetMs,
} from "#app/utils/cloud/activity";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";
import { OPENTOFU_MCP_URL } from "#app/utils/setup/opentofuMcp";
import { TERRAFORM_MCP_IMAGE } from "#app/utils/setup/terraformMcp";
import { setTranscriptNamed } from "#app/utils/transcriptDetail";

// the harness spawns the opencode server binary directly — fake the child
// process so tests never start a real subprocess on any OS.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});
// the SDK client talks loopback HTTP — replace with a scriptable fake.
vi.mock("@opencode-ai/sdk/v2", () => ({ createOpencodeClient: vi.fn() }));
// undici Agent would open real sockets; the fetch override is exercised
// directly against the mock.
vi.mock("undici", () => {
  class FakeUndiciAgent {
    options: unknown;
    close = vi.fn(async () => {});
    constructor(options: unknown) {
      this.options = options;
    }
  }
  return {
    Agent: FakeUndiciAgent,
    fetch: vi.fn(async () => new Response("ok")),
  };
});
// CLI install hits the npm registry.
vi.mock("#app/agents/opencodeShared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/agents/opencodeShared")>();
  return {
    ...actual,
    installOpencodeCli: vi.fn(async () => "/fake/bin/opencode.exe"),
  };
});
// the retry loop shells out to git via collectPostRunIssues — passthrough.
vi.mock("#app/agents/postRun", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/agents/postRun")>();
  return { ...actual, runPostRunRetryLoop: vi.fn() };
});
// codex auth materialization touches /var/lib in CI.
vi.mock("#app/utils/agent/codexHome", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/agent/codexHome")>();
  return { ...actual, installCodexAuth: vi.fn(() => null) };
});
// the model catalogue is downloaded over the network; the harness only has to ask for it.
vi.mock("#app/utils/agent/openCodeCatalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/agent/openCodeCatalog")>();
  return { ...actual, seedModelsCatalog: vi.fn(async () => true) };
});
// skills install writes into the fake HOME.
vi.mock("#app/utils/prompt/skills", () => ({ installBundledSkills: vi.fn() }));
// terraform-mcp-server resolution probes for docker — pin it per test via the
// mutable state (a plain closure, so mock resets can't wipe the default).
const terraformMcpState = vi.hoisted(() => ({
  resolution: { kind: "disabled" } as {
    kind: string;
    command?: string;
    args?: string[];
  },
}));
vi.mock("#app/utils/setup/terraformMcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/setup/terraformMcp")>();
  return { ...actual, resolveTerraformMcp: () => terraformMcpState.resolution };
});
// child tracking installs process-wide signal handlers.
vi.mock("@arkwarden/sandbox/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/subprocess")>();
  return { ...actual, trackChild: vi.fn(), untrackChild: vi.fn() };
});
// the SSE reconnect loop and the prompt transport retry sleep between
// attempts — make the backoff instant so retry tests don't wait out real
// delays.
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(async () => {}) };
});

const nodeSpawnMock = vi.mocked(nodeSpawn);
const createOpencodeClientMock = vi.mocked(createOpencodeClient);
const undiciFetchMock = vi.mocked(undiciFetch);
const runPostRunRetryLoopMock = vi.mocked(runPostRunRetryLoop);
const installCodexAuthMock = vi.mocked(installCodexAuth);

const MCP_URL = "http://127.0.0.1:7777/mcp";
const MCP_TOKEN = "test-mcp-token";

function makeCtx(): AgentRunContext {
  // buildSecurityConfig reads ctx.mcpServerUrl + ctx.mcpServerToken + ctx.payload.
  return {
    mcpServerUrl: MCP_URL,
    mcpServerToken: MCP_TOKEN,
    payload: { terraformMcp: false },
  } as unknown as AgentRunContext;
}

interface ParsedSecurityConfig {
  permission: Record<string, string>;
  mcp: Record<
    string,
    {
      type: string;
      url?: string;
      timeout?: number;
      command?: string[];
      enabled?: boolean;
    }
  >;
  agent: Record<string, { mode?: string; prompt?: string }>;
  provider: Record<string, { npm?: string; models?: Record<string, unknown> }>;
  model?: string;
  enabled_providers?: string[];
}

function parseConfig(model: string | undefined): ParsedSecurityConfig {
  return JSON.parse(buildSecurityConfig(makeCtx(), model)) as ParsedSecurityConfig;
}

describe("buildSecurityConfig", () => {
  // bash stays listed ("ask", blocked by the gate plugin) where Zen or Go can be
  // reached: their free tier rejects a request whose tool list lacks it.
  it.each([["opencode/big-pickle"], ["opencode-go/glm-5"]])(
    "lists native bash, never allowed, on the %s gateway route",
    (model) => {
      expect(parseConfig(model).permission.bash).toBe("ask");
    },
  );

  it.each([
    ["anthropic/claude-opus-4-7"],
    ["openai/gpt-5.5"],
    ["openrouter/anthropic/claude-sonnet-5.5"],
    ["amazon-bedrock/anthropic.claude-sonnet-4"],
  ])("leaves native bash out on the %s route, where nothing demands it", (model) => {
    expect(parseConfig(model).permission.bash).toBe("deny");
  });

  it("keeps native bash listed but never allowed, and allows the file/web surfaces", () => {
    const config = parseConfig(undefined);
    expect(config.permission).toEqual({
      bash: "ask",
      edit: "allow",
      read: "allow",
      webfetch: "allow",
      external_directory: "allow",
      skill: "allow",
    });
  });

  it("injects the arkwarden MCP server with the extended tool timeout and bearer auth", () => {
    const config = parseConfig(undefined);
    expect(config.mcp.arkwarden).toEqual({
      type: "remote",
      url: MCP_URL,
      // env-expansion placeholder — opencode resolves {env:VAR} from its env.
      headers: { Authorization: "Bearer {env:ARKWARDEN_MCP_TOKEN}" },
      timeout: 300_000,
    });
  });

  it("omits the terraform MCP server by default", () => {
    expect(parseConfig(undefined).mcp.terraform).toBeUndefined();
  });

  it("registers the terraform MCP server as a local stdio command when available", () => {
    terraformMcpState.resolution = {
      kind: "available",
      command: "docker",
      args: ["run", "-i", "--rm", TERRAFORM_MCP_IMAGE, "--toolsets=registry"],
    };
    try {
      const config = parseConfig(undefined);
      expect(config.mcp.terraform).toEqual({
        type: "local",
        command: ["docker", "run", "-i", "--rm", TERRAFORM_MCP_IMAGE, "--toolsets=registry"],
        enabled: true,
      });
      // the arkwarden server is unaffected by the second registration.
      expect(config.mcp.arkwarden).toEqual({
        type: "remote",
        url: MCP_URL,
        headers: { Authorization: "Bearer {env:ARKWARDEN_MCP_TOKEN}" },
        timeout: 300_000,
      });
    } finally {
      terraformMcpState.resolution = { kind: "disabled" };
    }
  });

  it("omits the opentofu MCP server by default", () => {
    expect(parseConfig(undefined).mcp.opentofu).toBeUndefined();
  });

  it("registers the opentofu MCP server as a remote HTTP endpoint when opted in", () => {
    const ctx = {
      mcpServerUrl: MCP_URL,
      mcpServerToken: MCP_TOKEN,
      payload: { opentofuMcp: true },
    } as unknown as AgentRunContext;
    const config = JSON.parse(buildSecurityConfig(ctx, undefined)) as ParsedSecurityConfig;
    expect(config.mcp.opentofu).toEqual({
      type: "remote",
      url: OPENTOFU_MCP_URL,
      enabled: true,
    });
    // no docker command, and terraform is left off (independent opt-ins).
    expect(config.mcp.terraform).toBeUndefined();
  });

  it("registers the reviewer subagent", () => {
    const config = parseConfig(undefined);
    const reviewer = config.agent[REVIEWER_AGENT_NAME];
    expect(reviewer?.mode).toBe("subagent");
    expect(reviewer?.prompt?.length ?? 0).toBeGreaterThan(0);
  });

  it("omits model and enabled_providers when no model resolved", () => {
    const config = parseConfig(undefined);
    expect(config.model).toBeUndefined();
    expect(config.enabled_providers).toBeUndefined();
  });

  it("pins the model and restricts enabled_providers to its provider", () => {
    const config = parseConfig("anthropic/claude-opus-4-7");
    expect(config.model).toBe("anthropic/claude-opus-4-7");
    expect(config.enabled_providers).toEqual(["anthropic"]);
  });

  it("lowercases the provider id for enabled_providers", () => {
    expect(parseConfig("OpenAI/gpt-5.5").enabled_providers).toEqual(["openai"]);
  });

  it("sets no enabled_providers for a model without a provider prefix", () => {
    const config = parseConfig("gemini-2.5-pro");
    expect(config.model).toBe("gemini-2.5-pro");
    expect(config.enabled_providers).toBeUndefined();
  });

  it("does not pin an openrouter provider override for moonshot models", () => {
    // the old kimi-k2.6 duplicate-tool-call stall is fixed in opencode's
    // bundled provider (the fix landed for opencode ≥1.16.2); redeclaring the
    // openrouter provider here would only force an on-demand Npm.add and
    // discard opencode's own OPENROUTER_API_KEY auto-detection. see the NOTE
    // in opencode.ts buildSecurityConfig.
    const moonshot = parseConfig("openrouter/moonshotai/kimi-k2.6");
    expect(moonshot.enabled_providers).toEqual(["openrouter"]);
    expect(moonshot.provider.openrouter).toBeUndefined();

    const other = parseConfig("openrouter/qwen/qwen3-coder");
    expect(other.provider.openrouter).toBeUndefined();
  });

  it("always carries the gemini high-thinking overrides", () => {
    const config = parseConfig("anthropic/claude-opus-4-7");
    expect(config.provider.google).toBeDefined();
  });

  describe("customer gateway", () => {
    type Gateway = { options?: { baseURL?: string } };

    it("re-points the model's provider at OPENAI_BASE_URL, trailing slash trimmed", () => {
      vi.stubEnv("OPENAI_BASE_URL", "https://gw.example.com/v1/");
      const config = parseConfig("openai/gpt-5.6-sol");
      expect((config.provider.openai as Gateway).options?.baseURL).toBe(
        "https://gw.example.com/v1",
      );
      expect(config.provider.google).toBeDefined();
    });

    // ANTHROPIC_BASE_URL is a bare host by convention, but @ai-sdk/anthropic
    // joins only `/messages` onto its baseURL.
    it("restores /v1 for the anthropic SDK", () => {
      vi.stubEnv("ANTHROPIC_BASE_URL", "https://gw.example.com");
      const config = parseConfig("anthropic/claude-opus-4-7");
      expect((config.provider.anthropic as Gateway).options?.baseURL).toBe(
        "https://gw.example.com/v1",
      );
    });

    it("does not double a /v1 the anthropic gateway URL already carries", () => {
      vi.stubEnv("ANTHROPIC_BASE_URL", "https://gw.example.com/v1/");
      const config = parseConfig("anthropic/claude-opus-4-7");
      expect((config.provider.anthropic as Gateway).options?.baseURL).toBe(
        "https://gw.example.com/v1",
      );
    });

    it("leaves other providers alone", () => {
      vi.stubEnv("OPENAI_BASE_URL", "https://gw.example.com/v1");
      const config = parseConfig("anthropic/claude-opus-4-7");
      expect(config.provider.openai).toBeUndefined();
      expect(config.provider.anthropic).toBeUndefined();
    });
  });

  it("injects the openai-compatible custom provider block for a byok endpoint", () => {
    const saved = {
      url: process.env.OPENAI_COMPATIBLE_BASE_URL,
      key: process.env.OPENAI_COMPATIBLE_API_KEY,
      id: process.env.OPENAI_COMPATIBLE_MODEL_ID,
    };
    try {
      process.env.OPENAI_COMPATIBLE_BASE_URL = "http://localhost:11434/v1";
      process.env.OPENAI_COMPATIBLE_API_KEY = "sk-local";
      process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
      const config = parseConfig("openai-compatible/llama3.1");
      expect(config.enabled_providers).toEqual(["openai-compatible"]);
      const block = config.provider["openai-compatible"] as {
        npm?: string;
        options?: { baseURL?: string; apiKey?: string };
        models?: Record<string, unknown>;
      };
      expect(block?.npm).toBe("@ai-sdk/openai-compatible");
      expect(block?.options?.baseURL).toBe("http://localhost:11434/v1");
      expect(block?.options?.apiKey).toBe("sk-local");
      expect(block?.models?.["llama3.1"]).toBeDefined();
    } finally {
      const restore = (name: string, value: string | undefined) => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      };
      restore("OPENAI_COMPATIBLE_BASE_URL", saved.url);
      restore("OPENAI_COMPATIBLE_API_KEY", saved.key);
      restore("OPENAI_COMPATIBLE_MODEL_ID", saved.id);
    }
  });
});

describe("parseModel", () => {
  it("splits provider/model into the SDK prompt shape", () => {
    expect(parseModel("anthropic/claude-opus-4-7")).toEqual({
      providerID: "anthropic",
      modelID: "claude-opus-4-7",
    });
  });

  it("keeps everything after the first slash in the modelID", () => {
    expect(parseModel("openrouter/moonshotai/kimi-k2.6")).toEqual({
      providerID: "openrouter",
      modelID: "moonshotai/kimi-k2.6",
    });
  });

  it("returns undefined for undefined, bare, and leading-slash values", () => {
    expect(parseModel(undefined)).toBeUndefined();
    expect(parseModel("claude-opus-4-7")).toBeUndefined();
    expect(parseModel("/oops")).toBeUndefined();
  });
});

describe("extractTextFromParts", () => {
  function textOnlyPart(text: string): Part {
    return { type: "text", text } as unknown as Part;
  }

  it("returns undefined for missing or text-free parts", () => {
    expect(extractTextFromParts(undefined)).toBeUndefined();
    expect(extractTextFromParts([])).toBeUndefined();
    expect(extractTextFromParts([{ type: "step-start" } as unknown as Part])).toBeUndefined();
    expect(extractTextFromParts([textOnlyPart("")])).toBeUndefined();
  });

  it("joins text parts and skips non-text parts", () => {
    const parts = [
      textOnlyPart("first"),
      { type: "step-start" } as unknown as Part,
      textOnlyPart("second"),
    ];
    expect(extractTextFromParts(parts)).toBe("first\nsecond");
  });
});

describe("formatPromptError", () => {
  it("passes strings through", () => {
    expect(formatPromptError("boom")).toBe("boom");
  });

  it("prefers message, then error.message, then JSON", () => {
    expect(formatPromptError({ message: "top-level" })).toBe("top-level");
    expect(formatPromptError({ error: { message: "nested" } })).toBe("nested");
    expect(formatPromptError({ data: { code: 500 } })).toBe('{"data":{"code":500}}');
  });

  it("stringifies primitives and unserializable objects", () => {
    expect(formatPromptError(42)).toBe("42");
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(formatPromptError(circular)).toBe("[object Object]");
  });
});

describe("formatPartDuration", () => {
  it("returns an empty string when timing is missing or non-positive", () => {
    expect(formatPartDuration(undefined)).toBe("");
    expect(formatPartDuration({ start: 100 })).toBe("");
    expect(formatPartDuration({ start: 100, end: 100 })).toBe("");
    expect(formatPartDuration({ start: 200, end: 100 })).toBe("");
  });

  it("renders the duration in seconds", () => {
    expect(formatPartDuration({ start: 0, end: 1500 })).toBe(" (1.5s)");
  });
});

// ── in-process SDK harness ──────────────────────────────────────────────────────

const ORCH_SESSION = "ses_orch";
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** ChildProcess stand-in: EventEmitter with stdout/stderr streams and a kill
 * that emits `close` on the next tick (matching async signal delivery). */
class FakeChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid = 424242;
  killed = false;
  // real Node children expose null exitCode/signalCode while running and set
  // one on exit; close() reads these to detect an already-dead process.
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((signal?: NodeJS.Signals | number): boolean => {
    this.killed = true;
    setImmediate(() => {
      this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      this.emit("close", null, this.signalCode);
    });
    return true;
  });
}

function stubSpawnedProcess(proc: FakeChildProcess): void {
  nodeSpawnMock.mockImplementation(() => proc as unknown as ReturnType<typeof nodeSpawn>);
}

/** route process-group kills to the per-child fallback (no real signals). */
function stubProcessKill(): void {
  vi.spyOn(process, "kill").mockImplementation((pid: number) => {
    if (pid < 0) {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    }
    return true;
  });
}

interface FakeClient {
  session: {
    create: ReturnType<typeof vi.fn>;
    prompt: ReturnType<typeof vi.fn>;
    messages: ReturnType<typeof vi.fn>;
    abort: ReturnType<typeof vi.fn>;
  };
  event: { subscribe: ReturnType<typeof vi.fn> };
}

function makeClient(): FakeClient {
  return {
    session: {
      create: vi.fn(async () => ({ data: { id: ORCH_SESSION } })),
      prompt: vi.fn(async () => ({
        data: { info: assistantInfo(), parts: [] },
      })),
      messages: vi.fn(async () => ({ data: [] })),
      abort: vi.fn(async () => ({ data: true })),
    },
    event: {
      subscribe: vi.fn(async () => ({ stream: (async function* () {})() })),
    },
  };
}

function assistantInfo(overrides?: Record<string, unknown>): AssistantMessage {
  return {
    id: "msg_assistant",
    sessionID: ORCH_SESSION,
    role: "assistant",
    time: { created: Date.now() },
    parentID: "",
    modelID: "claude-opus-4-7",
    providerID: "anthropic",
    mode: "build",
    agent: "general",
    path: { cwd: "/", root: "/" },
    cost: 0.1,
    tokens: {
      input: 50,
      output: 9,
      reasoning: 0,
      cache: { read: 3, write: 4 },
    },
    ...overrides,
  } as unknown as AssistantMessage;
}

function makeRunnerCtx(client: FakeClient, overrides?: Partial<RunnerContext>): RunnerContext {
  const labeler = new SessionLabeler();
  labeler.labelFor(ORCH_SESSION);
  return {
    client: client as unknown as OpencodeClient,
    sessionID: ORCH_SESSION,
    label: PRODUCT_NAME,
    orchestratorSessionID: ORCH_SESSION,
    labeler,
    toolState: {
      dispatchMetrics: new DispatchRecorder(),
    } as unknown as ToolState,
    todoTracker: undefined,
    onActivityTimeout: undefined,
    onToolUse: undefined,
    currentTurn: null,
    eventCount: 0,
    lastEventAt: performance.now(),
    promptMessageID: undefined,
    taskDispatchByCallID: new Map(),
    loggedToolCallIDs: new Set(),
    mcpToolCalls: 0,
    lastTodoUpdateEndMs: 0,
    recentStderr: [],
    diagnostic: {
      label: PRODUCT_NAME,
      recentStderr: [],
      lastProviderError: undefined,
      eventCount: 0,
      idleSec: undefined,
      sawModelOutput: false,
    },
    tokenQuota: undefined,
    tokenQuotaExceeded: false,
    costQuota: undefined,
    costQuotaExceeded: false,
    ...overrides,
  };
}

function makeTodoTracker(): TodoTracker & {
  update: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
} {
  return {
    enabled: true,
    update: vi.fn(),
    cancel: vi.fn(),
    flush: vi.fn(async () => {}),
  } as unknown as TodoTracker & {
    update: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    flush: ReturnType<typeof vi.fn>;
  };
}

function sdkTextPart(text: string, sessionID = ORCH_SESSION, end?: number): Part {
  return {
    id: `prt_${text.slice(0, 8)}`,
    sessionID,
    messageID: "msg_1",
    type: "text",
    text,
    time: { start: 1, ...(end === undefined ? {} : { end }) },
  } as unknown as Part;
}

type ToolPartShape = Extract<Part, { type: "tool" }>;

function sdkToolPart(params: {
  tool: string;
  callID: string;
  sessionID?: string;
  status: "pending" | "running" | "completed" | "error";
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  /** server-side completion time — drives the todowrite ordering guard. */
  end?: number;
}): ToolPartShape {
  const state =
    params.status === "completed"
      ? {
          status: "completed",
          input: params.input ?? {},
          output: params.output ?? "",
          title: "title",
          metadata: {},
          time: { start: 1, end: params.end ?? 2 },
        }
      : params.status === "error"
        ? {
            status: "error",
            input: params.input ?? {},
            error: params.error ?? "tool exploded",
            time: { start: 1, end: params.end ?? 2 },
          }
        : params.status === "running"
          ? { status: "running", input: params.input ?? {}, time: { start: 1 } }
          : { status: "pending" };
  return {
    id: `prt_${params.callID}`,
    sessionID: params.sessionID ?? ORCH_SESSION,
    messageID: "msg_1",
    type: "tool",
    callID: params.callID,
    tool: params.tool,
    state,
  } as unknown as ToolPartShape;
}

function partUpdated(part: Part): EventSubscribeResponse {
  return {
    type: "message.part.updated",
    properties: { part },
  } as unknown as EventSubscribeResponse;
}

function sessionErrorEvent(sessionID: string, error?: unknown): EventSubscribeResponse {
  return {
    type: "session.error",
    properties: { sessionID, error },
  } as unknown as EventSubscribeResponse;
}

describe("describeServerExit", () => {
  const GB = 1024 ** 3;

  it("names a plain exit by its code or signal", () => {
    expect(describeServerExit(1, null)).toBe("opencode server exited mid-run (code 1)");
    expect(describeServerExit(null, "SIGSEGV")).toBe("opencode server exited mid-run (SIGSEGV)");
  });

  it("blames the OOM killer for a SIGKILL and reports the cgroup limit", () => {
    expect(
      describeServerExit(null, "SIGKILL", { constrainedBytes: 2 * GB, totalBytes: 16 * GB }),
    ).toContain("this runner has 2.0 GB of memory");
  });

  it("falls back to the machine's memory when no cgroup limit applies", () => {
    expect(
      describeServerExit(null, "SIGKILL", { constrainedBytes: 0, totalBytes: 16 * GB }),
    ).toContain("this runner has 16.0 GB of memory");
    // an unlimited cgroup reads as a huge number: the machine is the smaller bound
    expect(
      describeServerExit(null, "SIGKILL", { constrainedBytes: 2 ** 62, totalBytes: 7 * GB }),
    ).toContain("this runner has 7.0 GB of memory");
  });
});

describe("bootOpencodeServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubProcessKill();
  });

  function boot(proc: FakeChildProcess) {
    stubSpawnedProcess(proc);
    return bootOpencodeServer({
      cliPath: "/fake/bin/opencode.exe",
      env: {},
      cwd: process.cwd(),
    });
  }

  it("resolves with the base URL once the listening line arrives (split across chunks)", async () => {
    const proc = new FakeChildProcess();
    const promise = boot(proc);

    proc.stderr.emit("data", Buffer.from("warming up\n"));
    proc.stdout.emit("data", Buffer.from("opencode server listen"));
    proc.stdout.emit("data", Buffer.from("ing on http://127.0.0.1:43117\nextra noise\n"));

    const handle = await promise;
    expect(handle.baseUrl).toBe("http://127.0.0.1:43117");
    expect(handle.recentStderr).toContain("warming up");
    expect(nodeSpawnMock).toHaveBeenCalledWith(
      "/fake/bin/opencode.exe",
      ["serve", "--port", "0", "--hostname", "127.0.0.1"],
      expect.objectContaining({ detached: true }),
    );

    await handle.close();
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    // idempotent: a second close must not re-kill.
    await handle.close();
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });

  it("escalates to SIGKILL when the server ignores SIGTERM for 2s", async () => {
    vi.useFakeTimers();
    try {
      const proc = new FakeChildProcess();
      const promise = boot(proc);
      proc.stdout.emit(
        "data",
        Buffer.from("opencode server listening on http://127.0.0.1:43117\n"),
      );
      const handle = await promise;

      // first kill (SIGTERM) is swallowed — no close event, killed stays false
      proc.kill.mockImplementationOnce(() => true);
      const closePromise = handle.close();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.runAllTimersAsync(); // flush the SIGKILL kill's close emission
      await closePromise;

      expect(proc.kill).toHaveBeenCalledTimes(2);
      expect(proc.kill).toHaveBeenLastCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns immediately from close() when the server already exited", async () => {
    // the crash case: the server's `close` event fired long before close() is
    // called, so awaiting `proc.once("close")` would hang forever. close() must
    // detect the dead handle via exitCode/signalCode and return without wedging
    // teardown (which runs inside the run's finally).
    const proc = new FakeChildProcess();
    const promise = boot(proc);
    proc.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:43117\n"));
    const handle = await promise;

    // simulate a crash: the process exited on its own.
    proc.exitCode = 139;
    proc.emit("close", 139, null);

    await expect(handle.close()).resolves.toBeUndefined();
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("records why the server died on its own, in the stderr tail the diagnostics quote", async () => {
    const proc = new FakeChildProcess();
    const promise = boot(proc);
    proc.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:43117\n"));
    const handle = await promise;

    proc.emit("exit", null, "SIGKILL");

    expect(handle.recentStderr.at(-1)).toMatch(
      /opencode server was killed \(SIGKILL\) mid-run, by the kernel OOM killer.*GB of memory/,
    );
  });

  it("does not report a server that close() stopped", async () => {
    const proc = new FakeChildProcess();
    const promise = boot(proc);
    proc.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:43117\n"));
    const handle = await promise;

    await handle.close();
    proc.emit("exit", null, "SIGTERM");

    expect(handle.recentStderr.join("\n")).not.toContain("exited mid-run");
  });

  it("rejects when the spawn itself errors", async () => {
    const proc = new FakeChildProcess();
    const promise = boot(proc);
    const assertion = expect(promise).rejects.toThrow(
      "failed to spawn opencode serve: ENOENT opencode",
    );
    proc.emit("error", new Error("ENOENT opencode"));
    await assertion;
  });

  it("rejects with the stderr tail when the server exits before ready", async () => {
    const proc = new FakeChildProcess();
    const promise = boot(proc);
    const assertion = expect(promise).rejects.toThrow(
      /exited before ready \(code=1 signal=null\)[\s\S]*port already in use/,
    );
    proc.stderr.emit("data", Buffer.from("port already in use\n"));
    proc.emit("close", 1, null);
    await assertion;
  });

  it("rejects after the 30s boot timeout", async () => {
    vi.useFakeTimers();
    try {
      const proc = new FakeChildProcess();
      const promise = boot(proc);
      const assertion = expect(promise).rejects.toThrow(/timed out after 30s waiting/);
      vi.advanceTimersByTime(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the transcript of a run that counts its findings", () => {
  let info: ReturnType<typeof vi.spyOn>;
  let debug: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    info = vi.spyOn(log, "info").mockImplementation(() => {});
    debug = vi.spyOn(log, "debug").mockImplementation(() => {});
  });
  afterEach(() => {
    info.mockRestore();
    debug.mockRestore();
    setTranscriptNamed(false);
  });
  const infoText = () => info.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
  const debugText = () => debug.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
  const reasoning = {
    id: "prt_r",
    sessionID: ORCH_SESSION,
    messageID: "msg_1",
    type: "reasoning",
    text: "aws_s3_bucket.logs in storage.tf is public",
    time: { start: 0, end: 2_000 },
  } as unknown as Part;
  const failed = sdkToolPart({
    tool: "read",
    callID: "call_f",
    status: "error",
    error: "no such file: modules/iam/main.tf",
  });
  const finished = (ctx: RunnerContext) => {
    ctx.taskDispatchByCallID.set("call_task", { label: "lens:security", startedAt: 0 });
    return sdkToolPart({
      tool: "task",
      callID: "call_task",
      status: "completed",
      output: "aws_iam_policy.admin grants *:*",
    });
  };

  for (const named of [false, true]) {
    it(`${named ? "names" : "keeps out of the info log"} the reasoning, a failed call's message and a subagent's words`, async () => {
      setTranscriptNamed(named);
      const ctx = makeRunnerCtx(makeClient());
      ctx.currentTurn = newTurn();
      await dispatchEvent(ctx, partUpdated(reasoning));
      processTerminalToolPart(ctx, failed, "orchestrator", true);
      processTerminalToolPart(ctx, finished(ctx), "orchestrator", true);
      for (const text of ["storage.tf", "modules/iam/main.tf", "aws_iam_policy.admin"]) {
        expect(infoText().includes(text)).toBe(named);
      }
      expect(infoText()).toContain("» thinking");
      expect(infoText()).toContain(named ? "» read(" : "» read");
      expect(infoText()).toContain(named ? "» tool call failed: " : "» tool call failed (read)");
      expect(infoText()).toContain("» subagent finished: lens:security");
      // a counted run keeps the content at debug level
      if (!named) expect(debugText()).toContain("storage.tf");
      // the turn still records the error for the retry logic
      expect(ctx.currentTurn.lastToolError).toBe("no such file: modules/iam/main.tf");
    });
  }
});

describe("dispatchEvent", () => {
  it("captures completed orchestrator text as the turn's final text", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();
    const before = ctx.lastEventAt;

    await dispatchEvent(ctx, partUpdated(sdkTextPart("the answer", ORCH_SESSION, 9)));

    expect(ctx.currentTurn.finalText).toBe("the answer");
    expect(ctx.lastEventAt).toBeGreaterThanOrEqual(before);
  });

  it("ignores text without time.end and text from subagent sessions", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();

    await dispatchEvent(ctx, partUpdated(sdkTextPart("streaming…", ORCH_SESSION)));
    expect(ctx.currentTurn.finalText).toBe("");

    await dispatchEvent(ctx, partUpdated(sdkTextPart("subagent says", "ses_sub", 9)));
    expect(ctx.currentTurn.finalText).toBe("");
  });

  it("logs reasoning parts (long ones truncated) without touching the turn", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();
    const reasoning = {
      id: "prt_r",
      sessionID: ORCH_SESSION,
      messageID: "msg_1",
      type: "reasoning",
      text: "deep thought ".repeat(40),
      time: { start: 0, end: 2_000 },
    } as unknown as Part;

    await dispatchEvent(ctx, partUpdated(reasoning));

    expect(ctx.currentTurn.finalText).toBe("");
  });

  it("aggregates step-finish tokens and cost across orchestrator and subagents", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();
    const stepFinish = (sessionID: string, cost: number) =>
      partUpdated({
        id: "prt_sf",
        sessionID,
        messageID: "msg_1",
        type: "step-finish",
        reason: "stop",
        cost,
        tokens: {
          input: 10,
          output: 4,
          reasoning: 7,
          cache: { read: 2, write: 3 },
        },
      } as unknown as Part);

    await dispatchEvent(ctx, stepFinish(ORCH_SESSION, 0.25));
    await dispatchEvent(ctx, stepFinish("ses_sub", 0.5));
    // non-finite cost must not poison the sum
    await dispatchEvent(
      ctx,
      partUpdated({
        id: "prt_sf2",
        sessionID: ORCH_SESSION,
        messageID: "msg_1",
        type: "step-finish",
        reason: "stop",
        cost: Number.NaN,
        tokens: {
          input: 1,
          output: 1,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      } as unknown as Part),
    );

    expect(ctx.currentTurn.tokens).toEqual({
      input: 21,
      output: 9,
      reasoning: 14,
      cacheRead: 4,
      cacheWrite: 6,
    });
    expect(ctx.currentTurn.costUsd).toBe(0.75);
  });

  describe("token quota (LLM10)", () => {
    const stepFinish = (output: number, reasoning = 0) =>
      partUpdated({
        id: "prt_sf",
        sessionID: ORCH_SESSION,
        messageID: "msg_1",
        type: "step-finish",
        reason: "stop",
        cost: 0,
        tokens: {
          input: 0,
          output,
          reasoning,
          cache: { read: 0, write: 0 },
        },
      } as unknown as Part);

    it("aborts the turn once the run's ceiling is reached", async () => {
      const aborted: Error[] = [];
      const ctx = makeRunnerCtx(makeClient(), {
        tokenQuota: createTokenQuota(100),
        abortRun: (reason) => aborted.push(reason),
      });
      ctx.currentTurn = newTurn();

      await dispatchEvent(ctx, stepFinish(40));
      expect(ctx.tokenQuotaExceeded).toBe(false);
      expect(aborted).toHaveLength(0);

      await dispatchEvent(ctx, stepFinish(70)); // running total 110 > 100
      expect(ctx.tokenQuotaExceeded).toBe(true);
      expect(aborted).toHaveLength(1);
      expect(aborted[0]).toBeInstanceOf(TokenQuotaExceededError);
    });

    it("aborts once, not on every subsequent step", async () => {
      const aborted: Error[] = [];
      const ctx = makeRunnerCtx(makeClient(), {
        tokenQuota: createTokenQuota(10),
        abortRun: (reason) => aborted.push(reason),
      });
      ctx.currentTurn = newTurn();
      await dispatchEvent(ctx, stepFinish(50));
      await dispatchEvent(ctx, stepFinish(60));
      await dispatchEvent(ctx, stepFinish(70));
      expect(aborted).toHaveLength(1);
    });

    /**
     * `currentTurn.tokens` resets each turn while the quota charges only
     * increases under a source key. A shared key would make turn 2's tokens
     * free until they exceeded turn 1's total — so each turn carries its own.
     */
    it("charges each turn separately rather than resetting the run's total", async () => {
      const quota = createTokenQuota(1_000_000);
      const ctx = makeRunnerCtx(makeClient(), { tokenQuota: quota });

      ctx.currentTurn = newTurn();
      await dispatchEvent(ctx, stepFinish(500));
      expect(quota.used()).toBe(500);

      ctx.currentTurn = newTurn(); // a fresh turn: the accumulator restarts at 0
      await dispatchEvent(ctx, stepFinish(300));
      expect(quota.used()).toBe(800);
    });

    /**
     * opencode's `tokens.output` excludes reasoning, which it reports as
     * `tokens.reasoning` (and prices as output). A thinking model spends most
     * of its output there, so leaving it out lets such a run under-count.
     */
    it("charges reasoning tokens as output without changing reported usage", async () => {
      const quota = createTokenQuota(1_000_000);
      const ctx = makeRunnerCtx(makeClient(), { tokenQuota: quota });
      ctx.currentTurn = newTurn();

      await dispatchEvent(ctx, stepFinish(100, 900));
      expect(quota.used()).toBe(1_000);
      expect(buildUsage(ctx.currentTurn, undefined)?.outputTokens).toBe(100);
    });

    it("does nothing when no quota is configured", async () => {
      const aborted: Error[] = [];
      const ctx = makeRunnerCtx(makeClient(), {
        abortRun: (r) => aborted.push(r),
      });
      ctx.currentTurn = newTurn();
      await dispatchEvent(ctx, stepFinish(10_000_000));
      expect(ctx.tokenQuotaExceeded).toBe(false);
      expect(aborted).toHaveLength(0);
    });
  });

  describe("call cap (max_llm_calls)", () => {
    /** a step-finish part is one model call, whichever session made it. */
    const modelStep = (id: string, sessionID = ORCH_SESSION) =>
      partUpdated({
        id,
        sessionID,
        messageID: "msg_1",
        type: "step-finish",
        reason: "stop",
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      } as unknown as Part);

    it("aborts the turn once the cap is reached, and says why", async () => {
      const aborted: Error[] = [];
      const ctx = makeRunnerCtx(makeClient(), {
        callCap: createCallCap(3),
        abortRun: (reason) => aborted.push(reason),
      });
      ctx.currentTurn = newTurn();

      await dispatchEvent(ctx, modelStep("prt_1"));
      await dispatchEvent(ctx, modelStep("prt_2", "ses_subagent"));
      expect(ctx.callCapExceeded).not.toBe(true);
      expect(aborted).toHaveLength(0);

      await dispatchEvent(ctx, modelStep("prt_3"));
      expect(ctx.callCapExceeded).toBe(true);
      expect(ctx.tokenQuotaExceeded).toBe(false);
      expect(aborted).toHaveLength(1);
      expect(aborted[0]).toBeInstanceOf(CallCapExceededError);
    });

    it("aborts once, not on every later step", async () => {
      const aborted: Error[] = [];
      const ctx = makeRunnerCtx(makeClient(), {
        callCap: createCallCap(1),
        abortRun: (reason) => aborted.push(reason),
      });
      ctx.currentTurn = newTurn();
      await dispatchEvent(ctx, modelStep("prt_1"));
      await dispatchEvent(ctx, modelStep("prt_2"));
      await dispatchEvent(ctx, modelStep("prt_3"));
      expect(aborted).toHaveLength(1);
    });

    it("counts a part reported twice once, and the count carries across turns", async () => {
      const cap = createCallCap(100);
      const ctx = makeRunnerCtx(makeClient(), { callCap: cap });
      ctx.currentTurn = newTurn();
      await dispatchEvent(ctx, modelStep("prt_1"));
      await dispatchEvent(ctx, modelStep("prt_1"));
      ctx.currentTurn = newTurn();
      await dispatchEvent(ctx, modelStep("prt_2"));
      expect(cap.used()).toBe(2);
    });

    it("does nothing when no cap is configured", async () => {
      const aborted: Error[] = [];
      const ctx = makeRunnerCtx(makeClient(), { abortRun: (r) => aborted.push(r) });
      ctx.currentTurn = newTurn();
      for (let i = 0; i < 500; i++) await dispatchEvent(ctx, modelStep(`prt_${i}`));
      expect(ctx.callCapExceeded).not.toBe(true);
      expect(aborted).toHaveLength(0);
    });
  });

  it("ignores step-finish events between turns", async () => {
    const ctx = makeRunnerCtx(makeClient());
    await expect(
      dispatchEvent(
        ctx,
        partUpdated({
          id: "prt_sf",
          sessionID: ORCH_SESSION,
          messageID: "msg_1",
          type: "step-finish",
          reason: "stop",
          cost: 1,
          tokens: {
            input: 1,
            output: 1,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        } as unknown as Part),
      ),
    ).resolves.toBeUndefined();
  });

  it("records orchestrator session errors and ignores foreign sessions", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();

    await dispatchEvent(ctx, sessionErrorEvent("ses_other", { name: "ProviderAuthError" }));
    expect(ctx.currentTurn.sessionError).toBeNull();

    await dispatchEvent(
      ctx,
      sessionErrorEvent(ORCH_SESSION, {
        name: "ProviderAuthError",
        data: { message: "401" },
      }),
    );
    expect(ctx.currentTurn.sessionError).toBe("401");

    await dispatchEvent(ctx, sessionErrorEvent(ORCH_SESSION, undefined));
    expect(ctx.currentTurn.sessionError).toBe("(no error payload)");
  });

  it("binds a task dispatch to a subagent label that future sessions inherit", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();

    await dispatchEvent(
      ctx,
      partUpdated(
        sdkToolPart({
          tool: "task",
          callID: "call_task",
          status: "running",
          input: {
            description: "Security review",
            prompt: "lens: security\ngo deep",
          },
        }),
      ),
    );

    const dispatch = ctx.taskDispatchByCallID.get("call_task");
    expect(dispatch?.label).toBe("lens:security");

    // the next unseen sessionID consumes the queued label (FIFO contract)
    await dispatchEvent(ctx, partUpdated(sdkTextPart("sub text", "ses_sub", 5)));
    expect(ctx.labeler.entries()).toContainEqual(["ses_sub", "lens:security"]);
    expect(ctx.currentTurn.finalText).toBe("");
  });
});

describe("processTerminalToolPart", () => {
  it("logs a completed orchestrator call once and forwards it to onToolUse", () => {
    const onToolUse = vi.fn();
    const ctx = makeRunnerCtx(makeClient(), { onToolUse });
    const part = sdkToolPart({
      tool: "read",
      callID: "call_1",
      status: "completed",
      input: { filePath: "src/main.ts" },
      output: "contents",
    });

    processTerminalToolPart(ctx, part, "orchestrator", true);
    processTerminalToolPart(ctx, part, "orchestrator", true);

    expect(onToolUse).toHaveBeenCalledTimes(1);
    expect(onToolUse).toHaveBeenCalledWith({
      toolName: "read",
      input: { filePath: "src/main.ts" },
    });
    expect(ctx.loggedToolCallIDs.has("call_1")).toBe(true);
  });

  it("forwards a completed orchestrator call's output to onToolResult, but not a failed one", () => {
    const onToolResult = vi.fn();
    const ctx = makeRunnerCtx(makeClient(), { onToolResult });

    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "bash",
        callID: "call_ok",
        status: "completed",
        input: { command: "cat pr.diff" },
        output: "1|+a",
      }),
      "orchestrator",
      true,
    );
    processTerminalToolPart(
      ctx,
      sdkToolPart({ tool: "bash", callID: "call_bad", status: "error", error: "boom" }),
      "orchestrator",
      true,
    );
    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "bash",
        callID: "call_sub",
        status: "completed",
        input: { command: "cat pr.diff" },
        output: "1|+a",
      }),
      "lens:security",
      false,
    );

    expect(onToolResult).toHaveBeenCalledTimes(1);
    expect(onToolResult).toHaveBeenCalledWith({
      toolName: "bash",
      input: { command: "cat pr.diff" },
      output: "1|+a",
    });
  });

  it("ignores pending/running states", () => {
    const onToolUse = vi.fn();
    const ctx = makeRunnerCtx(makeClient(), { onToolUse });

    processTerminalToolPart(
      ctx,
      sdkToolPart({ tool: "read", callID: "call_p", status: "pending" }),
      "orchestrator",
      true,
    );
    processTerminalToolPart(
      ctx,
      sdkToolPart({ tool: "read", callID: "call_r", status: "running" }),
      "orchestrator",
      true,
    );

    expect(onToolUse).not.toHaveBeenCalled();
    expect(ctx.loggedToolCallIDs.size).toBe(0);
  });

  it("records orchestrator tool errors on the current turn", () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();

    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "edit",
        callID: "call_e",
        status: "error",
        error: "patch failed",
      }),
      "orchestrator",
      true,
    );

    expect(ctx.currentTurn.lastToolError).toBe("patch failed");
  });

  it("emits the subagent-finished summary and clears the dispatch entry", () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.taskDispatchByCallID.set("call_task", {
      label: "lens:security",
      startedAt: performance.now() - 1_000,
    });

    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "task",
        callID: "call_task",
        status: "completed",
        output: "x".repeat(200),
      }),
      "orchestrator",
      true,
    );

    expect(ctx.taskDispatchByCallID.has("call_task")).toBe(false);
  });

  it("drives the todo tracker: todowrite updates, report_progress cancels", () => {
    const todoTracker = makeTodoTracker();
    const ctx = makeRunnerCtx(makeClient(), { todoTracker });
    const todos = { todos: [{ content: "a", status: "pending" }] };

    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "todowrite",
        callID: "call_t",
        status: "completed",
        input: todos,
      }),
      "orchestrator",
      true,
    );
    expect(todoTracker.update).toHaveBeenCalledWith(todos);

    // subagent todowrite must NOT update the tracker
    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "todowrite",
        callID: "call_t2",
        sessionID: "ses_sub",
        status: "completed",
        input: todos,
      }),
      "lens:security",
      false,
    );
    expect(todoTracker.update).toHaveBeenCalledTimes(1);

    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "arkwarden_report_progress",
        callID: "call_rp",
        status: "completed",
      }),
      "orchestrator",
      true,
    );
    expect(todoTracker.cancel).toHaveBeenCalled();
  });

  it("skips a replayed todowrite older than the last applied update", () => {
    // the end-of-turn replay feeds the earliest calls the live SSE missed. if
    // the live stream applied todowrite #2 first, replaying #1 must not
    // regress the tracker to the older list (and flush the stale checklist).
    const todoTracker = makeTodoTracker();
    const ctx = makeRunnerCtx(makeClient(), { todoTracker });
    const newerTodos = { todos: [{ content: "a", status: "completed" }] };
    const olderTodos = { todos: [{ content: "a", status: "pending" }] };

    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "todowrite",
        callID: "call_2",
        status: "completed",
        input: newerTodos,
        end: 200,
      }),
      "orchestrator",
      true,
    );
    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "todowrite",
        callID: "call_1",
        status: "completed",
        input: olderTodos,
        end: 100,
      }),
      "orchestrator",
      true,
    );

    expect(todoTracker.update).toHaveBeenCalledTimes(1);
    expect(todoTracker.update).toHaveBeenCalledWith(newerTodos);

    // a genuinely newer update still applies.
    processTerminalToolPart(
      ctx,
      sdkToolPart({
        tool: "todowrite",
        callID: "call_3",
        status: "completed",
        input: olderTodos,
        end: 300,
      }),
      "orchestrator",
      true,
    );
    expect(todoTracker.update).toHaveBeenCalledTimes(2);
  });
});

describe("consumeEvents", () => {
  it("pumps the stream, counts events, and survives a dispatch throw", async () => {
    const client = makeClient();
    const abortController = new AbortController();
    const malformed = {
      type: "message.part.updated",
    } as unknown as EventSubscribeResponse;
    client.event.subscribe.mockResolvedValue({
      stream: (async function* () {
        yield malformed; // event.properties.part access throws — must be caught
        yield partUpdated(sdkTextPart("ok", ORCH_SESSION, 3));
        abortController.abort();
      })(),
    });
    const ctx = makeRunnerCtx(client);
    ctx.currentTurn = newTurn();

    await consumeEvents(ctx, abortController.signal);

    expect(ctx.eventCount).toBe(2);
    expect(ctx.diagnostic.eventCount).toBe(2);
    expect(ctx.currentTurn.finalText).toBe("ok");
  });

  it("stops consuming once the signal aborts", async () => {
    const client = makeClient();
    const abortController = new AbortController();
    client.event.subscribe.mockResolvedValue({
      stream: (async function* () {
        yield partUpdated(sdkTextPart("first", ORCH_SESSION, 3));
        abortController.abort();
        yield partUpdated(sdkTextPart("second", ORCH_SESSION, 4));
      })(),
    });
    const ctx = makeRunnerCtx(client);

    await consumeEvents(ctx, abortController.signal);

    expect(ctx.eventCount).toBe(1);
    const subscribeOptions = client.event.subscribe.mock.calls[0]?.[1] as {
      signal: AbortSignal;
    };
    expect(subscribeOptions.signal).toBe(abortController.signal);
  });

  it("reconnects after a mid-stream error and keeps consuming events", async () => {
    // a single-shot `for await` meant one dropped SSE permanently froze
    // `lastEventAt` while the turn kept streaming over its own connection —
    // the inner watchdog then aborted a healthy run. the loop must
    // re-subscribe and resume processing.
    const client = makeClient();
    const abortController = new AbortController();
    client.event.subscribe
      .mockResolvedValueOnce({
        stream: (async function* () {
          yield partUpdated(sdkTextPart("before drop", ORCH_SESSION, 3));
          throw new Error("ECONNRESET");
        })(),
      })
      .mockResolvedValueOnce({
        stream: (async function* () {
          yield partUpdated(sdkTextPart("after reconnect", ORCH_SESSION, 4));
          abortController.abort();
        })(),
      });
    const ctx = makeRunnerCtx(client);
    ctx.currentTurn = newTurn();
    ctx.lastEventAt = 0;

    await consumeEvents(ctx, abortController.signal);

    expect(client.event.subscribe).toHaveBeenCalledTimes(2);
    expect(ctx.eventCount).toBe(2);
    expect(ctx.currentTurn.finalText).toBe("after reconnect");
    // the reconnect must refresh the watchdog clock so the downtime doesn't
    // read as model silence.
    expect(ctx.lastEventAt).toBeGreaterThan(0);
  });

  it("treats an error body with no stream as a dropped connection, not a crash", async () => {
    const client = makeClient();
    const abortController = new AbortController();
    client.event.subscribe
      .mockResolvedValueOnce({ error: { message: "subscribe rejected" } })
      .mockResolvedValueOnce({
        stream: (async function* () {
          yield partUpdated(sdkTextPart("recovered", ORCH_SESSION, 3));
          abortController.abort();
        })(),
      });
    const ctx = makeRunnerCtx(client);
    ctx.currentTurn = newTurn();

    await consumeEvents(ctx, abortController.signal);

    expect(client.event.subscribe).toHaveBeenCalledTimes(2);
    expect(ctx.currentTurn.finalText).toBe("recovered");
  });
});

describe("runPromptTurn", () => {
  const sdkModel = { providerID: "anthropic", modelID: "claude-opus-4-7" };

  it("aggregates authoritative usage from the message store and replays unseen tool calls", async () => {
    const client = makeClient();
    const onToolUse = vi.fn();
    client.session.prompt.mockResolvedValue({
      data: {
        info: assistantInfo(),
        parts: [sdkTextPart("turn answer", ORCH_SESSION, 9)],
      },
    });
    client.session.messages.mockImplementation(async (args: { sessionID: string }) => {
      // a subagent session whose read fails must not poison the aggregate.
      if (args.sessionID === "ses_sub") throw new Error("session store unavailable");
      return {
        data: [
          {
            info: {
              role: "assistant",
              time: { created: Date.now() + 60_000 },
              tokens: {
                input: 100,
                output: 25,
                reasoning: 0,
                cache: { read: 10, write: 5 },
              },
              cost: 0.7,
            },
            parts: [
              sdkToolPart({
                tool: "grep",
                callID: "call_missed",
                status: "completed",
                input: { pattern: "needle" },
              }),
              sdkTextPart("not a tool part", ORCH_SESSION, 3),
            ],
          },
          {
            info: { role: "user", time: { created: Date.now() + 60_000 } },
            parts: [],
          },
          {
            // landed before this turn started — excluded from the aggregate
            info: {
              role: "assistant",
              time: { created: Date.now() - 60_000 },
              tokens: {
                input: 999,
                output: 999,
                reasoning: 0,
                cache: { read: 0, write: 0 },
              },
              cost: 9,
            },
            parts: [],
          },
        ],
      };
    });
    const ctx = makeRunnerCtx(client, { onToolUse });
    ctx.labeler.labelFor("ses_sub");

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe("turn answer");
    expect(result.usage).toEqual({
      agent: "arkwarden",
      inputTokens: 115,
      outputTokens: 25,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
      costUsd: 0.7,
    });
    // SSE-connect race fallback: the tool call seen only in the message store
    // must still reach onToolUse exactly once.
    expect(onToolUse).toHaveBeenCalledWith({
      toolName: "grep",
      input: { pattern: "needle" },
    });
    expect(client.session.prompt).toHaveBeenCalledWith(
      {
        sessionID: ORCH_SESSION,
        parts: [{ type: "text", text: "go" }],
        model: sdkModel,
      },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("falls back to the assistant message usage when the store has nothing", async () => {
    const client = makeClient();
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: undefined,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(true);
    expect(result.usage).toEqual({
      agent: "arkwarden",
      inputTokens: 57, // 50 + cache read 3 + cache write 4
      outputTokens: 9,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      costUsd: 0.1,
    });
    // no model → prompt body must not carry one
    const promptBody = client.session.prompt.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("model" in promptBody).toBe(false);
  });

  it("fails on a persistent transport error after bounded retries", async () => {
    const client = makeClient();
    client.session.prompt.mockResolvedValue({
      error: { message: "bad gateway" },
    });
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("opencode prompt failed: bad gateway");
    // initial attempt + two bounded retries, never more.
    expect(client.session.prompt).toHaveBeenCalledTimes(3);
  });

  it("recovers from a transient transport error on retry", async () => {
    // the post-run loop breaks on the first `success: false`, so a single
    // ECONNRESET on the initial turn previously ended the run despite a warm
    // server and live session.
    const client = makeClient();
    client.session.prompt
      .mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
      .mockResolvedValueOnce({
        data: {
          info: assistantInfo(),
          parts: [sdkTextPart("recovered answer", ORCH_SESSION, 9)],
        },
      });
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(true);
    expect(result.output).toBe("recovered answer");
    expect(client.session.prompt).toHaveBeenCalledTimes(2);
  });

  it("aborts the server's turn before it re-posts the prompt after a transport failure", async () => {
    const client = makeClient();
    const order: string[] = [];
    client.session.prompt
      .mockImplementationOnce(async () => {
        order.push("prompt");
        throw new Error("fetch failed: ECONNRESET");
      })
      .mockImplementationOnce(async () => {
        order.push("prompt");
        return {
          data: { info: assistantInfo(), parts: [sdkTextPart("recovered", ORCH_SESSION, 9)] },
        };
      });
    client.session.abort.mockImplementation(async () => {
      order.push("abort");
      return { data: true };
    });
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(true);
    expect(order).toEqual(["prompt", "abort", "prompt"]);
    expect(client.session.abort).toHaveBeenCalledWith({ sessionID: ORCH_SESSION });
  });

  it("does not fail a retried turn that succeeded because of the abort error our own abort caused", async () => {
    const client = makeClient();
    const ctx = makeRunnerCtx(client);
    client.session.prompt
      .mockImplementationOnce(async () => {
        // an error recorded during the first attempt, before the transport dropped
        await dispatchEvent(ctx, sessionErrorEvent(ORCH_SESSION, { name: "UnknownError" }));
        throw new Error("fetch failed: ECONNRESET");
      })
      .mockImplementationOnce(async () => {
        // the server's reply to our session.abort, arriving during the retry
        await dispatchEvent(ctx, sessionErrorEvent(ORCH_SESSION, { name: "MessageAbortedError" }));
        return {
          data: { info: assistantInfo(), parts: [sdkTextPart("recovered", ORCH_SESSION, 9)] },
        };
      });

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({ success: true, output: "recovered" });
  });

  it("still fails a turn on a real session error after a retry", async () => {
    const client = makeClient();
    const ctx = makeRunnerCtx(client);
    client.session.prompt
      .mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
      .mockImplementationOnce(async () => {
        await dispatchEvent(ctx, sessionErrorEvent(ORCH_SESSION, { name: "ProviderAuthError" }));
        return { data: { info: assistantInfo(), parts: [] } };
      });

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({ success: false, error: "session error: ProviderAuthError" });
  });

  it("re-posts the original task after a retry when the server never recorded the prompt", async () => {
    const client = makeClient();
    client.session.prompt
      .mockRejectedValueOnce(new Error("fetch failed: ECONNREFUSED"))
      .mockResolvedValueOnce({ data: { info: assistantInfo(), parts: [] } });
    const ctx = makeRunnerCtx(client);

    await runPromptTurn(ctx, {
      text: "do the whole task",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    const texts = client.session.prompt.mock.calls.map(
      (call) => (call[0] as { parts: { text: string }[] }).parts[0]?.text,
    );
    expect(texts).toEqual(["do the whole task", "do the whole task"]);
  });

  it("sends a continue prompt, not the task again, when the server already holds the prompt", async () => {
    const client = makeClient();
    client.session.prompt
      .mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
      .mockResolvedValueOnce({ data: { info: assistantInfo(), parts: [] } });
    client.session.messages.mockResolvedValue({
      data: [{ info: { role: "user", time: { created: Date.now() + 1 } }, parts: [] }],
    });
    const ctx = makeRunnerCtx(client);

    await runPromptTurn(ctx, {
      text: "do the whole task",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    const texts = client.session.prompt.mock.calls.map(
      (call) => (call[0] as { parts: { text: string }[] }).parts[0]?.text,
    );
    expect(texts[0]).toBe("do the whole task");
    expect(texts[1]).toBe(TRANSPORT_RESUME_PROMPT);
  });

  it("goes on with the retry when the server cannot abort the session", async () => {
    const client = makeClient();
    client.session.prompt
      .mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
      .mockResolvedValueOnce({
        data: { info: assistantInfo(), parts: [sdkTextPart("recovered", ORCH_SESSION, 9)] },
      });
    client.session.abort.mockRejectedValue(new Error("server gone"));
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(true);
    expect(client.session.prompt).toHaveBeenCalledTimes(2);
  });

  it("fails when the response carries neither data nor error", async () => {
    const client = makeClient();
    client.session.prompt.mockResolvedValue({});
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "opencode prompt failed: opencode prompt returned neither data nor error",
    );
  });

  it("classifies a watchdog-aborted prompt as an activity timeout", async () => {
    const client = makeClient();
    const abortController = new AbortController();
    client.session.prompt.mockImplementation(async () => {
      abortController.abort();
      throw new Error("This operation was aborted");
    });
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: abortController.signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("activity timeout:");
    expect(result.error).toContain("This operation was aborted");
  });

  it("classifies an assistant-level provider error", async () => {
    const client = makeClient();
    client.session.prompt.mockResolvedValue({
      data: {
        info: assistantInfo({
          error: {
            name: "ProviderAuthError",
            data: { message: "invalid api key" },
          },
        }),
        parts: [],
      },
    });
    const ctx = makeRunnerCtx(client);

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("provider error: invalid api key");
  });

  it("surfaces a session.error observed during the turn", async () => {
    const client = makeClient();
    const ctx = makeRunnerCtx(client);
    client.session.prompt.mockImplementation(async () => {
      const turn = ctx.currentTurn;
      if (turn) turn.sessionError = "session exploded";
      return { data: { info: assistantInfo(), parts: [] } };
    });

    const result = await runPromptTurn(ctx, {
      text: "go",
      model: sdkModel,
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("session error: session exploded");
  });
});

describe("runTurnGuarded", () => {
  it("returns the result when the turn resolves", async () => {
    const ctx = makeRunnerCtx(makeClient());
    const result = await runTurnGuarded(ctx, async () => ({
      success: true,
      output: "ok",
    }));
    expect(result).toEqual({ success: true, output: "ok" });
  });

  it("converts an escaped throw into a failure result with the turn's text", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();
    ctx.currentTurn.finalText = "partial text";

    const result = await runTurnGuarded(ctx, async () => {
      throw new Error("post-prompt bookkeeping exploded");
    });

    expect(result).toEqual({
      success: false,
      output: "partial text",
      error: "post-prompt bookkeeping exploded",
    });
  });
});

describe("buildUsage", () => {
  it("prefers the step-finish accumulator over the final assistant message", () => {
    const turn = newTurn();
    turn.tokens = { input: 100, output: 30, reasoning: 0, cacheRead: 20, cacheWrite: 10 };
    turn.costUsd = 1.5;

    expect(buildUsage(turn, assistantInfo())).toEqual({
      agent: "arkwarden",
      inputTokens: 130,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      costUsd: 1.5,
    });
  });

  it("returns undefined when both the accumulator and the assistant are empty", () => {
    expect(buildUsage(newTurn(), undefined)).toBeUndefined();
    expect(
      buildUsage(
        newTurn(),
        assistantInfo({
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("startInnerActivityWatchdog", () => {
  it("aborts and notifies after sustained event silence, firing only once", () => {
    vi.useFakeTimers();
    try {
      const onActivityTimeout = vi.fn();
      const ctx = makeRunnerCtx(makeClient(), { onActivityTimeout });
      ctx.lastEventAt = performance.now() - AGENT_ACTIVITY_TIMEOUT_MS - 60_000;
      const abortController = new AbortController();

      const watchdog = startInnerActivityWatchdog({
        ctx,
        timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
        abortTurn: () => abortController.abort(),
      });

      vi.advanceTimersByTime(5_000);
      expect(abortController.signal.aborted).toBe(true);
      expect(onActivityTimeout).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(15_000);
      expect(onActivityTimeout).toHaveBeenCalledTimes(1);
      watchdog.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays quiet while events are flowing and tolerates a throwing callback", () => {
    vi.useFakeTimers();
    try {
      const ctx = makeRunnerCtx(makeClient(), {
        onActivityTimeout: vi.fn(() => {
          throw new Error("callback exploded");
        }),
      });
      const abortController = new AbortController();
      const watchdog = startInnerActivityWatchdog({
        ctx,
        timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
        abortTurn: () => abortController.abort(),
      });

      ctx.lastEventAt = performance.now();
      vi.advanceTimersByTime(10_000);
      expect(abortController.signal.aborted).toBe(false);

      // now go silent past the budget — the throwing callback must be caught
      ctx.lastEventAt = performance.now() - AGENT_ACTIVITY_TIMEOUT_MS - 60_000;
      expect(() => vi.advanceTimersByTime(5_000)).not.toThrow();
      expect(abortController.signal.aborted).toBe(true);
      watchdog.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("opencode.run", () => {
  function makeRunCtx(overrides?: Partial<AgentRunContext>): {
    ctx: AgentRunContext;
    toolState: ToolState;
    todoTracker: ReturnType<typeof makeTodoTracker>;
    onToolUse: ReturnType<typeof vi.fn>;
  } {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-opencode-run-"));
    tempDirs.push(dir);
    const toolState = {
      dispatchMetrics: new DispatchRecorder(),
    } as unknown as ToolState;
    const todoTracker = makeTodoTracker();
    const onToolUse = vi.fn();
    const ctx = {
      payload: {},
      resolvedModel: "anthropic/claude-opus-4-7",
      mcpServerUrl: MCP_URL,
      mcpServerToken: MCP_TOKEN,
      tmpdir: dir,
      instructions: {
        full: "do the task",
        system: "",
        user: "",
        eventInstructions: "",
        event: "",
        runtime: "",
      },
      toolState,
      todoTracker,
      onToolUse,
      ...overrides,
    } as unknown as AgentRunContext;
    return { ctx, toolState, todoTracker, onToolUse };
  }

  let proc: FakeChildProcess;
  let client: FakeClient;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("BEDROCK_MODEL_ID", undefined);
    stubProcessKill();
    proc = new FakeChildProcess();
    nodeSpawnMock.mockImplementation(() => {
      queueMicrotask(() => {
        proc.stdout.emit(
          "data",
          Buffer.from("opencode server listening on http://127.0.0.1:43117\n"),
        );
      });
      return proc as unknown as ReturnType<typeof nodeSpawn>;
    });
    client = makeClient();
    createOpencodeClientMock.mockReturnValue(client as unknown as OpencodeClient);
    // exercise one warm-session resume turn (gate retry re-entry)
    // before settling on the resumed result.
    runPostRunRetryLoopMock.mockImplementation(async (params) => {
      if (!params.initialResult.success) return params.initialResult;
      return await params.resume({
        prompt: "gate retry prompt",
        previousResult: params.initialResult,
      });
    });
  });

  it("boots the server, runs the prompt turn in-process, and tears everything down", async () => {
    const { ctx, toolState, todoTracker, onToolUse } = makeRunCtx();
    client.session.prompt.mockImplementation(async () => {
      // server stderr → provider-error attribution (handler attached by run())
      // split mid-line across two chunks: the line buffer must rejoin them
      proc.stderr.emit("data", Buffer.from('upstream said "status": 4'));
      proc.stderr.emit("data", Buffer.from("29 try later\n"));
      return {
        data: {
          info: assistantInfo(),
          parts: [sdkTextPart("all done", ORCH_SESSION, 9)],
        },
      };
    });
    client.session.messages.mockResolvedValue({
      data: [
        {
          info: {
            role: "assistant",
            time: { created: Date.now() + 60_000 },
            tokens: {
              input: 100,
              output: 25,
              reasoning: 0,
              cache: { read: 10, write: 5 },
            },
            cost: 0.7,
          },
          parts: [
            sdkToolPart({
              tool: "read",
              callID: "call_seen_late",
              status: "completed",
              input: { filePath: "src/x.ts" },
            }),
          ],
        },
      ],
    });

    const result = await opencode.run(ctx);

    expect(result.success).toBe(true);
    expect(result.output).toBe("all done");
    expect(result.usage).toEqual({
      agent: "arkwarden",
      inputTokens: 115,
      outputTokens: 25,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
      costUsd: 0.7,
    });

    // model propagation: footer badge + SDK prompt model split
    expect(toolState.model).toBe("anthropic/claude-opus-4-7");
    const promptBody = client.session.prompt.mock.calls[0]?.[0] as {
      sessionID: string;
      parts: Array<{ type: string; text: string }>;
      model?: { providerID: string; modelID: string };
    };
    expect(promptBody.sessionID).toBe(ORCH_SESSION);
    expect(promptBody.parts).toEqual([{ type: "text", text: "do the task" }]);
    expect(promptBody.model).toEqual({
      providerID: "anthropic",
      modelID: "claude-opus-4-7",
    });

    // spawn env carries the security config + sandbox + redirected HOME
    const spawnOptions = nodeSpawnMock.mock.calls[0]?.[2] as {
      env: NodeJS.ProcessEnv;
      cwd: string;
    };
    expect(spawnOptions.cwd).toBe(process.cwd());
    expect(spawnOptions.env.HOME).toBe(ctx.tmpdir);
    // the fresh HOME gets the live model catalogue before the server starts
    expect(seedModelsCatalog).toHaveBeenCalledWith(join(ctx.tmpdir, ".cache"));
    expect(spawnOptions.env.PWD).toBe(process.cwd());
    // the checkout's opencode.json (its mcp.*.command entries), .opencode plugins and project
    // instructions are not loaded: the engine's config arrives in OPENCODE_CONFIG_CONTENT
    expect(spawnOptions.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    // a repo-local plugin install that still starts is bounded: short fetches, one retry, no
    // audit or fund request
    expect(spawnOptions.env.npm_config_fetch_timeout).toBe("30000");
    expect(spawnOptions.env.npm_config_fetch_retries).toBe("1");
    expect(spawnOptions.env.npm_config_audit).toBe("false");
    expect(spawnOptions.env.npm_config_fund).toBe("false");
    // the MCP bearer token reaches the opencode server via env so it can expand
    // {env:ARKWARDEN_MCP_TOKEN} in the remote-MCP Authorization header.
    expect(spawnOptions.env.ARKWARDEN_MCP_TOKEN).toBe(MCP_TOKEN);
    const securityConfig = JSON.parse(
      spawnOptions.env.OPENCODE_CONFIG_CONTENT ?? "{}",
    ) as ParsedSecurityConfig;
    expect(securityConfig.model).toBe("anthropic/claude-opus-4-7");
    // a direct Anthropic route cannot reach Zen, so native bash is not even listed
    expect(securityConfig.permission.bash).toBe("deny");
    // the config header is only the placeholder — the raw token is never in it.
    expect(JSON.stringify(securityConfig.mcp ?? {})).not.toContain(MCP_TOKEN);
    const permission = JSON.parse(spawnOptions.env.OPENCODE_PERMISSION ?? "{}") as {
      external_directory: Record<string, string>;
      read: Record<string, string>;
      edit: Record<string, string>;
    };
    // the gate plugin, the write policy and the CLI's config trees are never written natively,
    // whatever mode runs: the run's tmpdir is under /tmp, which external_directory allows
    expect(permission.edit[`${ctx.tmpdir}/.config/opencode`]).toBe("deny");
    expect(permission.edit[`${ctx.tmpdir}/.config/opencode/*`]).toBe("deny");
    expect(permission.edit[join(ctx.tmpdir, "arkwarden-write-policy.json")]).toBe("deny");
    expect(permission.edit[`${ctx.tmpdir}/.opencode/*`]).toBe("deny");
    expect(permission.edit[`${ctx.tmpdir}/arkwarden-summary.md`]).toBeUndefined();
    expect(permission.external_directory["*"]).toBe("deny");
    expect(permission.external_directory["/tmp/*"]).toBe("allow");
    // native reads stay open except Terraform state (and the runner's own files)
    expect(permission.read["*"]).toBe("allow");
    expect(permission.read["*.tfstate"]).toBe("deny");
    expect(permission.read["*.tfstate.backup"]).toBe("deny");
    // the git askpass scripts hold a live token code: neither read nor written natively
    expect(permission.read[`${ctx.tmpdir}/${ASKPASS_DIR_PREFIX}*`]).toBe("deny");
    expect(permission.edit[`${ctx.tmpdir}/${ASKPASS_DIR_PREFIX}*`]).toBe("deny");

    // gate plugin dropped into the tmpdir-redirected XDG plugin dir
    expect(
      existsSync(
        join(ctx.tmpdir, ".config", "opencode", "plugin", ARKWARDEN_OPENCODE_GATE_PLUGIN_FILENAME),
      ),
    ).toBe(true);

    // client wired against the booted server with the custom undici fetch
    const clientConfig = createOpencodeClientMock.mock.calls[0]?.[0] as {
      baseUrl: string;
      directory: string;
      fetch: typeof fetch;
    };
    expect(clientConfig.baseUrl).toBe("http://127.0.0.1:43117");
    expect(clientConfig.directory).toBe(process.cwd());
    // the server is not left open to whatever else can reach its loopback port: it is
    // started with a per-run Basic-auth password, and the client presents it
    const serverPassword = spawnOptions.env.OPENCODE_SERVER_PASSWORD;
    expect(serverPassword).toMatch(/^[0-9a-f]{48}$/);
    expect(spawnOptions.env.OPENCODE_PASSWORD).toBe(serverPassword);
    expect((clientConfig as unknown as { headers: Record<string, string> }).headers).toEqual({
      Authorization: `Basic ${Buffer.from(`opencode:${serverPassword}`).toString("base64")}`,
    });
    await clientConfig.fetch(new Request("http://127.0.0.1:43117/ping"));
    expect(undiciFetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:43117/ping",
      expect.objectContaining({ method: "GET", duplex: "half" }),
    );

    // stderr provider-error attribution reached the shared diagnostic
    expect(toolState.agentDiagnostic?.lastProviderError).toBe("rate limited (429)");

    // end-of-turn fallback replayed the store-only tool call
    expect(onToolUse).toHaveBeenCalledWith({
      toolName: "read",
      input: { filePath: "src/x.ts" },
    });

    // success path flushes todos; teardown kills the server process
    expect(todoTracker.flush).toHaveBeenCalledTimes(1);
    expect(todoTracker.cancel).not.toHaveBeenCalled();
    expect(proc.kill).toHaveBeenCalled();
    expect(runPostRunRetryLoopMock).toHaveBeenCalledTimes(1);
    // the Cloud no longer stores learnings: no reflection turn is requested
    expect(runPostRunRetryLoopMock.mock.calls[0]?.[0]).not.toHaveProperty("reflectionPrompt");
  });

  it("redirects XDG_DATA_HOME and strips OPENAI_API_KEY when codex auth is installed", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-should-be-stripped");
    installCodexAuthMock.mockReturnValue({
      authPath: "/var/lib/arkwarden/opencode/auth.json",
      xdgDataHome: "/var/lib/arkwarden",
    });
    const stateDir = mkdtempSync(join(tmpdir(), "iw-state-"));
    const stateFile = join(stateDir, "state");
    writeFileSync(stateFile, "");
    vi.stubEnv("GITHUB_STATE", stateFile);
    const { ctx } = makeRunCtx();

    const result = await opencode.run(ctx);

    expect(result.success).toBe(true);
    const spawnOptions = nodeSpawnMock.mock.calls[0]?.[2] as {
      env: NodeJS.ProcessEnv;
    };
    expect(spawnOptions.env.XDG_DATA_HOME).toBe("/var/lib/arkwarden");
    expect("OPENAI_API_KEY" in spawnOptions.env).toBe(false);
    // nothing is handed to the post step: the sign-in is never sent anywhere
    expect(readFileSync(stateFile, "utf8")).not.toContain("codex");
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("fails fast when session.create errors, surviving a teardown kill failure", async () => {
    const { ctx } = makeRunCtx();
    client.session.create.mockResolvedValue({
      error: { message: "out of sessions" },
    });
    // both the group kill and the direct kill fail — close() rejects and the
    // run() finally must swallow it (debug log) without masking the result.
    proc.kill.mockImplementation(() => {
      throw new Error("kill EPERM");
    });

    const result = await opencode.run(ctx);

    expect(result.success).toBe(false);
    expect(result.error).toBe("opencode session.create failed: out of sessions");
    expect(client.session.prompt).not.toHaveBeenCalled();
    expect(proc.kill).toHaveBeenCalled();
  });

  it("cancels the todo tracker when the final verdict is a failure", async () => {
    const { ctx, todoTracker } = makeRunCtx();
    client.session.prompt.mockResolvedValue({
      error: { message: "transport down" },
    });
    // a broken SSE subscription must be survivable (warning, not a crash)
    client.event.subscribe.mockRejectedValue(new Error("sse broke"));

    const result = await opencode.run(ctx);

    expect(result.success).toBe(false);
    expect(result.error).toBe("opencode prompt failed: transport down");
    expect(todoTracker.cancel).toHaveBeenCalled();
    expect(todoTracker.flush).not.toHaveBeenCalled();
    expect(proc.kill).toHaveBeenCalled();
  });
});

describe("pre-first-token budget (upstream #1129)", () => {
  // `session.prompt` publishes the prompt we just SENT back as a text part
  // before the provider is contacted, so "any part arrived" is the wrong
  // signal — gating on it lets a silent provider run to the flat budget.
  it("does not count our own prompt echo as model output", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();
    await dispatchEvent(ctx, partUpdated(sdkTextPart("the prompt", ORCH_SESSION)));
    expect(ctx.diagnostic.sawModelOutput).toBe(false);
  });

  it("counts a text part on a later message as model output", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();
    await dispatchEvent(ctx, partUpdated(sdkTextPart("the prompt", ORCH_SESSION)));
    const reply = {
      ...sdkTextPart("the answer", ORCH_SESSION),
      messageID: "msg_2",
    } as unknown as Part;
    await dispatchEvent(ctx, partUpdated(reply));
    expect(ctx.diagnostic.sawModelOutput).toBe(true);
  });

  it("counts a non-text part as model output even as the first part", async () => {
    const ctx = makeRunnerCtx(makeClient());
    ctx.currentTurn = newTurn();
    await dispatchEvent(
      ctx,
      partUpdated({
        id: "prt_step",
        sessionID: ORCH_SESSION,
        messageID: "msg_1",
        type: "step-start",
      } as unknown as Part),
    );
    expect(ctx.diagnostic.sawModelOutput).toBe(true);
  });

  it("fires at the tight budget before any model output", () => {
    vi.useFakeTimers();
    try {
      const onActivityTimeout = vi.fn();
      const ctx = makeRunnerCtx(makeClient(), { onActivityTimeout });
      // idle past the FIRST-EVENT budget but far short of the flat one.
      ctx.lastEventAt = performance.now() - AGENT_FIRST_EVENT_TIMEOUT_MS - 5_000;
      const abortController = new AbortController();
      const watchdog = startInnerActivityWatchdog({
        ctx,
        timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
        abortTurn: () => abortController.abort(),
      });

      vi.advanceTimersByTime(5_000);
      expect(abortController.signal.aborted).toBe(true);
      expect(ctx.diagnostic.sawModelOutput).toBe(false);
      expect(ctx.diagnostic.idleSec).toBeGreaterThanOrEqual(120);
      watchdog.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the flat budget once the model has produced output", () => {
    vi.useFakeTimers();
    try {
      const onActivityTimeout = vi.fn();
      const ctx = makeRunnerCtx(makeClient(), { onActivityTimeout });
      ctx.diagnostic.sawModelOutput = true;
      ctx.lastEventAt = performance.now() - AGENT_FIRST_EVENT_TIMEOUT_MS - 5_000;
      const abortController = new AbortController();
      const watchdog = startInnerActivityWatchdog({
        ctx,
        timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
        abortTurn: () => abortController.abort(),
      });

      vi.advanceTimersByTime(5_000);
      expect(abortController.signal.aborted).toBe(false);
      expect(onActivityTimeout).not.toHaveBeenCalled();
      watchdog.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("watchdog re-arm and per-turn abort", () => {
  // The watchdog used to abort the ONE run-scoped controller shared by the
  // initial turn, every resume and the SSE event loop. An AbortController is
  // one-shot, so after it fired every later prompt rejected as already-aborted
  // and the post-run resume loop was structurally dead.
  it("aborts only the turn controller, leaving the run controller live", () => {
    vi.useFakeTimers();
    try {
      const ctx = makeRunnerCtx(makeClient());
      ctx.lastEventAt = performance.now() - AGENT_FIRST_EVENT_TIMEOUT_MS - 5_000;
      const runController = new AbortController();
      const turnController = new AbortController();
      const watchdog = startInnerActivityWatchdog({
        ctx,
        timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
        abortTurn: () => turnController.abort(),
      });

      vi.advanceTimersByTime(5_000);
      expect(turnController.signal.aborted).toBe(true);
      expect(runController.signal.aborted).toBe(false);
      expect(watchdog.firedThisTurn()).toBe(true);
      watchdog.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // The clock must be reset WITH the latch: `lastEventAt` only advances on model
  // output, so a salvage turn would otherwise inherit the full stalled interval
  // and be aborted on the very next tick, before the provider could answer.
  it("armForTurn clears the latch and resets the idle clock", () => {
    vi.useFakeTimers();
    try {
      const ctx = makeRunnerCtx(makeClient());
      ctx.lastEventAt = performance.now() - AGENT_FIRST_EVENT_TIMEOUT_MS - 5_000;
      let aborts = 0;
      const watchdog = startInnerActivityWatchdog({
        ctx,
        timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
        abortTurn: () => {
          aborts++;
        },
      });

      vi.advanceTimersByTime(5_000);
      expect(aborts).toBe(1);
      expect(watchdog.firedThisTurn()).toBe(true);

      watchdog.armForTurn();
      expect(watchdog.firedThisTurn()).toBe(false);

      // the salvage turn now gets its own full budget rather than inheriting
      // the stalled one.
      vi.advanceTimersByTime(5_000);
      expect(aborts).toBe(1);
      watchdog.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("watchdogBudgetMs", () => {
  const ENV = "ARKWARDEN_E2E_ACTIVITY_TIMEOUT_MS";
  afterEach(() => {
    delete process.env[ENV];
  });

  it("returns the compiled budget when unset", () => {
    expect(watchdogBudgetMs(900_000, ENV)).toBe(900_000);
  });

  it("shortens to the override", () => {
    process.env[ENV] = "5000";
    expect(watchdogBudgetMs(900_000, ENV)).toBe(5_000);
  });

  // shorten-only: the override can make the watchdog stricter but must never be
  // able to relax or disable it, or it could manufacture the zombie run the
  // watchdog exists to prevent.
  it("refuses to relax the compiled budget", () => {
    process.env[ENV] = "9000000";
    expect(watchdogBudgetMs(900_000, ENV)).toBe(900_000);
  });

  it.each(["0", "-1", "abc", ""])("ignores the unusable override %j", (raw) => {
    process.env[ENV] = raw;
    expect(watchdogBudgetMs(900_000, ENV)).toBe(900_000);
  });
});
