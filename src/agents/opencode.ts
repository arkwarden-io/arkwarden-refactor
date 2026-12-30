/**
 * OpenCode agent — in-process harness (opencode-ai >=1.14.x SDK-v2 / Effect-ts
 * CLI rewrite).
 *
 * Architecture, post v2-in-process migration:
 *
 *   1. Spawn ONE `opencode serve --port <p>` subprocess per ArkWarden run via
 *      `node:child_process.spawn` directly (NOT our `spawn()` wrapper — see
 *      `bootOpencodeServer` for why: long-lived stdio streaming, manual
 *      activity gating against the SDK event loop, killGroup teardown).
 *   2. Talk to it over loopback HTTP via the typed `@opencode-ai/sdk/v2`
 *      `createOpencodeClient({ baseUrl })` — no `Server.Default()` embed,
 *      no `createOpencode()` SDK lifecycle (would re-wrap our subprocess).
 *   3. Create ONE session up front (`client.session.create`).
 *   4. Subscribe to events once (`client.event.subscribe`) and pump them
 *      through a single per-run handler set for live logging + activity
 *      tracking + subagent labeling.
 *   5. Run the initial prompt via `client.session.prompt({ sessionID, parts })`.
 *      Every post-run gate retry re-enters the same
 *      session via another `client.session.prompt()` call. Warm MCP, warm
 *      plugins, warm provider connections, same context window — no
 *      `--continue` subprocess respawn.
 *   6. Close the server in a finally.
 *
 * What that replaces (vs the pre-migration v2 harness):
 *   - The per-run `opencode run --format json --print-logs --thinking` CLI
 *     subprocess that emitted NDJSON envelopes.
 *   - The `runOpenCode(... args: [...baseArgs, "--continue", c.prompt] ...)`
 *     resume callback that booted a SECOND opencode process (fresh MCP,
 *     fresh plugins, cold cache) for each gate retry.
 *   - The `opencodePlugin.ts` bus-event re-emitter — we subscribe to the
 *     global event stream now, so subagent events arrive naturally without
 *     a stdout sentinel envelope.
 *
 * What stays identical:
 *   - native bash blocked (listed as "ask", thrown on by the gate plugin)
 *   - OPENCODE_PERMISSION filesystem sandbox — deny-all + allow /tmp
 *   - MCP ArkWarden server injected via `mcp.<name> = { type: "remote", url }`
 *   - ASKPASS for git auth
 *   - codex auth materialization
 *   - loupe subagent config / model derivation
 *   - bedrock model prefix routing
 *   - skills install
 *   - todo tracker / onToolUse forwarding
 */
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { errorMessage } from "@arkwarden/core/errors";
import { BEDROCK_MODEL_ID_ENV } from "@arkwarden/models/catalog";
import { CostQuotaExceededError, type RunCostQuota } from "@arkwarden/models/costQuota";
import { type RunTokenQuota, TokenQuotaExceededError } from "@arkwarden/models/tokenQuota";
import {
  GIT_NATIVE_READ_DENY_OPENCODE,
  GIT_NATIVE_WRITE_DENY_OPENCODE,
} from "@arkwarden/sandbox/nativeFsDenies";
import { resolveRepoRoot } from "@arkwarden/sandbox/runner";
import { trackChild, untrackChild } from "@arkwarden/sandbox/subprocess";
import {
  type AssistantMessage,
  createOpencodeClient,
  type EventSubscribeResponse,
  type OpencodeClient,
  type Part,
  type TextPartInput,
} from "@opencode-ai/sdk/v2";
import { Agent, fetch as undiciFetch } from "undici";
import { CallCapExceededError, type RunCallCap } from "#app/agents/callCap";
import { engineOwnedEditDenyOpencode, engineOwnedPaths } from "#app/agents/engineOwnedPaths";
import {
  announceSubagentDispatch,
  cancelTodosOnProgressReport,
  detectProviderError,
  logAssistantText,
  logToolCall,
  logToolError,
  prepareAgentHome,
  pushRolling,
  resolveOptionalMcpServers,
  settleTodoTracker,
  webFetchHostsOf,
} from "#app/agents/harness";
import { nativeFileDenyOpencode } from "#app/agents/nativeReadDenies";
import {
  ARKWARDEN_OPENCODE_GATE_PLUGIN_FILENAME,
  buildOpencodeSubagentGateSource,
  skipOpencodePluginInstall,
} from "#app/agents/opencodePlugin";
import {
  autoSelectModel,
  buildReviewerAgentConfig,
  geminiHighThinkingOverrides,
  installOpencodeCli,
  type OpenCodeConfig,
  providerGatewayOverride,
  reachesOpenCodeGateway,
} from "#app/agents/opencodeShared";
import { runPostRunRetryLoop } from "#app/agents/postRun";
import { REVIEWER_AGENT_NAME } from "#app/agents/reviewer";
import { createMeteringHooks } from "#app/agents/runHooks";
import { ORCHESTRATOR_LABEL, SessionLabeler, withLabel } from "#app/agents/sessionLabeler";
import {
  type AgentResult,
  type AgentRunContext,
  type AgentUsage,
  agent,
  baseAgentEnv,
  buildAgentUsage,
  logTokenTable,
  MCP_SERVER_TOKEN_ENV,
  mergeAgentUsage,
} from "#app/agents/shared";
import { writePolicyPath } from "#app/agents/writePolicy";
import { PRODUCT_NAME } from "#app/brand";
import { arkwardenMcpName } from "#app/external";
import { ASKPASS_DIR_PREFIX } from "#app/mcp/harnessSeal";
import type { ToolState } from "#app/toolState";
import type { AgentDiagnostic } from "#app/utils/agent/agentHangReport";
import { installCodexAuth } from "#app/utils/agent/codexHome";
import {
  OPENAI_COMPATIBLE_PROVIDER,
  openAiCompatibleProviderBlock,
  resolveOpenAiCompatibleOpenCodeModel,
} from "#app/utils/agent/openaiCompatible";
import { openCodeCacheHome, seedModelsCatalog } from "#app/utils/agent/openCodeCatalog";
import { matchesRouteSentinel } from "#app/utils/agent/routeSentinel";
import { resolveVertexOpenCodeModel } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";
import {
  AGENT_ACTIVITY_TIMEOUT_MS,
  AGENT_FIRST_EVENT_TIMEOUT_MS,
  markActivity,
  watchdogBudgetMs,
} from "#app/utils/cloud/activity";
import { cloudEnv, liveEnv } from "#app/utils/processEnv";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";
import { OPENTOFU_MCP_SERVER_NAME } from "#app/utils/setup/opentofuMcp";
import { TERRAFORM_MCP_SERVER_NAME } from "#app/utils/setup/terraformMcp";
import { transcriptNamed } from "#app/utils/transcriptDetail";

const installCli = async () => {
  const cliPath = await installOpencodeCli({ binPath: "bin/opencode.exe" });
  // the runner's own cache, which the `opencode models` captures read: put the live
  // catalogue there before the first one, so a model newer than this build is listed
  await seedModelsCatalog(openCodeCacheHome(liveEnv()));
  return cliPath;
};

// ── config ─────────────────────────────────────────────────────────────────────

function repoRootOrCwd(): string {
  try {
    return resolveRepoRoot();
  } catch {
    return process.cwd();
  }
}

export function buildSecurityConfig(ctx: AgentRunContext, model: string | undefined): string {
  const { terraformMcp, opentofuMcp } = resolveOptionalMcpServers(ctx.payload);
  const config: OpenCodeConfig = {
    permission: {
      // listed but never run where Zen or Go can be reached: their free tier 403s a
      // request whose tool list is missing `bash`, `glob`, `grep` or `read`, so the
      // gate plugin throws on every bash call and "ask" (no permission responder
      // here) fails closed. never switch `glob`, `grep` or `read` to "deny", and
      // `bash` only off those routes, where a listed tool just costs the model a
      // turn on its refusal.
      bash: reachesOpenCodeGateway(model) ? "ask" : "deny",
      edit: "allow",
      read: "allow",
      webfetch: "allow",
      external_directory: "allow",
      skill: "allow",
    },
    mcp: {
      // 300s tool timeout (vs the MCP SDK's 60s default). `checkout_pr` runs a
      // multi-minute `git fetch` on large repos (remotion); a 60s client abort
      // surfaces as `MCP error -32001` and used to push the agent toward
      // deleting live git locks (the corruption in #860/#864 — the dangerous
      // `rm` guidance is gone, but the spurious aborts shouldn't happen either).
      // server-side cap is 600s (`checkout_pr` `timeoutMs`).
      // Authorization carries the per-run MCP bearer token. opencode expands
      // `{env:VAR}` in remote-MCP header values (opencode.ai/docs/mcp-servers),
      // so the config holds only the placeholder; the raw token reaches the
      // opencode server via MCP_SERVER_TOKEN_ENV on its spawn env (below).
      [arkwardenMcpName]: {
        type: "remote",
        url: ctx.mcpServerUrl,
        headers: { Authorization: `Bearer {env:${MCP_SERVER_TOKEN_ENV}}` },
        timeout: 300_000,
      },
      ...(terraformMcp.kind === "available"
        ? {
            [TERRAFORM_MCP_SERVER_NAME]: {
              type: "local",
              command: [terraformMcp.command, ...terraformMcp.args],
              enabled: true,
            },
          }
        : {}),
      ...(opentofuMcp.kind === "available"
        ? {
            [OPENTOFU_MCP_SERVER_NAME]: {
              type: "remote",
              url: opentofuMcp.url,
              enabled: true,
            },
          }
        : {}),
    },
    agent: (() => {
      const cfg = buildReviewerAgentConfig(model);
      const reviewerModel = (cfg[REVIEWER_AGENT_NAME] as { model?: string })?.model ?? "(inherit)";
      log.info(`» subagent models: ${REVIEWER_AGENT_NAME}=${reviewerModel}`);
      return cfg;
    })(),
    // gemini-3 thinking pinned to high for review depth; gpt and anthropic
    // effort set elsewhere (gpt: upstream default, anthropic: --effort flag in claude.ts).
    // a BYOK customer gateway (ANTHROPIC_BASE_URL / OPENAI_BASE_URL) re-points
    // the model's provider; `{}` when unset.
    provider: {
      google: { models: geminiHighThinkingOverrides() },
      ...providerGatewayOverride(model),
    },
  };

  if (model) {
    config.model = model;
    const slashIndex = model.indexOf("/");
    if (slashIndex > 0) {
      config.enabled_providers = [model.slice(0, slashIndex).toLowerCase()];
      // NOTE: the old `openrouter/moonshotai/` provider-pin (`@openrouter/ai-sdk-provider@2.9.0`)
      // that worked around the kimi-k2.6 duplicate-tool-call stall is gone — opencode 1.17.9
      // bundles a fixed provider (the fix landed for opencode ≥1.16.2; upstream pullfrog
      // dropped the pin too). Redeclaring the provider here would only cost an on-demand
      // Npm.add and discard opencode's own `OPENROUTER_API_KEY` env auto-detection.
    }
    // openai-compatible BYOK: register the user's endpoint as a custom provider
    // (baseURL + apiKey + the single model id) via the AI SDK adapter. Only fires
    // for the `openai-compatible/<id>` model shape, so other routes are untouched.
    if (model.startsWith(`${OPENAI_COMPATIBLE_PROVIDER}/`)) {
      const block = openAiCompatibleProviderBlock();
      if (block) config.provider = { ...config.provider, ...block };
    }
  }

  return JSON.stringify(config);
}

/** split `<providerID>/<modelID>` into the SDK's prompt model shape. */
export function parseModel(
  value: string | undefined,
): { providerID: string; modelID: string } | undefined {
  if (!value) return undefined;
  const slash = value.indexOf("/");
  if (slash <= 0) return undefined;
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}

// ── server boot ────────────────────────────────────────────────────────────────

/**
 * npm settings for the opencode server, which installs plugin dependencies through npm into its
 * config directories. The run sets `OPENCODE_DISABLE_PROJECT_CONFIG`, so the repository's own
 * `.opencode` is not one of them; this is the backstop for an install that still starts: a stalled registry fails inside half a
 * minute after one retry, rather than the CLI's several minutes of retries before the first
 * turn, and no audit or fund request goes out. Set beneath the runner's own `npm_config_*`
 * values, which a self-hosted runner behind a slow registry may need to keep.
 */
const OPENCODE_NPM_BACKSTOP_ENV: Readonly<Record<string, string>> = {
  npm_config_fetch_timeout: "30000",
  npm_config_fetch_retries: "1",
  npm_config_audit: "false",
  npm_config_fund: "false",
};

/**
 * A fresh HTTP Basic-auth credential for the `opencode serve` this run starts. The server
 * listens on 127.0.0.1 with the agent's whole environment and can run commands and read
 * files outside the shell sandbox's seals; without a password, reaching its loopback port
 * (a shell started with `shell_network: open` shares the host's network) is all it takes to
 * drive it. The password is set under both names the server reads (`OPENCODE_SERVER_PASSWORD`,
 * and `OPENCODE_PASSWORD` in v2), the username is always `opencode`, and the client sends
 * the matching header. Neither name reaches the shell: `*_PASSWORD` is dropped from its env.
 */
function opencodeServerAuth(password: string = randomBytes(24).toString("hex")): {
  env: Record<string, string>;
  headers: Record<string, string>;
} {
  return {
    env: {
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_PASSWORD: password,
      OPENCODE_SERVER_USERNAME: "opencode",
    },
    headers: {
      Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    },
  };
}

interface ServerHandle {
  baseUrl: string;
  proc: ChildProcess;
  /** kill the server; idempotent. */
  close: () => Promise<void>;
  /** rolling tail of server stderr for diagnostics. */
  recentStderr: string[];
}

/**
 * Say why the opencode server died under a live run. A SIGKILL nobody on our side sent
 * is almost always the kernel's OOM killer, so the memory the job may use goes with it
 * (a cgroup limit when there is one, else the machine's).
 */
export function describeServerExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  memory: { constrainedBytes: number; totalBytes: number } = {
    constrainedBytes: process.constrainedMemory(),
    totalBytes: totalmem(),
  },
): string {
  if (signal !== "SIGKILL") {
    return `opencode server exited mid-run (${signal ?? `code ${code}`})`;
  }
  // with no cgroup limit constrainedMemory() reads 0 or a huge sentinel
  const { constrainedBytes, totalBytes } = memory;
  const limit = constrainedBytes > 0 ? Math.min(constrainedBytes, totalBytes) : totalBytes;
  const gigabytes = (limit / 1024 ** 3).toFixed(1);
  return `opencode server was killed (SIGKILL) mid-run, by the kernel OOM killer unless the run timed out or was cancelled; this runner has ${gigabytes} GB of memory`;
}

/**
 * Spawn `<cliPath> serve --port 0 --hostname 127.0.0.1` and wait for the
 * "opencode server listening on http://..." stdout line.
 *
 * Direct node:child_process.spawn instead of our `spawn()` wrapper because
 * the wrapper's contract is "Promise<SpawnResult> that resolves on exit" —
 * we need a handle that stays alive across many session.prompt() calls.
 * We still register with `trackChild()` so Ctrl-C kills the server alongside
 * everything else.
 */
export function bootOpencodeServer(params: {
  cliPath: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}): Promise<ServerHandle> {
  const proc = nodeSpawn(params.cliPath, ["serve", "--port", "0", "--hostname", "127.0.0.1"], {
    cwd: params.cwd,
    env: params.env,
    stdio: ["ignore", "pipe", "pipe"],
    // detached + killGroup so SIGKILL nukes the whole tree: node_modules/
    // opencode-ai/bin/opencode is a Node shim that spawnSync's the native
    // binary; without process-group kill the native binary is reparented
    // to PID 1 and never dies. mirrors the same fix in runOpenCode's
    // original spawn().
    detached: true,
  });
  trackChild({ child: proc, killGroup: true });

  const recentStderr: string[] = [];
  // decode through a StringDecoder so a multi-byte char split across a pipe
  // chunk isn't mangled to U+FFFD (parity with utils/subprocess.ts).
  const serveStderrDecoder = new StringDecoder("utf8");
  proc.stderr?.on("data", (chunk: Buffer) => {
    const text = serveStderrDecoder.write(chunk).trim();
    if (!text) return;
    pushRolling(recentStderr, text);
    log.debug(`[opencode serve] ${text}`);
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    untrackChild(proc);
    // already exited (server crashed / was killed): its `close` event fired
    // before this listener could attach, so awaiting `proc.once("close")`
    // would hang forever. nothing left to kill — return immediately.
    if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return;
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      proc.kill("SIGTERM");
    }
    // give the server 2s to exit cleanly, then SIGKILL the group. resolve on
    // whichever comes first — the `close` event OR the escalation timer — so a
    // handle whose `close` never re-fires (dead process) can't wedge teardown.
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(escalator);
        resolve();
      };
      const escalator = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            process.kill(-proc.pid!, "SIGKILL");
          } catch {
            proc.kill("SIGKILL");
          }
        }
        done();
      }, 2000);
      proc.once("close", done);
    });
  };

  return new Promise<ServerHandle>((resolve, reject) => {
    // serve.ts logs `opencode server listening on http://<host>:<port>` once
    // bound. parse it out, then resolve. drain remaining stdout to debug.
    let buffer = "";
    let resolved = false;
    const serveStdoutDecoder = new StringDecoder("utf8");
    const onStdout = (chunk: Buffer) => {
      const text = serveStdoutDecoder.write(chunk);
      if (!resolved) {
        // only accumulate until the listening line is found; after handover the
        // buffer serves no purpose and would grow unbounded for a multi-hour run
        // on a chatty server. Post-resolve chunks are still drained to debug below.
        buffer += text;
        const match = buffer.match(/opencode server listening on (https?:\/\/[^\s]+)/);
        if (match?.[1]) {
          resolved = true;
          buffer = "";
          log.info(`» opencode server up: ${match[1]}`);
          resolve({ baseUrl: match[1], proc, close, recentStderr });
          // keep draining for debug visibility after handover.
        }
      }
      // log any stdout line that's not the listening sentinel at debug level
      // so a noisy serve startup is visible without polluting info logs.
      const lines = text.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.includes("opencode server listening")) {
          log.debug(`[opencode serve] ${trimmed}`);
        }
      }
    };
    proc.stdout?.on("data", onStdout);

    proc.once("error", (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(bootTimeout);
        untrackChild(proc);
        reject(new Error(`failed to spawn opencode serve: ${err.message}`));
      }
    });
    // a server that dies on its own after it was up is the reason every later request
    // fails: say why, in the log and in the stderr tail the run's diagnostics quote.
    // `close()` sets `closed` before it kills, so our own teardown is not reported.
    proc.once("exit", (code, signal) => {
      if (!resolved || closed) return;
      const cause = describeServerExit(code, signal);
      log.warning(`» ${cause}`);
      pushRolling(recentStderr, cause);
    });
    proc.once("close", (code, signal) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(bootTimeout);
        untrackChild(proc);
        const tail = recentStderr.slice(-5).join("\n");
        reject(
          new Error(
            `opencode serve exited before ready (code=${code} signal=${signal})${tail ? `\n${tail}` : ""}`,
          ),
        );
      }
    });

    // safety: if the listening line never arrives, bail after 30s.
    const bootTimeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        const tail = recentStderr.slice(-5).join("\n");
        void close();
        reject(
          new Error(
            `timed out after 30s waiting for opencode serve to bind${tail ? `\n${tail}` : ""}`,
          ),
        );
      }
    }, 30_000);
    bootTimeout.unref?.();
  });
}

// ── per-turn state ─────────────────────────────────────────────────────────────

/**
 * What we collect during a single session.prompt() turn so we can render a
 * unified AgentResult at the end. Per-turn snapshot is reset between turns
 * inside the event loop via `beginTurn()` / `endTurn()`.
 */
export interface TurnAccumulator {
  finalText: string;
  /**
   * Aggregate token totals from step-finish parts across the orchestrator AND
   * any subagent sessions dispatched during the turn (e.g. loupe).
   * Mirrors v1's `accumulatedTokens` semantics so production billing/audit
   * numbers stay apples-to-apples across the migration.
   */
  tokens: {
    input: number;
    output: number;
    /**
     * opencode reports reasoning apart from `output` (which excludes it). Kept
     * separate so it reaches the token quota without changing the reported
     * output count; cost already prices it, via opencode's per-step `cost`.
     */
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  costUsd: number;
  sessionError: string | null;
  /** populated when a tool_use part on the orchestrator session reports error. */
  lastToolError: string | null;
  /**
   * The token quota's source key for this turn. `tokens` above is reset per
   * turn, and the quota charges only the increase under a key — so every turn
   * needs its own, or the second turn's tokens would be free until they
   * exceeded the first turn's total. See tokenQuota.ts.
   */
  quotaSource: string;
}

let turnCounter = 0;

export function newTurn(): TurnAccumulator {
  turnCounter += 1;
  return {
    finalText: "",
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    sessionError: null,
    lastToolError: null,
    quotaSource: `turn#${turnCounter}`,
  };
}

/**
 * Charge the run's token quota with this turn's running total and, if the
 * ceiling is reached, abort the turn (LLM10).
 *
 * Aborting is the point: a flag alone would let the loop keep streaming until
 * it happened to finish, which is the consumption we are bounding. The shared
 * abort controller also serves the activity watchdog, so `tokenQuotaExceeded`
 * records which of the two fired.
 */
function afterModel(ctx: RunnerContext, callId: string | undefined): void {
  const turn = ctx.currentTurn;
  if (!turn) return;
  createMeteringHooks({
    tokenQuota: ctx.tokenQuota,
    costQuota: ctx.costQuota,
    callCap: ctx.callCap,
    // which limit tripped is recorded, because the abort controller is shared with
    // the activity watchdog and the failure path must tell the two apart
    stop: (reason) => {
      if (reason instanceof TokenQuotaExceededError) ctx.tokenQuotaExceeded = true;
      else if (reason instanceof CostQuotaExceededError) ctx.costQuotaExceeded = true;
      else if (reason instanceof CallCapExceededError) ctx.callCapExceeded = true;
      ctx.abortRun?.(reason);
    },
    isStopped: () =>
      ctx.tokenQuotaExceeded || ctx.costQuotaExceeded || ctx.callCapExceeded === true,
  }).afterModel({
    label: ctx.label,
    source: turn.quotaSource,
    callId,
    usage: turn.tokens,
    // opencode reports per-message `cost`, so unlike the Claude harness the cost quota can
    // trip mid-run, not only at a result boundary
    costUsd: turn.costUsd,
  });
}

// ── runner ─────────────────────────────────────────────────────────────────────

export interface RunnerContext {
  client: OpencodeClient;
  sessionID: string;
  label: string;
  orchestratorSessionID: string;
  labeler: SessionLabeler;
  toolState: ToolState;
  todoTracker?: TodoTracker | undefined;
  onActivityTimeout?: (() => void) | undefined;
  onTurnRecovered?: (() => void) | undefined;
  onToolUse?: ((event: { toolName: string; input: unknown }) => void) | undefined;
  onToolResult?:
    | ((event: { toolName: string; input: unknown; output: string }) => void)
    | undefined;
  /** current per-turn aggregator; nullable between turns. */
  currentTurn: TurnAccumulator | null;
  /**
   * Set once this harness asked the server to abort the session (`abortServerTurn`). The server
   * then publishes a `MessageAbortedError` `session.error` for the turn we cut off, possibly
   * after the next turn has begun; that error is ours, not a failure of the turn that follows.
   */
  ownAbortRequested?: boolean | undefined;
  /** monotonic event count for diagnostics. */
  eventCount: number;
  /** last activity timestamp (event-stream silence detector). */
  lastEventAt: number;
  /** message id our own submitted prompt echoes back on — see `isModelOutput`. */
  promptMessageID: string | undefined;
  /** active task dispatch metadata keyed by callID (for subagent timing). */
  taskDispatchByCallID: Map<string, { label: string; startedAt: number }>;
  /**
   * orchestrator tool callIDs already surfaced via `log.info(» ${tool}(...))`,
   * tracked so the end-of-turn fallback can re-emit only the calls the live
   * event stream missed. closes the SSE-connect race against the first
   * `session.prompt()` (the SDK opens the SSE lazily on first iteration; by
   * then the server may already have emitted the turn's tool part-updated
   * events). without the fallback those calls never appear in stdout, which
   * breaks every validator that greps for tool-call shape.
   */
  loggedToolCallIDs: Set<string>;
  /**
   * Count of orchestrator calls to an ArkWarden MCP tool. Every artifact a
   * run can leave behind — a review, a progress report, a push, a commit
   * through the shell — goes through one, whereas `read`/`grep`/`glob` leave
   * nothing. The salvage gate reads it to tell work from talk.
   */
  mcpToolCalls: number;
  /**
   * server-side `time.end` of the newest `todowrite` applied to the todo
   * tracker. the end-of-turn replay processes callIDs the live stream missed
   * — the *earliest* calls of the first turn — so without this ordering guard
   * a replayed older todo list would overwrite a newer one already applied
   * live, and the post-run flush would post the stale checklist to GitHub.
   */
  lastTodoUpdateEndMs: number;
  /** rolling stderr tail from the server process (for diagnostics). */
  recentStderr: string[];
  diagnostic: AgentDiagnostic;
  /**
   * LLM10 — the per-run token ceiling, charged from `step-finish` parts. The
   * inner watchdog bounds SILENCE; a remediation loop that cannot converge
   * streams tokens the whole time and is never silent, so it needs this
   * separate bound. Absent when there is nothing to enforce.
   */
  tokenQuota?: RunTokenQuota | undefined;
  /**
   * Set when {@link RunnerContext.tokenQuota} tripped and aborted the turn.
   * The abort controller is shared with the activity watchdog, so without this
   * flag a quota stop would be reported as "the model went silent" — the
   * opposite of what happened.
   */
  tokenQuotaExceeded: boolean;
  /**
   * The money half of LLM10 — the per-run cost ceiling, charged from the same
   * per-message parts as the token quota (opencode reports `cost` per
   * assistant message). Absent when there is nothing to enforce.
   */
  costQuota?: RunCostQuota | undefined;
  /** Set when {@link RunnerContext.costQuota} tripped — same shared-abort
   *  disambiguation as {@link RunnerContext.tokenQuotaExceeded}. */
  costQuotaExceeded: boolean;
  /** The run's cap on model calls (`max_llm_calls`). Absent → no cap. */
  callCap?: RunCallCap | undefined;
  /** Set when {@link RunnerContext.callCap} was reached and aborted the turn —
   *  same shared-abort disambiguation as {@link RunnerContext.tokenQuotaExceeded}. */
  callCapExceeded?: boolean | undefined;
  /**
   * Aborts the in-flight turn. Assigned by the runner once the turn's abort
   * controller exists (the context is built first), so it is optional here and
   * a no-op in unit tests that drive the event handlers directly.
   */
  abortRun?: ((reason: Error) => void) | undefined;
}

/**
 * reconnect backoff for the global SSE subscription. capped at the last
 * entry; the index resets as soon as an event flows again, so a healthy
 * stream that drops once pays only the first delay.
 */
const SSE_RECONNECT_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 30_000];

/**
 * orchestrate the event stream consumer for the entire server lifetime.
 *
 * NB: the SDK subscribe is lazy — the SSE fetch only opens on the first
 * iteration. so the first turn's tool part-updated events can race the
 * connect and be missed. live-stream logging is best-effort; see the
 * end-of-turn `logUnseenToolCalls` fallback for the guarantee.
 *
 * the subscription is wrapped in a reconnect loop: a single `for await` with
 * no retry meant any mid-turn stream error/end permanently killed event
 * consumption, freezing `ctx.lastEventAt` while the turn kept streaming over
 * its separate `session.prompt` connection — after the flat idle budget the
 * inner watchdog then aborted a healthy, progressing run as "model went
 * silent". reconnects continue (bounded backoff) until the signal aborts.
 */
export async function consumeEvents(ctx: RunnerContext, signal: AbortSignal): Promise<void> {
  let reconnectAttempt = 0;
  while (!signal.aborted) {
    try {
      // wire the abort signal into the SSE request itself. without it the
      // generated client falls back to an internal never-aborting signal
      // (serverSentEvents.gen.js: `options.signal ?? new AbortController().signal`),
      // so `reader.read()` parks forever once the session goes idle and the stream
      // falls silent. the teardown `await eventLoopPromise` in the run() finally
      // then blocks — `abortController.abort()` can't interrupt a `for await` that
      // never advances — until the outer process-output watchdog kills the
      // already-succeeded run once the flat idle budget elapses and reports a false
      // "stalled" (PR #876).
      const result = await ctx.client.event.subscribe({}, { signal });
      const stream = result.stream as AsyncGenerator<EventSubscribeResponse> | undefined;
      // subscribe can resolve with an error body and no stream — `for await`
      // over undefined throws immediately, so route it through the same
      // reconnect path as a dropped connection.
      if (!stream) throw new Error("event.subscribe returned no stream");
      // (re)subscribed: refresh the inner-watchdog clock so the window the
      // stream was down doesn't count as model silence — the turn kept
      // streaming over its own connection while we were reconnecting.
      ctx.lastEventAt = performance.now();
      for await (const event of stream) {
        if (signal.aborted) return;
        reconnectAttempt = 0;
        ctx.eventCount += 1;
        ctx.diagnostic.eventCount = ctx.eventCount;
        // NB: `lastEventAt` (the inner-watchdog clock) is intentionally NOT bumped
        // here — opencode's keepalive/lifecycle/idle events would otherwise mask a
        // provider stall (the model going silent mid-turn looks like steady event
        // flow). it is refreshed only on meaningful progress in `dispatchEvent`.
        markActivity();
        try {
          await dispatchEvent(ctx, event);
        } catch (err) {
          log.debug(
            `» event dispatch threw for type=${(event as { type?: string }).type ?? "?"}: ${errorMessage(err)}`,
          );
        }
      }
      if (signal.aborted) return;
      log.debug("» opencode event stream ended — resubscribing");
    } catch (err) {
      if (signal.aborted) return;
      log.warning(`» opencode event stream dropped: ${errorMessage(err)} — reconnecting`);
    }
    const delayMs =
      SSE_RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, SSE_RECONNECT_DELAYS_MS.length - 1)] ??
      30_000;
    reconnectAttempt += 1;
    try {
      await sleep(delayMs, undefined, { signal });
    } catch {
      return; // aborted during backoff
    }
  }
}

/**
 * Whether a part is the model's own output rather than our submission echoed
 * back.
 *
 * `session.prompt` publishes the prompt we just sent as a `text` part
 * immediately, BEFORE the provider has been contacted — so "any part arrived"
 * is not the signal the first-token budget wants, and gating on it would let
 * a silent provider run to the flat 15-minute budget anyway.
 *
 * The echo is the first `text` part of a turn; anything on a later message is
 * the model's. Non-text parts (`step-start` leads every assistant step) are
 * always the model's, which also covers the lazy-SSE-subscribe race past our
 * own echo.
 */
function isModelOutput(ctx: RunnerContext, part: Part): boolean {
  if (part.type !== "text") return true;
  if (ctx.promptMessageID === undefined) {
    ctx.promptMessageID = part.messageID;
    return false;
  }
  return part.messageID !== ctx.promptMessageID;
}

export async function dispatchEvent(
  ctx: RunnerContext,
  event: EventSubscribeResponse,
): Promise<void> {
  // event union covers heartbeats, session lifecycle, message lifecycle, tui,
  // mcp, etc. we only care about a small subset.
  if (event.type === "message.part.updated") {
    // real model/tool progress: token/text/reasoning streaming and tool
    // part transitions all arrive as part.updated. this is the only event
    // class that refreshes the inner-watchdog clock.
    ctx.lastEventAt = performance.now();
    if (isModelOutput(ctx, event.properties.part)) ctx.diagnostic.sawModelOutput = true;
    await onPartUpdated(ctx, event.properties.part);
    return;
  }
  if (event.type === "session.error") {
    const sessionID = event.properties.sessionID;
    if (sessionID !== ctx.orchestratorSessionID) return;
    const err = event.properties.error;
    if (ctx.ownAbortRequested && err?.name === "MessageAbortedError") {
      log.debug(`» ${ctx.label} ignoring the abort error from our own session.abort`);
      return;
    }
    const message = err ? extractErrorMessage(err) : "(no error payload)";
    if (ctx.currentTurn) ctx.currentTurn.sessionError = message;
    log.info(`» ${ctx.label} session error: ${message}`);
    return;
  }
  // session.idle / session.status are useful breadcrumbs but we don't drive
  // anything off them — the prompt() POST returns when the assistant message
  // is committed, which is also when the session goes idle.
}

function extractErrorMessage(err: {
  name?: string;
  data?: { message?: string; [key: string]: unknown };
}): string {
  if (err.data?.message) return err.data.message;
  if (err.name) return err.name;
  return JSON.stringify(err);
}

async function onPartUpdated(ctx: RunnerContext, part: Part): Promise<void> {
  const label = ctx.labeler.labelFor(part.sessionID);
  const isOrchestrator = part.sessionID === ctx.orchestratorSessionID;

  // text — only orchestrator's final text becomes the run's "output";
  // subagent text is logged but not folded into finalOutput.
  if (part.type === "text" && part.time?.end !== undefined) {
    const text = part.text.trim();
    if (!text) return;
    logAssistantText(ctx.label, label, text);
    if (isOrchestrator && ctx.currentTurn) {
      ctx.currentTurn.finalText = text;
    }
    return;
  }

  if (part.type === "reasoning" && part.time.end !== undefined) {
    const text = part.text.trim();
    if (!text) return;
    const dur = formatPartDuration(part.time);
    if (!transcriptNamed()) {
      // a run that counts its findings logs the model's reasoning at debug level only
      log.info(withLabel(label, `» thinking${dur}`));
      log.debug(withLabel(label, `» thinking (full): ${text}`));
      return;
    }
    const preview = text.length > 280 ? `${text.slice(0, 280)}…` : text;
    log.info(withLabel(label, `» thinking${dur}: ${preview.replace(/\n+/g, " ")}`));
    if (text.length > 280) log.debug(withLabel(label, `» thinking (full): ${text}`));
    return;
  }

  if (part.type === "step-finish") {
    // aggregate orchestrator AND subagent step-finish events into the same
    // per-turn accumulator. The legacy CLI harness summed both via opencode's
    // CLI `--print-logs` output; filtering subagents here would silently
    // undercount production cost/usage by the loupe subagent's
    // contribution (often the bulk of a Review-mode turn).
    if (!ctx.currentTurn) return;
    const t = part.tokens;
    if (t) {
      ctx.currentTurn.tokens.input += t.input || 0;
      ctx.currentTurn.tokens.output += t.output || 0;
      ctx.currentTurn.tokens.reasoning += t.reasoning || 0;
      ctx.currentTurn.tokens.cacheRead += t.cache?.read || 0;
      ctx.currentTurn.tokens.cacheWrite += t.cache?.write || 0;
    }
    if (typeof part.cost === "number" && Number.isFinite(part.cost)) {
      ctx.currentTurn.costUsd += part.cost;
    }
    // each step-finish part is one model call, whichever session made it
    afterModel(ctx, part.id);
    return;
  }

  if (part.type === "tool") {
    await onToolPart(ctx, part, label, isOrchestrator);
    return;
  }

  // step-start / snapshot / patch / agent / retry / compaction / subtask /
  // file: nothing actionable here.
}

async function onToolPart(
  ctx: RunnerContext,
  part: Extract<Part, { type: "tool" }>,
  label: string,
  isOrchestrator: boolean,
): Promise<void> {
  const status = part.state.status;
  const toolName = part.tool;
  const toolId = part.callID;

  // early task-dispatch announce: bind subagent sessionID to a label as soon
  // as the orchestrator's task tool transitions to "running" (where input is
  // populated). dedupe against later terminal observations via callID.
  if (
    toolName === "task" &&
    status === "running" &&
    isOrchestrator &&
    !ctx.taskDispatchByCallID.has(toolId)
  ) {
    const input = (part.state.input ?? {}) as {
      description?: string;
      subagent_type?: string;
      prompt?: string;
    };
    // this branch is already guarded by `!taskDispatchByCallID.has(toolId)`, so
    // the specialist-routing watch counts exactly once per dispatch even though
    // tool parts arrive repeatedly as the call streams.
    const dispatched = announceSubagentDispatch({
      label: ORCHESTRATOR_LABEL,
      labeler: ctx.labeler,
      input,
      dispatchMetrics: ctx.toolState.dispatchMetrics,
    });
    ctx.taskDispatchByCallID.set(toolId, {
      label: dispatched,
      startedAt: performance.now(),
    });
    return;
  }

  // terminal bookkeeping (log line, side effects) runs once per callID via
  // `processTerminalToolPart` — see its docstring for the dedup contract
  // shared with the end-of-turn fallback.
  processTerminalToolPart(ctx, part, label, isOrchestrator);
}

/**
 * shared terminal bookkeeping for a tool part: log line, dedup callID, run
 * orchestrator-side hooks (`onToolUse` → diff-coverage tracker; `todowrite` /
 * `report_progress` → todo tracker; tool-error → `lastToolError`), and emit
 * subagent-finish summary on `task` returns.
 *
 * called from both the live SSE path (`onToolPart`) and the end-of-turn
 * fallback (`logUnseenToolCalls`) — `loggedToolCallIDs` is the dedup guard
 * so each call's side effects fire exactly once across both paths. critical
 * for diff-coverage: a first-turn `Read` that races SSE attach would
 * otherwise be missed by `recordDiffReadFromToolUse`, and the subsequent
 * `create_pull_request_review` pre-flight would reject the review.
 */
export function processTerminalToolPart(
  ctx: RunnerContext,
  part: Extract<Part, { type: "tool" }>,
  label: string,
  isOrchestrator: boolean,
): void {
  const toolName = part.tool;
  const toolId = part.callID;
  const state = part.state;
  if (state.status !== "completed" && state.status !== "error") return;
  if (isOrchestrator && ctx.loggedToolCallIDs.has(toolId)) return;

  const input = state.input ?? {};
  logToolCall(label, toolName, input);
  if (isOrchestrator) ctx.loggedToolCallIDs.add(toolId);
  if (isOrchestrator && toolName.startsWith(`${arkwardenMcpName}_`)) ctx.mcpToolCalls++;

  if (state.status === "completed") {
    log.debug(withLabel(label, `  output: ${state.output}`));
  } else {
    logToolError(label, toolName, state.error, "tool call failed");
    if (isOrchestrator && ctx.currentTurn) {
      ctx.currentTurn.lastToolError = state.error;
    }
  }

  // subagent finish bookkeeping — exact callID match (v1.15 keeps callID
  // stable across the whole tool-input → tool-call → terminal chain).
  if (toolName === "task") {
    const dispatch = ctx.taskDispatchByCallID.get(toolId);
    if (dispatch) {
      const dur = ((performance.now() - dispatch.startedAt) / 1000).toFixed(1);
      const outputStr = state.status === "completed" ? state.output : "";
      const preview =
        typeof outputStr === "string" && outputStr.length > 120
          ? `${outputStr.slice(0, 120)}…`
          : outputStr;
      // the preview is the subagent's own words: a run that counts its findings leaves it out
      log.info(
        `» subagent finished: ${dispatch.label} (${dur}s, status=${state.status})` +
          (preview && transcriptNamed() ? ` — ${String(preview).replace(/\n/g, " ")}` : ""),
      );
      ctx.taskDispatchByCallID.delete(toolId);
    }
  }

  // forward orchestrator tool usage to the harness's hooks. subagent
  // tool calls don't count toward the parent's diff-coverage tracking —
  // it's the orchestrator that submits the review.
  if (isOrchestrator) {
    ctx.onToolUse?.({ toolName, input });
    if (state.status === "completed" && typeof state.output === "string") {
      ctx.onToolResult?.({ toolName, input, output: state.output });
    }
  }

  cancelTodosOnProgressReport(ctx.todoTracker, toolName);
  if (toolName === "todowrite" && ctx.todoTracker?.enabled && isOrchestrator) {
    // ordering guard: the end-of-turn replay path feeds callIDs the live
    // stream missed — the earliest calls of the first turn — so a replayed
    // todowrite can be OLDER than one already applied live. applying it would
    // regress the tracker and flush a stale checklist. compare server-side
    // completion times and skip anything older than the newest applied.
    if (state.time.end >= ctx.lastTodoUpdateEndMs) {
      ctx.lastTodoUpdateEndMs = state.time.end;
      ctx.todoTracker.update(input);
    } else {
      log.debug(`» skipping stale todowrite replay (callID ${toolId})`);
    }
  }
}

/** One session's transcript, as `session.messages` returns it. */
type SessionMessages = NonNullable<
  Awaited<ReturnType<OpencodeClient["session"]["messages"]>>["data"]
>;

/**
 * end-of-turn safety net for tool-call bookkeeping. queries `session.messages`
 * for the canonical orchestrator transcript and replays any tool callID the
 * live event stream hasn't already processed — closes the SSE-connect race
 * documented on `loggedToolCallIDs`. `session.prompt`'s own `data.parts` is
 * only the final assistant message's parts (mostly text/reasoning); the tool
 * calls in earlier steps of the same turn live on prior messages, so we need
 * the full session-scoped read.
 *
 * delegates to `processTerminalToolPart` so the same side effects fire as
 * on the live SSE path: log line, `onToolUse` (diff-coverage feed),
 * `todoTracker` updates, `lastToolError`. completed/errored parts only;
 * pending states are inflight and not yet meaningful.
 */
async function logUnseenToolCalls(
  ctx: RunnerContext,
  prefetched?: SessionMessages | undefined,
): Promise<void> {
  try {
    let messages = prefetched;
    if (!messages) {
      const resp = await ctx.client.session.messages({
        sessionID: ctx.orchestratorSessionID,
      });
      if (resp.error || !resp.data) return;
      messages = resp.data;
    }
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type !== "tool") continue;
        processTerminalToolPart(ctx, part, ORCHESTRATOR_LABEL, true);
      }
    }
  } catch (err) {
    log.debug(`» logUnseenToolCalls failed: ${errorMessage(err)}`);
  }
}

export function formatPartDuration(time: { start?: number; end?: number } | undefined): string {
  if (!time || typeof time.start !== "number" || typeof time.end !== "number") return "";
  if (time.end <= time.start) return "";
  return ` (${((time.end - time.start) / 1000).toFixed(1)}s)`;
}

// ── per-turn execution ─────────────────────────────────────────────────────────

/**
 * backoff schedule for transport-level `session.prompt` retries (one entry
 * per retry). the session is warm and server-side, so re-posting after a
 * dropped connection is cheap; anything outliving ~13s of backoff is treated
 * as a real failure.
 */
const PROMPT_TRANSPORT_RETRY_DELAYS_MS: readonly number[] = [3_000, 10_000];

/** Longest the server may take to acknowledge an abort before the run goes on without it. */
const SESSION_ABORT_TIMEOUT_MS = 5_000;

/**
 * Ask the opencode server to stop whatever turn the orchestrator session is
 * running. The watchdog's abort only cancels the CLIENT's fetch; the server
 * keeps working the turn it accepted, so a second prompt posted to the same
 * session would queue behind it, run beside it, or be refused as busy. Called
 * before a salvage prompt and before a transport retry. Best effort: a server
 * that cannot answer is no worse off than before.
 */
async function abortServerTurn(ctx: RunnerContext): Promise<void> {
  ctx.ownAbortRequested = true;
  const stopTimer = new AbortController();
  try {
    const timeout = sleep(SESSION_ABORT_TIMEOUT_MS, undefined, { signal: stopTimer.signal }).catch(
      () => undefined,
    );
    await Promise.race([ctx.client.session.abort({ sessionID: ctx.sessionID }), timeout]);
  } catch (err) {
    log.debug(`» opencode session abort failed: ${errorMessage(err)}`);
  } finally {
    stopTimer.abort();
  }
}

/**
 * Prompt for a transport retry once the server is known to hold the interrupted turn's user
 * message: the task is already in the session, so repeating it would put it there twice and
 * invite the model to redo work that was applied.
 */
export const TRANSPORT_RESUME_PROMPT =
  "SESSION INTERRUPTED — the connection to the model server dropped during the previous turn, not because of anything you did. " +
  "Continue the task from where you left off. Re-check the result of your last action before repeating it — it may or may not have completed.";

/**
 * Whether the server recorded a user message at or after `sinceMs`, i.e. accepted the prompt of
 * the turn whose transport then failed. Fails toward `false`: resending the full task is the safe
 * side of not knowing, a continue prompt for a task the session never received is not.
 */
async function promptWasAccepted(ctx: RunnerContext, sinceMs: number): Promise<boolean> {
  try {
    const resp = await ctx.client.session.messages({ sessionID: ctx.sessionID });
    if (resp.error || !resp.data) return false;
    return resp.data.some((m) => m.info.role === "user" && m.info.time.created >= sinceMs);
  } catch {
    return false;
  }
}

/**
 * Run a single prompt turn against the persistent server. Resets the per-turn
 * accumulator, calls `client.session.prompt()`, then assembles an AgentResult
 * from the returned AssistantMessage + accumulated event state.
 *
 * Token / cost: `AssistantMessage.tokens` and `.cost` are authoritative for
 * the turn. The event-stream accumulator is a fallback / sanity-check path
 * used when the response is missing (e.g. abort, transport error) — and as
 * the only source of per-step subagent attribution if we ever surface it.
 */
export async function runPromptTurn(
  ctx: RunnerContext,
  params: {
    text: string;
    model: { providerID: string; modelID: string } | undefined;
    signal: AbortSignal;
  },
): Promise<AgentResult> {
  const start = performance.now();
  // record the turn boundary in milliseconds (matches AssistantMessage.time.created)
  // so the post-turn aggregator can isolate this turn's messages from the prior
  // turns' messages on the same persistent orchestrator session.
  const turnStartMs = Date.now();
  ctx.currentTurn = newTurn();
  const turn = ctx.currentTurn;

  let part: TextPartInput = { type: "text", text: params.text };

  // re-arm the pre-first-token budget for every turn: a resumed turn waits on
  // the provider exactly the way the first one does.
  ctx.promptMessageID = undefined;
  // both fields describe the turn in flight, never a past one: the outer
  // process-output timer can terminalize the run long after a fire the harness
  // recovered from, and would otherwise render that stale fire's story.
  // `sawModelOutput` lives on the diagnostic (not a runner field mirrored into
  // it at fire time) because it also selects the watchdog's budget — see
  // AGENT_FIRST_EVENT_TIMEOUT_MS — and the renderer reads it to decide whether
  // a hang is explained.
  ctx.diagnostic.sawModelOutput = false;
  ctx.diagnostic.idleSec = undefined;

  let assistant: AssistantMessage | undefined;
  let returnedParts: Part[] | undefined;
  let networkError: string | null = null;
  // bounded transport-level retry: a thrown fetch error (ECONNRESET during a
  // GC pause) or a transient server-side error body would otherwise end the
  // run despite a warm server and a live, resumable session — the post-run
  // loop breaks on the first `success: false`. deterministic provider errors
  // (assistant.error) and watchdog aborts are never retried.
  for (let attempt = 0; ; attempt++) {
    assistant = undefined;
    returnedParts = undefined;
    networkError = null;
    // a failed attempt's error and partial text belong to that attempt, not to the retry's
    // verdict; tokens and cost stay, they were spent (and metered under this turn's quota key)
    turn.sessionError = null;
    turn.lastToolError = null;
    turn.finalText = "";
    try {
      const response = await ctx.client.session.prompt(
        {
          sessionID: ctx.sessionID,
          parts: [part],
          ...(params.model ? { model: params.model } : {}),
        },
        // wire the inner activity watchdog's abort signal into the SDK request
        // — without this a hung HTTP keeps the run stuck even after the
        // watchdog fires.
        { signal: params.signal },
      );
      if (response.error) {
        networkError = formatPromptError(response.error);
      } else if (response.data) {
        assistant = response.data.info;
        returnedParts = response.data.parts;
      } else {
        // neither error nor data — malformed/partial SDK response. don't silently
        // succeed with an empty AgentResult; treat as a failure so the gate loop
        // surfaces it instead of looping on a "successful" no-op.
        networkError = "opencode prompt returned neither data nor error";
      }
    } catch (err) {
      networkError = errorMessage(err);
    }
    const delayMs = PROMPT_TRANSPORT_RETRY_DELAYS_MS[attempt];
    if (!networkError || params.signal.aborted || delayMs === undefined) break;
    log.warning(
      `» opencode prompt transport failure (attempt ${attempt + 1}/${PROMPT_TRANSPORT_RETRY_DELAYS_MS.length + 1}): ${networkError} — retrying in ${Math.round(delayMs / 1000)}s`,
    );
    try {
      await sleep(delayMs, undefined, { signal: params.signal });
    } catch {
      break; // aborted during backoff — surface the failure as-is
    }
    // the first prompt may have reached the server before the connection failed:
    // stop it so the retry is the only turn running on the session.
    await abortServerTurn(ctx);
    // the server may already hold the task: then say "continue", not the whole task again
    if (await promptWasAccepted(ctx, turnStartMs)) {
      part = { type: "text", text: TRANSPORT_RESUME_PROMPT };
    }
  }
  const durationMs = performance.now() - start;

  // authoritative cost/usage: walk every assistant message that landed during
  // this turn (orchestrator session + any subagent sessions dispatched while
  // it ran) and sum tokens + cost. The step-finish accumulator and the live
  // AssistantMessage from session.prompt are both non-authoritative for a
  // multi-step turn — step-finish events arrive on the SSE stream after
  // session.prompt has already resolved (at least for the final message),
  // and AssistantMessage carries only the final message's usage. Mirrors v1's
  // accumulator-after-the-fact model but driven by the canonical message
  // store instead of best-effort SSE sniffing.
  const { usage: aggregatedUsage, orchestratorMessages } = await aggregateTurnUsage(
    ctx,
    turnStartMs,
  );
  const usage = aggregatedUsage ?? buildUsage(turn, assistant);

  // surface the rendered final text. preference order:
  //   1. orchestrator text part with time.end set (captured by event loop)
  //   2. text part on the returned response (when present)
  //   3. assistant message id as a last-resort placeholder
  const finalText = turn.finalText || extractTextFromParts(returnedParts) || "";

  await logUnseenToolCalls(ctx, orchestratorMessages);

  log.info(`» ${ctx.label} turn completed in ${Math.round(durationMs)}ms`);
  if (usage) {
    logTokenTable({
      input: usage.inputTokens - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0),
      cacheRead: usage.cacheReadTokens ?? 0,
      cacheWrite: usage.cacheWriteTokens ?? 0,
      output: usage.outputTokens,
      costUsd: usage.costUsd,
    });
  }

  // failure modes, in order of authority:
  //   1. transport / SDK-side error (response.error or thrown)
  //   2. AssistantMessage.error set by the provider (auth, context overflow, etc.)
  //   3. session.error event observed during the turn
  if (networkError) {
    // a watchdog-fired abort surfaces here as a caught `session.prompt`
    // rejection (or an aborted `response.error`), not a throw that escapes to
    // the caller. classify it as an `activity timeout` so `renderRunError`
    // routes it through the hang renderer; any other transport failure falls
    // through to the generic humanized renderer.
    const quotaStopped = ctx.tokenQuotaExceeded || ctx.costQuotaExceeded;
    const callCapStopped = ctx.callCapExceeded === true;
    return {
      success: false,
      output: finalText,
      error: ctx.tokenQuotaExceeded
        ? // the abort controller is shared with the activity watchdog, so the
          // quota flags must be checked FIRST — otherwise a run stopped for
          // consuming too much would be reported as one that went silent.
          (ctx.tokenQuota?.gap() ?? "run token quota exhausted")
        : ctx.costQuotaExceeded
          ? (ctx.costQuota?.gap() ?? "run cost quota exhausted")
          : callCapStopped
            ? (ctx.callCap?.gap() ?? "run model-call cap reached")
            : params.signal.aborted
              ? `activity timeout: the model went silent and the turn was aborted by the activity watchdog (${networkError})`
              : `opencode prompt failed: ${networkError}`,
      usage,
      // typed, so a caller can branch on the cause rather than on the prose
      // above — which is assembled from three different sources. No grace turn
      // reads it on this harness (see postRun.ts for why).
      ...(quotaStopped
        ? { stopReason: "quota" as const }
        : callCapStopped
          ? { stopReason: "call_cap" as const }
          : {}),
    };
  }
  if (assistant?.error) {
    return {
      success: false,
      output: finalText,
      error: `provider error: ${extractErrorMessage(assistant.error)}`,
      usage,
    };
  }
  if (turn.sessionError) {
    return {
      success: false,
      output: finalText,
      error: `session error: ${turn.sessionError}`,
      usage,
    };
  }

  return { success: true, output: finalText, usage };
}

/**
 * Sum the cost + tokens of every assistant message created during this turn,
 * across the orchestrator session AND any subagent sessions dispatched while
 * it ran. Authoritative: the SDK's own cost/tokens fields per message are the
 * source of truth, identical to what `opencode --print-logs` aggregated in v1.
 */
async function aggregateTurnUsage(
  ctx: RunnerContext,
  turnStartMs: number,
): Promise<{ usage: AgentUsage | undefined; orchestratorMessages: SessionMessages | undefined }> {
  // labeler tracks every sessionID we've observed events from on the
  // global SSE stream, including any subagent (task tool) child sessions.
  const sessionIDs = new Set<string>([ctx.orchestratorSessionID]);
  for (const [sessionID] of ctx.labeler.entries()) {
    sessionIDs.add(sessionID);
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  let counted = 0;

  // one read per session, all at once: the orchestrator's transcript also feeds
  // the end-of-turn tool-call replay, so it is not fetched a second time.
  const fetched = await Promise.all(
    [...sessionIDs].map(async (sessionID) => {
      try {
        const resp = await ctx.client.session.messages({ sessionID });
        return { sessionID, resp, error: undefined };
      } catch (error) {
        return { sessionID, resp: undefined, error };
      }
    }),
  );
  let orchestratorMessages: SessionMessages | undefined;

  for (const { sessionID, resp, error } of fetched) {
    try {
      if (error) throw error;
      if (!resp || resp.error || !resp.data) continue;
      if (sessionID === ctx.orchestratorSessionID) orchestratorMessages = resp.data;
      // the specialist-routing watch rides along with the walk that is already
      // happening: this loop is per-SESSION, so the orchestrator/subagent split
      // is a label lookup rather than a second pass. Accumulated per session
      // and recorded once, so a session with many messages is one call.
      let sessionBillable = 0;
      for (const msg of resp.data) {
        if (msg.info.role !== "assistant") continue;
        if (msg.info.time.created < turnStartMs) continue;
        const t = msg.info.tokens;
        inputTokens += t.input || 0;
        outputTokens += t.output || 0;
        cacheReadTokens += t.cache?.read || 0;
        cacheWriteTokens += t.cache?.write || 0;
        costUsd += msg.info.cost || 0;
        sessionBillable +=
          (t.input || 0) + (t.output || 0) + (t.cache?.read || 0) + (t.cache?.write || 0);
        counted++;
      }
      // the orchestrator session is known by identity, not by label lookup —
      // `labelFor` would also return the orchestrator label for any session it
      // failed to bind, which would silently under-count the subagent share.
      ctx.toolState.dispatchMetrics.recordTokens(
        sessionID === ctx.orchestratorSessionID
          ? ORCHESTRATOR_LABEL
          : ctx.labeler.labelFor(sessionID),
        sessionBillable,
      );
    } catch (err) {
      log.debug(`» aggregateTurnUsage failed for session ${sessionID}: ${errorMessage(err)}`);
    }
  }

  if (counted === 0) return { usage: undefined, orchestratorMessages };

  const total = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (total === 0 && outputTokens === 0 && costUsd === 0) {
    return { usage: undefined, orchestratorMessages };
  }

  return {
    usage: {
      agent: "arkwarden",
      inputTokens: total,
      outputTokens,
      cacheReadTokens: cacheReadTokens || undefined,
      cacheWriteTokens: cacheWriteTokens || undefined,
      costUsd: costUsd > 0 ? costUsd : undefined,
    },
    orchestratorMessages,
  };
}

export function buildUsage(
  turn: TurnAccumulator,
  assistant: AssistantMessage | undefined,
): AgentUsage | undefined {
  // Prefer the step-finish accumulator: it sums every LLM call across the
  // whole turn (orchestrator iterations + any subagent dispatches). The
  // AssistantMessage at the SDK boundary only carries the *final* assistant
  // message's tokens/cost — for a multi-step Review-mode turn that's just
  // the closing acknowledgment, missing the bulk of the work. Fall back to
  // assistant.tokens only if the accumulator is empty (e.g., the turn
  // errored before any step-finish events landed).
  const t = turn.tokens;
  const fromAccumulator = buildAgentUsage({
    agent: "arkwarden",
    input: t.input,
    output: t.output,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
    costUsd: turn.costUsd,
  });
  if (fromAccumulator) return fromAccumulator;
  if (assistant) {
    const at = assistant.tokens;
    return buildAgentUsage({
      agent: "arkwarden",
      input: at.input || 0,
      output: at.output || 0,
      cacheRead: at.cache?.read || 0,
      cacheWrite: at.cache?.write || 0,
      costUsd: assistant.cost || 0,
    });
  }
  return undefined;
}

export function extractTextFromParts(parts: Part[] | undefined): string | undefined {
  if (!parts) return undefined;
  const texts: string[] = [];
  for (const p of parts) {
    if (p.type === "text" && p.text) texts.push(p.text);
  }
  const joined = texts.join("\n").trim();
  return joined || undefined;
}

export function formatPromptError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const obj = error as {
      message?: string;
      error?: { message?: string };
      data?: unknown;
    };
    if (obj.message) return obj.message;
    if (obj.error?.message) return obj.error.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

// ── inner activity timer ───────────────────────────────────────────────────────

/**
 * Sent when the watchdog cut a turn off mid-flight. Deliberately terse, and
 * only ever billed on the salvage path — never on a healthy run.
 */
const WATCHDOG_SALVAGE_PROMPT =
  "Your previous turn was cut off mid-response by a provider stall. Nothing you had not already submitted through a tool was saved. Continue from where you stopped and submit your work now — do not restart your analysis.";

/**
 * Start an event-silence watchdog. The outer process-level activity timer
 * (main.ts `createProcessOutputActivityTimeout`) watches `process.stdout.write`
 * which our harness log lines drive — but it doesn't see SSE event silence
 * when the harness is itself quiet. This inner timer specifically watches
 * `ctx.lastEventAt` and fires `onActivityTimeout` so main.ts can tear down
 * the MCP server early, mirroring the per-spawn watchdog in `subprocess.ts`.
 *
 * `ctx.lastEventAt` is refreshed only on meaningful progress (token/tool
 * part.updated), so any prolonged gap with no progress advances the clock —
 * including a long in-flight tool call. the budget is the same flat idle
 * timeout as the outer watchdog, sized to exceed the worst-case legitimate
 * silent tool window (#760), so a real tool can't trip it; a genuinely stalled
 * provider or a hung tool does, at the flat budget.
 *
 * Before the model's first output the tighter {@link AGENT_FIRST_EVENT_TIMEOUT_MS}
 * applies instead: the flat budget exists to protect an in-flight tool call,
 * and no tool has been called yet.
 *
 * The interval spans the whole run, so it also watches the gap BETWEEN turns.
 * A fire there arms the safety net but never stands it down — the next turn's
 * `armForTurn()` clears the latch, so `firedThisTurn()` reads false at that
 * turn's end.
 */
export function startInnerActivityWatchdog(params: {
  ctx: RunnerContext;
  timeoutMs: number;
  /** aborts only the CURRENT turn — never the run-scoped controller. */
  abortTurn: () => void;
}): { stop: () => void; armForTurn: () => void; firedThisTurn: () => boolean } {
  let fired = false;
  let everFired = false;
  const id = setInterval(() => {
    if (fired) return;
    const idleMs = performance.now() - params.ctx.lastEventAt;
    const compiledMs = params.ctx.diagnostic.sawModelOutput
      ? params.timeoutMs
      : AGENT_FIRST_EVENT_TIMEOUT_MS;
    // the e2e override is SPENT ON THE FIRST FIRE. its whole point is to abort
    // one turn on demand and then watch the salvage; clamping the salvage just
    // as hard aborts that too, and both turns draw first-token latency from
    // the same distribution — so a value low enough to trip turn 1 trips the
    // salvage at the same rate, and one high enough for the salvage never
    // fires at all. that is the one setting which cannot produce a LANDED
    // salvage.
    const budgetMs = everFired
      ? compiledMs
      : watchdogBudgetMs(
          compiledMs,
          params.ctx.diagnostic.sawModelOutput
            ? "ARKWARDEN_E2E_ACTIVITY_TIMEOUT_MS"
            : "ARKWARDEN_E2E_FIRST_EVENT_TIMEOUT_MS",
        );
    if (idleMs <= budgetMs) return;
    fired = true;
    everFired = true;
    const idleSec = Math.round(idleMs / 1000);
    // record structurally: the reject string the harness raises carries only
    // prose, so the hang report cannot recover the span by parsing it.
    params.ctx.diagnostic.idleSec = idleSec;
    log.info(
      params.ctx.diagnostic.sawModelOutput
        ? `» no opencode events for ${idleSec}s — aborting in-flight prompt and notifying harness`
        : `» no opencode events for ${idleSec}s — the provider never returned a first token; aborting in-flight prompt and notifying harness`,
    );
    params.abortTurn();
    // the safety net is armed HERE and not after the turn returns, because an
    // abort the agent ignores would otherwise hang with nothing watching. the
    // harness stands it down via `onTurnRecovered` the moment the turn does
    // come back, so it only ever guards the abort→return window.
    try {
      params.ctx.onActivityTimeout?.();
    } catch (err) {
      log.debug(`inner activity callback threw: ${errorMessage(err)}`);
    }
  }, 5_000);
  id.unref?.();
  return {
    stop: () => clearInterval(id),
    /**
     * Start a turn's idle budget from now. The clock must be reset WITH the
     * latch: `lastEventAt` only advances on model output, so a turn following
     * a stall would inherit the full stalled interval and be aborted on the
     * very next 5s tick — killing the salvage before the provider could
     * answer. It is the right semantics for an ordinary resume too, whose
     * budget should not be pre-spent by the post-run gate checks that ran
     * between turns.
     */
    armForTurn: () => {
      fired = false;
      params.ctx.lastEventAt = performance.now();
    },
    firedThisTurn: () => fired,
  };
}

// ── agent entrypoint ───────────────────────────────────────────────────────────

export const opencode = agent({
  name: "opencode",
  install: installCli,
  run: async (ctx) => {
    const cliPath = await installCli();

    const rawModel = ctx.resolvedModel ?? autoSelectModel();

    // rawModel is the authoritative "what actually ran" — including the
    // auto-select pick that main.ts cannot know (it's opencode-specific:
    // folding it into `resolvedModel` earlier would mis-route `resolveAgent`).
    // overwrite the pre-agent best-effort so `toolState.model` (the "Using `…`"
    // footer badge) reflects the real model.
    if (rawModel) ctx.toolState.model = rawModel;

    // bedrock route: opencode's `amazon-bedrock` provider expects the model
    // in `amazon-bedrock/<bedrock-id>` form. detect via env-var sentinel
    // (same pattern as claude.ts). do not gate on Anthropic-vs-other — that
    // discriminant lives in resolveAgent.
    const isBedrockRoute = matchesRouteSentinel(BEDROCK_MODEL_ID_ENV, rawModel);
    const vertexModel = resolveVertexOpenCodeModel(rawModel);
    // openai-compatible route: opencode's custom-provider block is keyed on
    // `openai-compatible/<id>`; the provider definition (baseURL/apiKey/models)
    // is injected in buildSecurityConfig. Precedence (bedrock → vertex →
    // openai-compatible) mirrors resolveAgent's, so a contrived dual-env-var
    // misconfiguration resolves to the same backend in both places.
    const openAiCompatModel = resolveOpenAiCompatibleOpenCodeModel(rawModel);
    const model = isBedrockRoute
      ? `amazon-bedrock/${rawModel}`
      : (vertexModel ?? openAiCompatModel ?? rawModel);

    const { homeEnv, configDir: opencodePluginDir } = prepareAgentHome(ctx, "opencode", "plugin");
    // the agent's HOME is a fresh tmpdir with no model cache: seed the live catalogue
    // there too, or its server starts on the snapshot compiled into the binary
    await seedModelsCatalog(openCodeCacheHome(liveEnv(), homeEnv.HOME));
    // what the native write tools must never reach, in any mode: the gate plugin and the
    // agent's config trees under the tmpdir, the write policy, the action's own code. Enforced
    // by the `edit` permission below and by the gate plugin itself (engineOwnedPaths.ts).
    const ownedPaths = engineOwnedPaths({
      tmpdir: ctx.tmpdir,
      files: [writePolicyPath(ctx.tmpdir)],
    });
    // materialize CODEX_AUTH_JSON into the runner's real $HOME/.local/share/
    // opencode/auth.json so OpenCode's CodexAuthPlugin picks it up. see
    // src/utils/agent/codexHome.ts.
    const codexAuth = installCodexAuth();

    // + the runner's own files and Terraform state (nativeReadDenies.ts)
    const nativeReadRules = {
      "*": "allow",
      ...GIT_NATIVE_READ_DENY_OPENCODE,
      ...nativeFileDenyOpencode(liveEnv(), ctx.tmpdir),
      // the git askpass scripts: each holds the port and live code that fetch the token
      [`${ctx.tmpdir}/${ASKPASS_DIR_PREFIX}*`]: "deny",
    };
    // `edit` is opencode's one write permission (edit, write, patch, multiedit), so
    // the runner files ($GITHUB_ENV, $GITHUB_PATH) and state get the same denies
    const nativeEditRules = {
      "*": "allow",
      ...GIT_NATIVE_WRITE_DENY_OPENCODE,
      ...nativeFileDenyOpencode(liveEnv(), ctx.tmpdir),
      ...engineOwnedEditDenyOpencode(ownedPaths),
      [`${ctx.tmpdir}/${ASKPASS_DIR_PREFIX}*`]: "deny",
    };
    const deniedOf = (rules: Record<string, string>) =>
      Object.keys(rules).filter((key) => rules[key] === "deny");
    // install the subagent gate into opencode's auto-discovered plugin dir
    // (under the tmpdir-redirected XDG_CONFIG_HOME). v2 installs ONLY the gate,
    // not the events re-emitter — it reads subagent events off the SDK stream,
    // so the re-emitter would be dead weight. see src/agents/opencodePlugin.ts.
    writeFileSync(
      join(opencodePluginDir, ARKWARDEN_OPENCODE_GATE_PLUGIN_FILENAME),
      buildOpencodeSubagentGateSource(
        ctx.subagentDeniedTools,
        writePolicyPath(ctx.tmpdir),
        webFetchHostsOf(ctx),
        ownedPaths,
        // the permission rules below judge a path as written; the gate follows its links
        {
          roots: [repoRootOrCwd(), ctx.tmpdir],
          // opencode saves truncated tool output here and tells the model to read it. In a
          // codex run that is outside the roots; the directory above holds auth.json.
          readRoots: codexAuth ? [join(codexAuth.xdgDataHome, "opencode", "tool-output")] : [],
          readDeny: deniedOf(nativeReadRules),
          writeDeny: deniedOf(nativeEditRules),
        },
      ),
    );
    // the gate imports nothing: do not make the first request wait for opencode to install
    // its plugin SDK into each of this run's config directories (minutes on a hosted runner).
    // `~/.opencode` is one of them because the bundled skills live there.
    skipOpencodePluginInstall(dirname(opencodePluginDir));
    skipOpencodePluginInstall(join(homeEnv.HOME, ".opencode"));

    // OPENCODE_PERMISSION has absolute highest precedence (merged after managed/MDM configs).
    // external_directory gates ALL native filesystem tools (Read, Write, Edit, Glob, Grep, etc.)
    // for paths outside the project root. last-match-wins: deny everything, then allow /tmp.
    // it judges a path as written, so the gate plugin checks where each one really leads and
    // holds it to the checkout and the run's temp dir (`nativeFence` above).
    // codex auth lives at /var/lib/arkwarden/opencode/auth.json in CI (see codexHome.ts),
    // which is outside /tmp/* — deny-default protects it from native FS tools.
    //
    // read + edit rules deny git surfaces INSIDE the project root, where
    // external_directory short-circuits (Instance.containsPath). edit denies
    // ALL of .git (blanket write — nothing legit writes .git via native tools;
    // MCP git tools run in the action process, outside this gate); read denies
    // only .git/config (narrow — broad .git read-blocks break orientation reads
    // like .git/HEAD, and ASKPASS keeps live tokens out of .git/config). `*` is
    // recursive in opencode's Wildcard dialect. grep/glob match the search
    // pattern not a filepath, so they can't be path-denied. canonical
    // surfaces: @arkwarden/sandbox/nativeFsDenies.
    const permissionOverride = JSON.stringify({
      external_directory: { "*": "deny", "/tmp/*": "allow" },
      read: nativeReadRules,
      edit: nativeEditRules,
    });

    const repoDir = process.cwd();

    // PWD is pinned to the repo dir — see baseAgentEnv for why. opencode-ai
    // (≥1.14) resolves the session's `directory` from `process.env.PWD`, so any
    // in-server tool that re-resolves cwd locally lands in repoDir.
    const serverAuth = opencodeServerAuth();
    const env: NodeJS.ProcessEnv = {
      ...OPENCODE_NPM_BACKSTOP_ENV,
      ...baseAgentEnv(homeEnv, repoDir),
      // the checkout is the PR's, not the repo owner's: its opencode.json (`mcp.*.command` runs a
      // program with this environment), `.opencode` plugins and tools, agents and AGENTS.md /
      // CLAUDE.md instructions are not loaded. The engine's own configuration, plugin and skills
      // come from OPENCODE_CONFIG_CONTENT and the run's HOME, which this leaves alone (the prompt
      // tells the agent to read the repo's AGENTS.md itself). Present in the pinned 1.19.6.
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      ...serverAuth.env,
      OPENCODE_CONFIG_CONTENT: buildSecurityConfig(ctx, model),
      OPENCODE_PERMISSION: permissionOverride,
      // the opencode server expands {env:ARKWARDEN_MCP_TOKEN} in the MCP header
      // from here; set only on this spawn env (not process.env) so the MCP shell
      // sandbox + any dependency-install subprocess never inherit it.
      [MCP_SERVER_TOKEN_ENV]: ctx.mcpServerToken,
      GOOGLE_GENERATIVE_AI_API_KEY:
        cloudEnv.GOOGLE_GENERATIVE_AI_API_KEY || cloudEnv.GEMINI_API_KEY,
    };
    if (codexAuth) {
      env.XDG_DATA_HOME = codexAuth.xdgDataHome;
      delete env.OPENAI_API_KEY;
    }

    log.debug(`» starting ${PRODUCT_NAME} (OpenCode, in-process SDK): ${cliPath}`);
    log.debug(`» working directory: ${repoDir}`);

    // ── boot server + create session ─────────────────────────────────────────
    const server = await bootOpencodeServer({ cliPath, env, cwd: repoDir });
    // the SDK's bundled fetch tries to disable per-request timeouts via the
    // bun-only `req.timeout = false` no-op, which does nothing under node/undici
    // — so undici's default 300s headers/body timeout aborts any turn that
    // streams for >5min as `TypeError: fetch failed`. wire an unbounded undici
    // dispatcher through a custom fetch (createOpencodeClient's `fetch` override
    // bypasses the SDK's own fetch) so a long turn isn't capped client-side.
    // the inner activity watchdog below — not undici — is what bounds true stalls.
    const dispatcher = new Agent({
      headersTimeout: 0,
      bodyTimeout: 0,
      connectTimeout: 0,
    });
    // forward the request through undici's own dispatcher-aware fetch (Agent and
    // fetch from the same package, so `dispatcher` typechecks with no cast). the
    // SDK hands our override a global `Request`, which the esbuild-bundled undici
    // realm can't consume directly ("Failed to parse URL from [object Request]"),
    // so we re-state its fields explicitly. `duplex: "half"` is required by the
    // fetch spec whenever a stream body is sent.
    const fetchWithoutTimeout: typeof fetch = (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      return undiciFetch(request.url, {
        method: request.method,
        headers: [...request.headers],
        body: request.body,
        duplex: "half",
        signal: request.signal,
        dispatcher,
      });
    };
    try {
      const client = createOpencodeClient({
        baseUrl: server.baseUrl,
        directory: repoDir,
        headers: serverAuth.headers,
        fetch: fetchWithoutTimeout,
      });

      const sessionResp = await client.session.create({ title: PRODUCT_NAME });
      if (sessionResp.error || !sessionResp.data) {
        const msg = sessionResp.error
          ? formatPromptError(sessionResp.error)
          : "session.create returned no data";
        return {
          success: false,
          output: "",
          error: `opencode session.create failed: ${msg}`,
        };
      }
      const sessionID = sessionResp.data.id;
      log.info(`» opencode session: ${sessionID}`);

      // bind the orchestrator label up front. without this, the first
      // foreign sessionID we see (a subagent) would consume the ORCHESTRATOR
      // slot in the labeler's FIFO and every label downstream would shift.
      const labeler = new SessionLabeler();
      labeler.labelFor(sessionID);

      const runnerCtx: RunnerContext = {
        client,
        sessionID,
        label: PRODUCT_NAME,
        orchestratorSessionID: sessionID,
        labeler,
        toolState: ctx.toolState,
        todoTracker: ctx.todoTracker,
        onActivityTimeout: ctx.onActivityTimeout,
        onTurnRecovered: ctx.onTurnRecovered,
        onToolUse: ctx.onToolUse,
        onToolResult: ctx.onToolResult,
        currentTurn: null,
        eventCount: 0,
        lastEventAt: performance.now(),
        promptMessageID: undefined,
        taskDispatchByCallID: new Map(),
        loggedToolCallIDs: new Set(),
        mcpToolCalls: 0,
        lastTodoUpdateEndMs: 0,
        recentStderr: server.recentStderr,
        diagnostic: {
          label: PRODUCT_NAME,
          recentStderr: server.recentStderr,
          lastProviderError: undefined,
          eventCount: 0,
          idleSec: undefined,
          sawModelOutput: false,
        },
        tokenQuota: ctx.tokenQuota,
        tokenQuotaExceeded: false,
        costQuota: ctx.costQuota,
        costQuotaExceeded: false,
        callCap: ctx.callCap,
        callCapExceeded: false,
      };
      ctx.toolState.agentDiagnostic = runnerCtx.diagnostic;

      // server stderr → provider-error attribution (same pattern as the
      // old CLI subprocess harness's onStderr handler).
      // buffered per line: a provider error split across two chunks (or a
      // multi-byte character cut at a chunk boundary) must still match.
      const providerStderrDecoder = new StringDecoder("utf8");
      let providerStderrPartial = "";
      const scanProviderStderrLine = (line: string): void => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const providerError = detectProviderError(trimmed);
        if (providerError) runnerCtx.diagnostic.lastProviderError = providerError;
      };
      server.proc.stderr?.on("data", (chunk: Buffer) => {
        providerStderrPartial += providerStderrDecoder.write(chunk);
        const lines = providerStderrPartial.split("\n");
        providerStderrPartial = lines.pop() ?? "";
        for (const line of lines) scanProviderStderrLine(line);
      });
      server.proc.stderr?.on("end", () => {
        providerStderrPartial += providerStderrDecoder.end();
        scanProviderStderrLine(providerStderrPartial);
        providerStderrPartial = "";
      });

      // RUN-SCOPED: the SSE event loop, the quota hard-stop and the outer
      // `finally` bind to this, so it must OUTLIVE a stalled turn. Before the
      // split below, the watchdog aborted this one controller — which killed
      // the event loop and left every subsequent `session.prompt` rejecting as
      // already-aborted, so the post-run resume loop was structurally dead and
      // a whole run's model time was discarded with nothing submitted.
      const runController = new AbortController();
      runnerCtx.abortRun = (reason) => runController.abort(reason);
      // PER-TURN: replaced for each prompt, and the only thing the watchdog
      // aborts. `AbortSignal.any` keeps run-scoped cancellation (quota trip,
      // outer teardown) reaching the in-flight turn.
      let turnController = new AbortController();
      const nextTurnSignal = () => {
        turnController = new AbortController();
        return AbortSignal.any([runController.signal, turnController.signal]);
      };

      const eventLoopPromise = consumeEvents(runnerCtx, runController.signal).catch((err) => {
        // SSE stream breakage during cleanup is expected; only surface during
        // active operation.
        if (!runController.signal.aborted) {
          log.warning(`» opencode event subscription ended: ${errorMessage(err)}`);
        }
      });

      const watchdog = startInnerActivityWatchdog({
        ctx: runnerCtx,
        // model-stall budget: how long the orchestrator may stream NO progress
        // (no token/tool part.updated) before we tear the turn down. opencode's
        // keepalive/lifecycle events keep the outer process-output monitor
        // alive even while the model is silent, so this inner timer is the only
        // stall detector for the v2 SSE path. it shares the flat idle budget so
        // a long synchronous tool call (no part.updated while it runs) can't
        // false-positive it.
        timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
        abortTurn: () => turnController.abort(),
      });

      const sdkModel = parseModel(model);

      // one salvage per run. the stall is provider-side, so a second attempt in
      // the same run is unlikely to differ, and each one costs up to a full idle
      // budget — the outer run cap still bounds the worst case either way.
      let salvagesLeft = 1;

      /**
       * Run one prompt turn, and re-prompt ONCE if the activity watchdog cut it
       * off mid-flight. The turn's own controller is dead by then, so the retry
       * gets a fresh one; the session, MCP dispatcher and provider sockets are
       * all still live because only the turn was aborted.
       */
      const runTurn = async (text: string): Promise<AgentResult> => {
        const attempt = (prompt: string) => {
          watchdog.armForTurn();
          return runTurnGuarded(runnerCtx, () =>
            runPromptTurn(runnerCtx, {
              text: prompt,
              model: sdkModel,
              signal: nextTurnSignal(),
            }),
          );
        };
        /**
         * Stand the safety net down iff this turn both TRIPPED the watchdog and
         * came back with work the run will act on. Applied to every turn, the
         * salvage included: a second fire arms a fresh net, and leaving that one
         * up would force-exit a run that has just recovered.
         *
         * A failure is left alone rather than actively re-armed — on the give-up
         * returns the net stays up, which is intended: it is the only tight
         * bound left on the shutdown path.
         */
        const standDownIfRecovered = (turn: AgentResult): AgentResult => {
          if (!watchdog.firedThisTurn() || !turn.success) return turn;
          // this fire ended nothing, and no later turn need follow to clear it —
          // the outer process-output timer can still terminalize the run, and
          // would otherwise report this span instead of its own.
          runnerCtx.diagnostic.idleSec = undefined;
          ctx.onTurnRecovered?.();
          return turn;
        };

        const result = await attempt(text);
        if (!watchdog.firedThisTurn()) return result;
        // the watchdog fired but the turn landed anyway — it can beat the abort
        // through the post-turn usage round trip.
        if (result.success) return standDownIfRecovered(result);
        if (salvagesLeft <= 0) return result;
        salvagesLeft--;
        // about to run another turn, so this net has done its job.
        ctx.onTurnRecovered?.();
        log.info("» activity watchdog cut the turn off — re-prompting once on the same session");
        const mcpCallsBefore = runnerCtx.mcpToolCalls;
        // the watchdog aborted the client's request, not the server's turn.
        await abortServerTurn(runnerCtx);
        const salvaged = await attempt(WATCHDOG_SALVAGE_PROMPT);
        // the aborted turn's tokens were really spent — returning only the
        // salvage's usage would bill for less than the run cost and under-report
        // the workflow-run totals. the post-run loop merges across its own
        // resumes but sits above this, so the pair is merged here.
        const usage = mergeAgentUsage(result.usage, salvaged.usage);
        // a salvage that reached no ArkWarden tool left nothing behind. Review
        // gates itself on `create_pull_request_review`, but Remediate/Build/Plan
        // have no terminal gate — so letting prose alone stand as success would
        // post "sorry, I was cut off" as the run's answer and report green where
        // the pre-salvage code reported the timeout. counting ANY tool is too
        // weak: `read`/`grep` are orchestrator calls too, so a salvage that
        // re-read one file and then apologised would have passed.
        if (runnerCtx.mcpToolCalls === mcpCallsBefore) {
          log.info(
            `» salvage turn reached no ${PRODUCT_NAME} tool — keeping the activity-timeout failure`,
          );
          return { ...result, usage };
        }
        return standDownIfRecovered({ ...salvaged, usage });
      };

      try {
        // initial run
        const initial = await runTurn(ctx.instructions.full);

        // post-run gate retry loop — every resume is another session.prompt()
        // against the same sessionID, so MCP, plugins, provider sockets stay
        // warm and the session's prompt cache survives.
        const result = await runPostRunRetryLoop({
          ctx,
          initialResult: initial,
          initialUsage: initial.usage,
          resume: async (c) => runTurn(c.prompt),
        });

        // gate the todo-tracker flush on the post-run loop's final verdict
        // (`result.success`), not the initial turn — otherwise a Review that
        // exhausts the `unsubmittedReview` retry budget flips success to
        // false but the tracker still flushes "completed" tasks to GitHub.
        // mirrors the old `if (result.exitCode === 0)` discriminant.
        await settleTodoTracker(ctx.todoTracker, result.success);

        return result;
      } finally {
        watchdog.stop();
        runController.abort();
        await eventLoopPromise.catch(() => {});
      }
    } finally {
      await server.close().catch((err) => {
        log.debug(`opencode server close failed: ${errorMessage(err)}`);
      });
      await dispatcher.close().catch(() => {});
    }
  },
});

/**
 * Safety net around a single turn: convert any unexpected throw that escapes
 * `runPromptTurn` into a `success: false` result so the post-run gate loop
 * (which expects a result, not a rejection) can surface it through the generic
 * renderer.
 *
 * Watchdog-fired aborts do NOT reach here — `runPromptTurn` owns the abort
 * signal, catches the aborted `session.prompt` rejection internally, and
 * classifies it as an `activity timeout` error itself. This wrapper must not
 * re-classify, since a stray post-prompt throw is not a hang.
 */
export async function runTurnGuarded(
  ctx: RunnerContext,
  fn: () => Promise<AgentResult>,
): Promise<AgentResult> {
  try {
    return await fn();
  } catch (err) {
    const message = errorMessage(err);
    log.info(`» ${ctx.label} turn failed: ${message}`);
    return {
      success: false,
      output: ctx.currentTurn?.finalText ?? "",
      error: message,
    };
  }
}
