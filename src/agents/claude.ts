/**
 * Claude Code agent — secure harness around the `claude` CLI.
 *
 * mirrors the opencode harness's security model:
 * - native exec tools (Bash, Monitor, REPL, Workflow) blocked via BOTH
 *   --disallowedTools AND managed-settings.json `permissions.deny` (the agent
 *   cannot shell out / run code outside the MCP shell). the managed-settings
 *   deny is the authoritative, bypass-immune layer: `--disallowedTools` alone
 *   (a `cliArg`-source deny) was observed to leak under
 *   `--dangerously-skip-permissions`, surfacing a secret env marker via the
 *   native Bash tool. managed-settings denies are `policySettings`-source,
 *   highest precedence, and survive bypassPermissions mode.
 * - managed-settings.json: filesystem sandbox — deny /proc, /sys reads
 * - MCP ShellTool provides restricted shell (filtered env, no secrets)
 * - MCP server injected via --mcp-config (not replacing project config)
 * - ASKPASS handles git auth separately (token never in subprocess env)
 *
 * the agent process itself gets full env (needs LLM API keys, PATH, etc.).
 * security is enforced at the tool layer, not the process layer.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { errorMessage } from "@arkwarden/core/errors";
import { ThinkingTimer } from "@arkwarden/core/timer";
import {
  BEDROCK_MODEL_ID_ENV,
  isBedrockAnthropicId,
  isVertexAnthropicId,
  modelAliases,
  VERTEX_MODEL_ID_ENV,
} from "@arkwarden/models/catalog";
import { CostQuotaExceededError, type RunCostQuota } from "@arkwarden/models/costQuota";
import { type RunTokenQuota, TokenQuotaExceededError } from "@arkwarden/models/tokenQuota";
import {
  GIT_NATIVE_READ_DENY_CLAUDE,
  GIT_NATIVE_WRITE_DENY_CLAUDE,
  harnessPrivateDirDenyClaude,
  runnerHomeReadDenyClaude,
  runnerHomeWriteDenyClaude,
  runnerWorkDirWriteDenyClaude,
} from "@arkwarden/sandbox/nativeFsDenies";
import { shSingleQuote, writeHarnessFile } from "@arkwarden/sandbox/seal";
import {
  DEFAULT_MAX_RETAINED_BYTES,
  SPAWN_ACTIVITY_TIMEOUT_CODE,
  SpawnTimeoutError,
  spawn,
  TailBuffer,
} from "@arkwarden/sandbox/subprocess";
import { CallCapExceededError, type RunCallCap } from "#app/agents/callCap";
import {
  buildClaudePretoolGateSettings,
  buildClaudePretoolGateSource,
  CLAUDE_FLAG_SETTINGS_FILENAME,
  CLAUDE_HARNESS_ROOT_FILES,
  CLAUDE_PRETOOL_GATE_FILENAME,
  CLAUDE_STOP_HOOK_FILENAME,
  CLAUDE_WRITE_TOOL_NAMES,
} from "#app/agents/claudePretoolGate";
import type { DispatchRecorder } from "#app/agents/dispatchMetrics";
import { engineOwnedPaths, engineOwnedWriteDenyClaude } from "#app/agents/engineOwnedPaths";
import { startGateServer } from "#app/agents/gateServer";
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
import { nativeReadDenyClaude } from "#app/agents/nativeReadDenies";
import {
  buildUnsubmittedReviewPrompt,
  finalizeAgentResult,
  getUnsubmittedReview,
} from "#app/agents/postRun";
import { buildGracePrompt, buildGraceQuotas, shouldRunGraceTurn } from "#app/agents/quotaReserve";
import {
  REVIEWER_AGENT_DESCRIPTION,
  REVIEWER_AGENT_NAME,
  REVIEWER_SYSTEM_PROMPT,
} from "#app/agents/reviewer";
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
import {
  createToolPlaneWatch,
  ToolPlaneLostError,
  type ToolPlaneWatch,
} from "#app/agents/toolPlaneWatch";
import { writePolicyPath } from "#app/agents/writePolicy";
import { PRODUCT_NAME } from "#app/brand";
import { arkwardenMcpName } from "#app/external";
import { ASKPASS_DIR_PREFIX } from "#app/mcp/harnessSeal";
import {
  hasAnthropicFederationSession,
  refreshAnthropicFederationToken,
} from "#app/utils/agent/anthropicFederation";
import { preflightClaudeSubscription } from "#app/utils/agent/claudeSubscription";
import { rateLimitResetMs, withRateLimitReset } from "#app/utils/agent/providerErrors";
import {
  hasManagedProxySession,
  managedGatewayClaudeEnv,
  managedGatewayModel,
  managedOneModelEnv,
  refreshManagedProxyToken,
  usageCostScale,
} from "#app/utils/agent/proxyModel";
import { matchesRouteSentinel } from "#app/utils/agent/routeSentinel";
import { applyClaudeVertexEnv } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";
import { AGENT_ACTIVITY_TIMEOUT_MS, getIdleMs, markActivity } from "#app/utils/cloud/activity";
import { saveState } from "#app/utils/github/ghaCore";
import { cloudEnv, isCiRun, liveEnv, runnerEnv } from "#app/utils/processEnv";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";
import { installFromNpmTarball } from "#app/utils/setup/install";
import {
  MANAGED_SETTINGS_DIR,
  MANAGED_SETTINGS_PATH,
  MANAGED_SETTINGS_STATE_KEY,
  managedSettingsDigest,
  removeManagedSettingsFile,
} from "#app/utils/setup/managedSettingsCleanup";
import { OPENTOFU_MCP_SERVER_NAME } from "#app/utils/setup/opentofuMcp";
import { TERRAFORM_MCP_SERVER_NAME } from "#app/utils/setup/terraformMcp";
import { getDevDependencyVersion } from "#app/utils/setup/version";
import { requireTrustedBinary, trustedBinary } from "#app/utils/trustedBinary";

async function installClaudeCli(): Promise<string> {
  return await installFromNpmTarball({
    packageName: "@anthropic-ai/claude-code",
    version: getDevDependencyVersion("@anthropic-ai/claude-code"),
    // 2.1.113+ ships a native binary (bin/claude.exe) instead of cli.js; the
    // package postinstall copies it from the platform optionalDependency, so we
    // need installDependencies to run that postinstall.
    executablePath: "bin/claude.exe",
    installDependencies: true,
  });
}

/**
 * Native claude-code tools that execute arbitrary shell/code and therefore
 * bypass ArkWarden's security boundary (the restricted MCP `shell` tool with a
 * filtered, secret-free env). These run inside the agent process with full env,
 * so leaving any of them enabled defeats both `shell: "disabled"` AND the
 * env-filtering that the MCP shell relies on even when shell is enabled.
 *
 * As of claude-code 2.1.150 the exec surface is no longer just `Bash`:
 *   - `Monitor` runs a shell command/script (the `command` field)
 *   - `REPL` runs arbitrary JavaScript (can `require("node:child_process")`)
 *   - `Workflow` orchestrates subagents/pipelines that can reach the above
 * Each is denied at top level and inside `Agent(...)` (Task subagents), mirroring
 * the existing `Bash` / `Agent(Bash)` pair. Denying a tool that isn't registered
 * in a given run is a harmless no-op, so this list is also forward-safe.
 *
 * `CLAUDE_EXEC_TOOL_DENY_RULES` is wired into TWO surfaces: `--disallowedTools`
 * (removes the tools from the advertised list) and managed-settings.json
 * `permissions.deny` (the authoritative, bypass-immune deny — see
 * buildManagedSettings). The flag alone proved insufficient: under
 * `--dangerously-skip-permissions` the native Bash tool ran despite
 * `--disallowedTools Bash`, leaking a per-run secret marker.
 */
const CLAUDE_EXEC_TOOLS = ["Bash", "Monitor", "REPL", "Workflow"] as const;
export const CLAUDE_EXEC_TOOL_DENY_RULES = [
  ...CLAUDE_EXEC_TOOLS,
  ...CLAUDE_EXEC_TOOLS.map((t) => `Agent(${t})`),
];
const CLAUDE_DISALLOWED_TOOLS = CLAUDE_EXEC_TOOL_DENY_RULES.join(",");

// ── config ─────────────────────────────────────────────────────────────────────

// Claude Code expands `${VAR}` in .mcp.json values, including HTTP-server
// `headers` (code.claude.com/docs/en/mcp-configuration "Environment variable
// expansion"), so the on-disk mcp.json carries only this placeholder — never the
// raw token, which travels via MCP_SERVER_TOKEN_ENV on the agent's spawn env.
const ARKWARDEN_MCP_AUTH_HEADER = `Bearer \${${MCP_SERVER_TOKEN_ENV}}`;

/**
 * Default subagent concurrency set on the claude-code process unless the
 * operator has set a valid value already. Exported so the test and the docs
 * quote one source. 4 keeps a burst of parallel delegations from racing the
 * spend cap. There is no per-session total: claude-code 2.1.266 lists
 * `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION` but never reads it. There is no
 * default for spawn depth either: its zero point is not documented, and a wrong
 * value would silently disable the reviewer subagent the product depends on.
 */
export const CLAUDE_MAX_CONCURRENT_SUBAGENTS_DEFAULT = "4" as const;

/**
 * How long (ms) claude-code in print mode waits for background work, such as a
 * subagent the model chose to run in the background, once the main turn wants
 * to stop. Without a ceiling the run can end with that subagent abandoned
 * half-way and its findings lost. 5 minutes lets a lens finish without letting
 * a stuck one hold the run open. An operator value wins. Exported so the test
 * quotes one source.
 */
export const CLAUDE_BG_WAIT_CEILING_MS_DEFAULT = "300000" as const;

/**
 * How long Claude Code waits for one call to the engine's MCP server. `checkout_pr`
 * and the scanners legitimately run for minutes (the server caps a call at 600s), and
 * an HTTP server that sends no progress notifications is otherwise cut off at 300s.
 */
const ARKWARDEN_MCP_TOOL_TIMEOUT_MS = 660_000;

export function writeMcpConfig(ctx: AgentRunContext): string {
  const configDir = join(ctx.tmpdir, ".claude");
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, "mcp.json");
  const { terraformMcp, opentofuMcp } = resolveOptionalMcpServers(ctx.payload);
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        [arkwardenMcpName]: {
          type: "http",
          url: ctx.mcpServerUrl,
          headers: { Authorization: ARKWARDEN_MCP_AUTH_HEADER },
          timeout: ARKWARDEN_MCP_TOOL_TIMEOUT_MS,
          // Claude Code defers MCP tools behind tool search once their definitions are
          // large. A deferred tool the model calls before searching for it has no schema
          // in context, so the call fails or guesses its arguments. The engine's tools
          // are the run's whole surface: load them up front. `alwaysLoad` is read per
          // server by the pinned claude-code (2.1.334, `http` entries included).
          alwaysLoad: true,
        },
        ...(terraformMcp.kind === "available"
          ? {
              [TERRAFORM_MCP_SERVER_NAME]: {
                type: "stdio",
                command: terraformMcp.command,
                args: terraformMcp.args,
              },
            }
          : {}),
        ...(opentofuMcp.kind === "available"
          ? {
              [OPENTOFU_MCP_SERVER_NAME]: {
                type: "http",
                url: opentofuMcp.url,
              },
            }
          : {}),
      },
    }),
  );
  return configPath;
}

/**
 * Drop the PreToolUse gate script + its `--settings` JSON into the per-run
 * tmpdir and return the absolute path to the settings file. The script
 * blocks state-mutating MCP tool calls when `agent_id` is non-empty (i.e.,
 * the call originates inside a Task/Agent subagent dispatch). See
 * src/agents/claudePretoolGate.ts for the contract.
 *
 * Two paths register the gate:
 *   1. flag settings (`--settings <path>`) — covers non-CI runs (`pnpm dev:run`,
 *      local dev) where `installManagedSettings` is a no-op.
 *   2. managed settings (/etc/claude-code/managed-settings.json) — covers CI,
 *      where `allowManagedHooksOnly: true` filters flag-settings hooks. The
 *      same hook entry is embedded in `buildManagedSettings` below.
 *
 * The flag settings also carry the native exec-tool `permissions.deny`
 * (via `buildClaudePretoolGateSettings`) so non-CI runs (where managed
 * settings are absent) still block native Bash et al. at a settings-source
 * deny, not just the `--disallowedTools` cliArg deny that proved leaky under
 * `--dangerously-skip-permissions`.
 */
/** where the PreToolUse hook records the hosts a web fetch was refused for. */
function webFetchRefusalLogPath(tmpdir: string): string {
  return join(tmpdir, "arkwarden-webfetch-refusals.log");
}

/**
 * Report, once the run is over, which hosts the agent tried to fetch and was
 * refused. The hook runs in its own process, so its refusals reach the job log
 * only through the file it appends to.
 */
function logWebFetchRefusals(logPath: string): void {
  try {
    if (!existsSync(logPath)) return;
    const counts = new Map<string, number>();
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      if (line) counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    for (const [host, count] of counts) {
      log.info(
        `» refused web fetch to ${host} (${count}×): not on the allow-list — add it with the web_fetch_allow input if it should be reachable`,
      );
    }
  } catch (err) {
    log.debug(`» could not read the web fetch refusal log: ${errorMessage(err)}`);
  }
}

/**
 * Everything the native write tools must never reach in a Claude run, in every mode: the
 * harness's own files in the run's temp dir, the agent CLI's config trees there, and the
 * action's own code (see engineOwnedPaths.ts). The gate script refuses them and the managed
 * settings deny them, from this one list.
 */
function claudeEngineOwnedPaths(ctx: AgentRunContext): string[] {
  const { tmpdir } = ctx;
  if (!tmpdir) return [];
  return engineOwnedPaths({
    tmpdir,
    files: [
      ...CLAUDE_HARNESS_ROOT_FILES.map((name) => join(tmpdir, name)),
      writePolicyPath(tmpdir),
      webFetchRefusalLogPath(tmpdir),
    ],
  });
}

function writePretoolGateAssets(
  ctx: AgentRunContext,
  stopHookPath?: string,
): {
  scriptPath: string;
  settingsPath: string;
} {
  const scriptPath = join(ctx.tmpdir, CLAUDE_PRETOOL_GATE_FILENAME);
  writeHarnessFile(
    scriptPath,
    buildClaudePretoolGateSource(
      ctx.subagentDeniedTools,
      writePolicyPath(ctx.tmpdir),
      {
        hosts: webFetchHostsOf(ctx),
        refusalLogPath: webFetchRefusalLogPath(ctx.tmpdir),
      },
      claudeEngineOwnedPaths(ctx),
    ),
    0o755,
  );
  const settingsPath = join(ctx.tmpdir, CLAUDE_FLAG_SETTINGS_FILENAME);
  const settings = buildClaudePretoolGateSettings(scriptPath, CLAUDE_EXEC_TOOL_DENY_RULES);
  // the harness-owned files (this gate script, the Stop hook, the write-policy JSON, the
  // agent's config trees, the action's code) are executed or re-read during the run, so a
  // native write to any of them is command execution. Denied here for non-CI runs (no managed
  // settings); in CI `allowManagedPermissionRulesOnly` makes the CLI ignore these flag rules,
  // so the same list is in buildManagedSettings and in the gate script above. Exact names, not
  // an `arkwarden-*` prefix: the agent's own summary file carries that prefix.
  settings.permissions.deny.push(
    ...engineOwnedWriteDenyClaude(claudeEngineOwnedPaths(ctx), CLAUDE_WRITE_TOOL_NAMES),
    ...harnessPrivateDirDenyClaude(ctx.tmpdir, ASKPASS_DIR_PREFIX),
  );
  if (stopHookPath) {
    // register the Stop hook here as well as in managed settings: in CI
    // `allowManagedHooksOnly` filters this flag-settings copy (no double
    // fire), while non-CI runs — where managed settings are never installed —
    // otherwise have no Stop hook at all, making gate retries and reflection
    // dead locally while finalizeAgentResult still hard-fails on their
    // absence.
    (settings.hooks as Record<string, unknown>).Stop = [
      { hooks: [{ type: "command", command: stopHookPath }] },
    ];
  }
  writeHarnessFile(settingsPath, JSON.stringify(settings), 0o644);
  return { scriptPath, settingsPath };
}

/**
 * Build the `--agents` JSON definition for the `loupe` subagent.
 *
 * The Claude Code path always runs against an Anthropic model (see
 * resolveAgent), so we hardcode the cheaper-sibling downshift: lenses run
 * on Sonnet, the orchestrator stays on whatever model `--model` was passed.
 *
 * Per-call model override is also possible (Task tool's `model` arg accepts
 * 'sonnet' | 'opus' | 'haiku') and takes precedence over what's set here —
 * we don't pass it; the per-subagent `model` field is the right default.
 *
 * The `model` is route-aware: the bare Anthropic-API id `claude-sonnet-5-5`
 * is only valid on the direct API. On Bedrock (`eu.anthropic.…`) and Vertex
 * (`@`-versioned) routes that id is rejected, and claude-code does not
 * translate per-agent model names — so on those routes we omit `model`
 * entirely and the lens inherits the orchestrator's (already valid) model.
 *
 * On the managed route (Claude models included) a token names ONE model, so a lens on another
 * would be refused: it inherits the orchestrator's model there too.
 *
 * Kept in lockstep with the `claude-sonnet` alias in models.ts (the opencode
 * path derives the same target via deriveSubagentModels); bump both together.
 *
 * The non-mutative + non-recursive contract is enforced by the prose system
 * prompt baked into the agent — see src/agents/reviewer.ts for why we
 * no longer wire per-agent `disallowedTools` here.
 */
export function buildAgentsJson(routeAware?: {
  isBedrock: boolean;
  isVertex: boolean;
  /** managed route: the proxy token is minted for the orchestrator's model only */
  isManaged?: boolean;
}): string {
  const inheritOrchestratorModel =
    routeAware?.isBedrock || routeAware?.isVertex || routeAware?.isManaged;
  const agents = {
    [REVIEWER_AGENT_NAME]: {
      description: REVIEWER_AGENT_DESCRIPTION,
      prompt: REVIEWER_SYSTEM_PROMPT,
      // omit on non-direct-API routes so the id can't be rejected by the provider.
      ...(inheritOrchestratorModel ? {} : { model: "claude-sonnet-5-5" }),
    },
  };
  return JSON.stringify(agents);
}

// ── model helpers ─────────────────────────────────────────────────────────────

// claude CLI expects bare model names (e.g. "claude-sonnet-5-5"), not provider-prefixed specifiers
export function stripProviderPrefix(specifier: string): string {
  const slashIndex = specifier.indexOf("/");
  return slashIndex > 0 ? specifier.slice(slashIndex + 1) : specifier;
}

// `high` is the model's tuned default ("equivalent to not setting the parameter"
// per Anthropic docs). `max` is "absolute maximum capability with no constraints
// on token spending" — meaningfully slower and burns more thinking budget per
// turn. We default everyone to `high`; PRs that genuinely need full-send can
// opt in via a future per-run override rather than paying the wall-time cost on
// every Opus run.
function resolveEffort(_model: string | undefined): "high" {
  return "high";
}

// ── NDJSON event types ─────────────────────────────────────────────────────────

interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string | unknown;
  is_error?: boolean;
  [key: string]: unknown;
}

// SDK schema (per claude-agent-sdk docs) puts `session_id` and
// `parent_tool_use_id` at the top level of every Assistant/User/System/Result
// message, not inside `message`. Subagent events carry a non-null
// `parent_tool_use_id` pointing at the orchestrator's Task/Agent tool_use id.
interface ClaudeSystemEvent {
  type: "system";
  session_id?: string;
  parent_tool_use_id?: string | null;
  [key: string]: unknown;
}

interface ClaudeAssistantEvent {
  type: "assistant";
  session_id?: string;
  parent_tool_use_id?: string | null;
  message?: {
    role?: string;
    content?: ContentBlock[];
    model?: string;
    /** the API message id; the call cap counts a message once however often it is reported. */
    id?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ClaudeUserEvent {
  type: "user";
  session_id?: string;
  parent_tool_use_id?: string | null;
  message?: {
    role?: string;
    content?: ContentBlock[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ClaudeResultEvent {
  type: "result";
  subtype?: string;
  // claude CLI sets `is_error: true` (alongside `subtype: "success"`) when
  // an upstream provider fails mid-stream. `api_error_status` carries the
  // provider HTTP status (e.g. 401 for invalid API key). per the official
  // SDK types, `api_error_status` is `number | null`, and the `error_*`
  // subtypes carry their actionable payload in `errors: string[]` instead
  // of `result`.
  is_error?: boolean;
  api_error_status?: number | null;
  errors?: string[];
  result?: string;
  session_id?: string;
  num_turns?: number;
  total_cost_usd?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  [key: string]: unknown;
}

// additional event types emitted by Claude CLI (handled as no-ops / debug)
interface ClaudeStreamEvent {
  type: "stream_event";
  [key: string]: unknown;
}
interface ClaudeToolProgressEvent {
  type: "tool_progress";
  [key: string]: unknown;
}
interface ClaudeToolUseSummaryEvent {
  type: "tool_use_summary";
  [key: string]: unknown;
}
interface ClaudeAuthStatusEvent {
  type: "auth_status";
  [key: string]: unknown;
}

// the CLI's own report of a usage window: `rate_limit_info.resetsAt` is the instant it reopens
// (epoch seconds), which beats any "resets in …" worked out from error prose.
interface ClaudeRateLimitEvent {
  type: "rate_limit_event";
  rate_limit_info?: { status?: string; resetsAt?: number; [key: string]: unknown };
  [key: string]: unknown;
}

type ClaudeEvent =
  | ClaudeSystemEvent
  | ClaudeAssistantEvent
  | ClaudeUserEvent
  | ClaudeResultEvent
  | ClaudeStreamEvent
  | ClaudeToolProgressEvent
  | ClaudeToolUseSummaryEvent
  | ClaudeAuthStatusEvent
  | ClaudeRateLimitEvent;

// ── runner ──────────────────────────────────────────────────────────────────────

type RunParams = {
  label: string;
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  todoTracker?: TodoTracker | undefined;
  onActivityTimeout?: (() => void) | undefined;
  onToolUse?: ((event: { toolName: string; input: unknown }) => void) | undefined;
  onToolResult?:
    | ((event: { toolName: string; input: unknown; output: string }) => void)
    | undefined;
  /** per-run token ceiling (LLM10). `label` is the accumulator's source key, so
   *  a `--resume` retry is charged on top of the attempt it resumes rather than
   *  replacing it. Absent → nothing to enforce. */
  tokenQuota?: RunTokenQuota | undefined;
  /** per-run cost ceiling in USD (LLM10, the money half). Same source-key
   *  contract as `tokenQuota`. Absent → nothing to enforce. */
  costQuota?: RunCostQuota | undefined;
  /** per-run cap on model calls (`max_llm_calls`). Run-scoped like the quotas, so a
   *  `--resume` retry continues the count. Absent → no cap. */
  callCap?: RunCallCap | undefined;
  /** specialist-routing watch (agents/dispatchMetrics.ts). Passed as the bare
   *  recorder rather than the whole `toolState` — this runner drives a
   *  subprocess and has no business reading run state it cannot act on.
   *  Optional for the same reason `tokenQuota` is: subagent and test call sites
   *  have nothing to record. */
  dispatchMetrics?: DispatchRecorder | undefined;
};

type ClaudeRunResult = AgentResult & {
  sessionId?: string | undefined;
  /** set when the failure was a synthetic-stop with a retryable provider
   * status — the session is intact and worth a `--resume` retry. */
  retryableTransient?: boolean | undefined;
  /**
   * how long the CLI said a rate limit would last, from its last `rate_limit_event` that was
   * not for an open window (ms from the end of the run); `undefined` when it said nothing.
   */
  retryAfterMs?: number | undefined;
  /** set when the managed proxy refused the run's token (401): it has lapsed, and one
   * `--resume` on a freshly minted token is worth a try. */
  authFailure?: boolean | undefined;
};

/**
 * Provider statuses worth a resume-retry: rate limit (429) and upstream 5xx
 * (500–599, which includes Anthropic's 529 "overloaded"). Deterministic
 * failures (401 auth, 400 validation) are excluded — resuming would just
 * replay the same error at full cost.
 */
export function isRetryableApiStatus(status: number | null | undefined): boolean {
  if (typeof status !== "number") return false;
  return status === 429 || (status >= 500 && status < 600);
}

/**
 * Backoff schedule for transient-failure resume retries (one entry per
 * retry). Bounded at two: a blip clears within seconds; anything that
 * survives ~20s of backoff is an outage the run cannot wait out.
 */
const TRANSIENT_RESUME_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000];

/**
 * The longest a resume waits for a rate limit the CLI said would lift: past this the limit
 * is a quota window, not a blip, and a resume would replay the session into the same
 * refusal. The fixed delays above are the floor; a reset beyond the run's own end is no
 * wait at all, since nothing can run after it.
 */
const RESUME_RETRY_AFTER_MAX_MS = 10 * 60_000;

/**
 * Continue prompt for a `--resume` retry after a transient provider failure.
 * The interrupted turn's tail may or may not have been applied server-side,
 * so the prompt asks the model to re-check before repeating its last action.
 */
export const TRANSIENT_RESUME_PROMPT =
  "SESSION INTERRUPTED — the previous turn was cut short by a transient provider error (rate limit or upstream outage), not by anything you did. " +
  "Continue the task from where you left off. Re-check the result of your last action before repeating it — it may or may not have completed.";

/**
 * Return the tail of `text` capped at `maxCodeUnits` UTF-16 code units,
 * dropping any partial first line. used in the exit-non-zero stdout fallback
 * so we never surface a truncated NDJSON event to operators —
 * `result.stdout.slice(-2048)` would otherwise cut mid-line and produce a
 * syntactically broken JSON fragment. code units rather than bytes because
 * `String.prototype.slice` operates on UTF-16 units; for multi-byte UTF-8
 * content the effective byte budget can be up to 4× the nominal limit.
 */
export function tailLines(text: string, maxCodeUnits: number): string {
  if (text.length <= maxCodeUnits) return text;
  const tail = text.slice(-maxCodeUnits);
  const firstNewline = tail.indexOf("\n");
  // if no newline in window or it's at the very start, return as-is;
  // otherwise drop the partial first line.
  return firstNewline > 0 && firstNewline < tail.length - 1 ? tail.slice(firstNewline + 1) : tail;
}

/** Monotonic id so each `runClaude` invocation charges the quota under its own
 *  source key. Process-local and never persisted — see `quotaSource` below. */
let quotaSourceCounter = 0;
function nextQuotaSourceId(): number {
  quotaSourceCounter += 1;
  return quotaSourceCounter;
}

/**
 * Everything one `runClaude` invocation accumulates while the CLI's NDJSON
 * stream is consumed. Threaded explicitly through the handlers below rather
 * than captured by closures so each handler is a plain function over a typed
 * state — the same shape as `opencode.ts`'s `RunnerContext`, so the two
 * adapters converge rather than diverge.
 */
interface ClaudeRunState {
  params: RunParams;
  startTime: number;
  eventCount: number;
  // per-session labeler so parallel subagent log lines can be differentiated.
  // claude-agent-sdk runs subagents inside the orchestrator's session — they
  // share `session_id` — and stamps every subagent message with a non-null
  // `parent_tool_use_id` pointing at the Agent tool_use that spawned them.
  // we bind each Agent tool_use id to its dispatched label up front, then
  // labelFor short-circuits to the direct mapping when parent_tool_use_id is
  // set. orchestrator events (parent_tool_use_id === null) flow through the
  // sessionID path and bind to ORCHESTRATOR_LABEL on first sighting.
  labeler: SessionLabeler;
  // one ThinkingTimer per session — sharing a single timer across sessions
  // conflated cross-session interleaving as parent thinking time. each timer
  // formats its log lines through the session label so attribution is visible.
  thinkingTimers: Map<string, ThinkingTimer>;
  finalOutput: string;
  sessionId: string | undefined;
  resultErrorSubtype: string | null;
  /** a `result` event arrived: the CLI's own terminal verdict. Exit 0 without one proves nothing. */
  sawResult: boolean;
  // captures the structured error string from a result event with
  // `is_error: true` (e.g. mid-stream provider auth failures the CLI
  // surfaces as `subtype: "success"` synthetic-stop events, or the
  // `errors[]` array from `error_*` subtypes). preferred over raw
  // stdout/stderr in the exit-non-zero path so the GitHub Actions
  // `##[error]` line shows the actionable message instead of an 8KB+
  // NDJSON dump.
  lastResultError: string | null;
  // set only for synthetic-stop `subtype: "success"` + `is_error: true`
  // events, where `accumulatedTokens` from prior `assistant` events is
  // stale and logging it would mislead operators into thinking billable
  // tokens were spent on a successful turn. deliberately NOT set for
  // `error_max_turns` / `error_during_execution` / `error_*` subtypes
  // because those runs genuinely consumed tokens and operators need
  // billing visibility for them.
  syntheticStopFailure: boolean;
  // provider HTTP status from the synthetic-stop result event, used to decide
  // whether the failure is worth a `--resume` retry (see isRetryableApiStatus).
  lastApiErrorStatus: number | null;
  accumulatedTokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  // Claude CLI reports a single end-of-run `total_cost_usd` on the result
  // event. per-message events don't carry cost, so there's nothing to sum —
  // we just capture the final value when it arrives.
  accumulatedCostUsd: number;
  tokensLogged: boolean;
  // LLM10. The activity watchdog bounds silence; a remediation loop that keeps
  // emitting tokens is never silent, so it needs its own bound. Aborting the
  // spawn is what actually stops consumption — returning a flag would let the
  // CLI keep burning tokens until it happened to finish. Aborted with the
  // reason: a quota error, or the tool server being lost (see toolPlane).
  stopRun: AbortController;
  // tool_use id → tool name, so a tool result can be told apart by the tool
  // that produced it.
  toolNames: Map<string, string>;
  // orchestrator tool_use id → input, held until its result arrives so
  // `onToolResult` can pair the output with the call that produced it.
  orchestratorToolInputs: Map<string, unknown>;
  toolPlane: ToolPlaneWatch;
  // The source key must be unique PER INVOCATION, not per label: a `--resume`
  // retry reuses the label but starts a fresh accumulator from zero, and the
  // quota charges only increases — so a shared key would make every retry's
  // tokens free until it happened to exceed the previous attempt's total.
  quotaSource: string;
  recentStderr: string[];
  // ring buffer of recent non-JSON stdout lines. Claude CLI prints
  // human-readable TTY chrome (status bubbles, quota notices, etc.)
  // alongside the NDJSON event stream. when the CLI exits non-zero without
  // emitting a structured error event, these lines are the only actionable
  // signal — preferring them over the NDJSON tail keeps progress comments
  // readable. issue #643.
  recentNonJsonStdout: string[];
  lastProviderError: string | null;
  // reset instant (epoch seconds) from the last `rate_limit_event` that said the window was
  // not open, so a limit the run ends on reports the real time to wait.
  rateLimitResetsAt: number | undefined;
  // capped accumulator — see opencode.ts for rationale (issue #680).
  output: TailBuffer;
  stdoutBuffer: string;
}

function newClaudeRunState(params: RunParams): ClaudeRunState {
  return {
    params,
    startTime: performance.now(),
    eventCount: 0,
    labeler: new SessionLabeler(),
    thinkingTimers: new Map(),
    finalOutput: "",
    sessionId: undefined,
    resultErrorSubtype: null,
    sawResult: false,
    lastResultError: null,
    syntheticStopFailure: false,
    lastApiErrorStatus: null,
    accumulatedTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    accumulatedCostUsd: 0,
    tokensLogged: false,
    stopRun: new AbortController(),
    toolNames: new Map(),
    orchestratorToolInputs: new Map(),
    toolPlane: createToolPlaneWatch(),
    quotaSource: `${params.label}#${nextQuotaSourceId()}`,
    recentStderr: [],
    recentNonJsonStdout: [],
    lastProviderError: null,
    rateLimitResetsAt: undefined,
    output: new TailBuffer(DEFAULT_MAX_RETAINED_BYTES),
    stdoutBuffer: "",
  };
}

function eventLabel(
  state: ClaudeRunState,
  event: { session_id?: string; parent_tool_use_id?: string | null },
): string {
  return state.labeler.labelFor(event.session_id ?? null, event.parent_tool_use_id ?? null);
}

function timerFor(state: ClaudeRunState, label: string): ThinkingTimer {
  let t = state.thinkingTimers.get(label);
  if (!t) {
    const formatLine = (line: string) => withLabel(label, line);
    t = new ThinkingTimer(formatLine);
    state.thinkingTimers.set(label, t);
  }
  return t;
}

/**
 * Report the spawn's running totals to the run's `afterModel` hook, which charges
 * the token and cost quotas and counts the call against the call cap, aborting the
 * spawn when one is reached (see runHooks.ts).
 *
 * Claude Code reports cost only on the terminal `result` event, so within one
 * spawn the cost quota trips when that figure lands — but the quota is RUN-scoped,
 * so a spawn that starts after the run is over budget observes the accumulated
 * total on its first message and stops before spending anything. `settles` marks
 * that terminal report: it replaces the per-message accumulation and is not a call.
 */
function afterModel(state: ClaudeRunState, call: { callId?: string; settles?: boolean }): void {
  const { params } = state;
  createMeteringHooks({
    tokenQuota: params.tokenQuota,
    costQuota: params.costQuota,
    callCap: params.callCap,
    stop: (reason) => state.stopRun.abort(reason),
    isStopped: () => state.stopRun.signal.aborted,
  }).afterModel({
    label: params.label,
    source: state.quotaSource,
    callId: call.callId,
    usage: state.accumulatedTokens,
    // What the cap guards is what the run is billed, which on the managed route is not the figure
    // Claude Code reports: the Cloud returns the factor with the token, and the quota counts that.
    costUsd: state.accumulatedCostUsd * usageCostScale(),
    settles: call.settles,
  });
}

function buildUsage(state: ClaudeRunState): AgentUsage | undefined {
  return buildAgentUsage({
    agent: "claude",
    input: state.accumulatedTokens.input,
    output: state.accumulatedTokens.output,
    cacheRead: state.accumulatedTokens.cacheRead,
    cacheWrite: state.accumulatedTokens.cacheWrite,
    costUsd: state.accumulatedCostUsd,
  });
}

// ── NDJSON event handlers ───────────────────────────────────────────────────────

function onSystemEvent(state: ClaudeRunState, event: ClaudeSystemEvent): void {
  // claude-agent-sdk only emits system:init for the top-level query, so
  // this binds the orchestrator label and never appears in subagent flow.
  // we still route through eventLabel so a subagent system event (if the
  // SDK ever adds one) wouldn't go silently misattributed.
  const label = eventLabel(state, event);
  log.debug(withLabel(label, `» ${state.params.label} system event`));
  // The session id is known from init onward, not only from the terminal
  // `result` event. A token-quota abort lands mid-stream, before any result
  // event, and the grace turn cannot `--resume` a session it never learned.
  if (event.subtype === "init" && event.session_id && !event.parent_tool_use_id) {
    state.sessionId = event.session_id;
  }
}

function onAssistantToolUse(state: ClaudeRunState, label: string, block: ContentBlock): void {
  const { params } = state;
  const toolName = block.name || "unknown";
  if (block.id) state.toolNames.set(block.id, toolName);
  // only the orchestrator's tool calls feed the diff-coverage tracker —
  // a specialist subagent reading the diff cannot satisfy the primary
  // reviewer's coverage obligation. Matches the opencode path's
  // `isOrchestrator` gate on ctx.onToolUse.
  if (params.onToolUse && label === ORCHESTRATOR_LABEL) {
    params.onToolUse({
      toolName,
      input: block.input,
    });
  }
  if (params.onToolResult && block.id && label === ORCHESTRATOR_LABEL) {
    state.orchestratorToolInputs.set(block.id, block.input);
  }
  timerFor(state, label).markToolCall();
  logToolCall(label, toolName, block.input || {});

  // when the orchestrator dispatches a subagent, bind the Agent
  // tool_use id to the dispatched label so future events carrying
  // `parent_tool_use_id === block.id` resolve directly to the right
  // lens. v2.1.63+ renamed the tool to "Agent"; older versions
  // emitted "Task". match both for forward-compat.
  if (
    (toolName === "Task" || toolName === "Agent") &&
    block.input &&
    typeof block.input === "object"
  ) {
    const taskInput = block.input as {
      description?: string;
      subagent_type?: string;
      prompt?: string;
    };
    // counted for the specialist-routing watch (agents/dispatchMetrics.ts)
    announceSubagentDispatch({
      label,
      labeler: state.labeler,
      input: taskInput,
      toolUseId: block.id ?? null,
      dispatchMetrics: params.dispatchMetrics,
    });
  }

  cancelTodosOnProgressReport(params.todoTracker, toolName);

  // parse TodoWrite events for live progress tracking. only honor the
  // orchestrator's todos — subagents emit their own todo lists which
  // would otherwise clobber the visible progress comment.
  if (toolName === "TodoWrite" && params.todoTracker?.enabled && label === ORCHESTRATOR_LABEL) {
    params.todoTracker.update(block.input);
  }
}

function onAssistantEvent(state: ClaudeRunState, event: ClaudeAssistantEvent): void {
  const content = event.message?.content;
  if (!content) return;

  const { params } = state;
  const label = eventLabel(state, event);

  for (const block of content) {
    if (block.type === "text" && block.text?.trim()) {
      const message = block.text.trim();
      logAssistantText(params.label, label, message);
      // only the orchestrator's text becomes the run's "output" — subagent
      // report-back text would otherwise clobber the parent's final answer.
      if (label === ORCHESTRATOR_LABEL) {
        state.finalOutput = message;
      }
    } else if (block.type === "tool_use") {
      onAssistantToolUse(state, label, block);
    }
  }

  // accumulate per-message usage if available. capture cache fields too
  // so the fallback token table (used when no final `result` event fires)
  // still reports the full breakdown instead of silently dropping cache.
  const msgUsage = event.message?.usage;
  if (msgUsage) {
    state.accumulatedTokens.input += msgUsage.input_tokens || 0;
    state.accumulatedTokens.output += msgUsage.output_tokens || 0;
    state.accumulatedTokens.cacheRead += msgUsage.cache_read_input_tokens || 0;
    state.accumulatedTokens.cacheWrite += msgUsage.cache_creation_input_tokens || 0;
    // attribute the same message to orchestrator-vs-subagent. `label`
    // already resolved above from session_id / parent_tool_use_id, so this
    // costs one addition and no extra bookkeeping — and per-message is the
    // only granularity at which the two are separable at all (the terminal
    // `result` event reports one run-wide total).
    params.dispatchMetrics?.recordTokens(
      label,
      (msgUsage.input_tokens || 0) +
        (msgUsage.cache_read_input_tokens || 0) +
        (msgUsage.cache_creation_input_tokens || 0) +
        (msgUsage.output_tokens || 0),
    );
    // per-message is the only point at which a runaway is still cheap to
    // stop; the `result` event arrives after the tokens are already spent.
    // each assistant message that carries usage is one model call
    afterModel(state, event.message?.id ? { callId: event.message.id } : {});
  }
}

function onUserEvent(state: ClaudeRunState, event: ClaudeUserEvent): void {
  const content = event.message?.content;
  if (!content) return;

  const label = eventLabel(state, event);

  for (const block of content) {
    if (typeof block === "string") continue;
    if (block.type === "tool_result") {
      timerFor(state, label).markToolResult();

      const outputContent =
        typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? (block.content as unknown[])
                .map((entry: unknown) =>
                  typeof entry === "string"
                    ? entry
                    : typeof entry === "object" && entry !== null && "text" in entry
                      ? String((entry as { text: unknown }).text)
                      : JSON.stringify(entry),
                )
                .join("\n")
            : String(block.content);

      if (block.is_error) {
        logToolError(
          label,
          block.tool_use_id ? state.toolNames.get(block.tool_use_id) : undefined,
          outputContent,
        );
      } else {
        log.debug(withLabel(label, `» tool output: ${outputContent}`));
      }

      if (block.tool_use_id && state.orchestratorToolInputs.has(block.tool_use_id)) {
        const input = state.orchestratorToolInputs.get(block.tool_use_id);
        state.orchestratorToolInputs.delete(block.tool_use_id);
        const toolName = state.toolNames.get(block.tool_use_id);
        if (toolName && block.is_error !== true) {
          state.params.onToolResult?.({ toolName, input, output: outputContent });
        }
      }

      const lost = state.toolPlane.observe({
        toolName: block.tool_use_id ? state.toolNames.get(block.tool_use_id) : undefined,
        isError: block.is_error === true,
        text: outputContent,
      });
      if (lost && !state.stopRun.signal.aborted) {
        log.info(`» ${state.params.label}: ${lost.message}`);
        state.stopRun.abort(lost);
      }
    }
  }
}

function onResultEvent(state: ClaudeRunState, event: ClaudeResultEvent): void {
  const { params } = state;
  state.sawResult = true;
  if (event.session_id) state.sessionId = event.session_id;
  const subtype = event.subtype || "unknown";
  const numTurns = event.num_turns || 0;

  // claude CLI emits synthetic-stop result events with `subtype: "success"`
  // but `is_error: true` when an upstream provider fails mid-stream (e.g.
  // 401 from anthropic). short-circuit before the usage/token-table path
  // so we don't log a usage table for a failed attempt and so downstream
  // (`resultErrorSubtype` branch) surfaces the structured error. gated on
  // `subtype === "success"` because the `error_*` subtypes also set
  // `is_error: true` but carry their payload in `errors: string[]` and
  // are handled by the dedicated branches below.
  if (event.is_error === true && subtype === "success") {
    const apiStatus = event.api_error_status;
    state.lastResultError =
      event.result?.trim() ||
      `claude reported is_error=true with no result text (api_error_status=${apiStatus ?? "unknown"})`;
    state.resultErrorSubtype = subtype;
    state.syntheticStopFailure = true;
    state.lastApiErrorStatus = typeof apiStatus === "number" ? apiStatus : null;
    // the CLI reports some failures only here, never on stderr (an autocompact loop is one);
    // classify them so the failure comment names the cause
    const classified = detectProviderError(state.lastResultError);
    if (classified) noteProviderError(state, classified);
    log.info(
      `» ${params.label} result error: subtype=${subtype}, api_error_status=${apiStatus ?? "unknown"}, message=${state.lastResultError}`,
    );
    return;
  }

  if (subtype === "success") {
    // extract detailed usage from result event (most accurate source).
    // note: `input` here is non-cached input tokens only, matching the
    // semantics of OpenCode's step_finish.tokens.input — the logTokenTable
    // helper sums Input + Cache Read + Cache Write + Output into the Total
    // column so consumers get the real billable figure.
    const usage = event.usage;
    const inputTokens = usage?.input_tokens || 0;
    const cacheRead = usage?.cache_read_input_tokens || 0;
    const cacheWrite = usage?.cache_creation_input_tokens || 0;
    const outputTokens = usage?.output_tokens || 0;
    // guard against NaN/Infinity from malformed CLI output poisoning the total
    const costUsd =
      typeof event.total_cost_usd === "number" && Number.isFinite(event.total_cost_usd)
        ? event.total_cost_usd
        : 0;

    state.accumulatedTokens = {
      input: inputTokens,
      output: outputTokens,
      cacheRead,
      cacheWrite,
    };
    state.accumulatedCostUsd = costUsd;
    // the authoritative figure REPLACES the per-message accumulation above,
    // so the quota charges only the increase (see tokenQuota.ts). This turn
    // is already over — recording it keeps a multi-attempt run's total
    // honest, which is what bounds the NEXT attempt.
    afterModel(state, { settles: true });

    log.info(`» ${params.label} result: subtype=${subtype}, turns=${numTurns}`);

    if (!state.tokensLogged) {
      logTokenTable({
        input: inputTokens,
        cacheRead,
        cacheWrite,
        output: outputTokens,
        costUsd,
      });
      state.tokensLogged = true;
    }
  } else if (subtype === "error_max_turns") {
    state.resultErrorSubtype = subtype;
    state.lastResultError = event.errors?.join("\n").trim() || null;
    log.info(`» ${params.label} max turns reached: ${JSON.stringify(event)}`);
  } else if (subtype === "error_during_execution") {
    state.resultErrorSubtype = subtype;
    state.lastResultError = event.errors?.join("\n").trim() || null;
    log.info(`» ${params.label} execution error: ${JSON.stringify(event)}`);
  } else if (subtype.startsWith("error")) {
    state.resultErrorSubtype = subtype;
    state.lastResultError = event.errors?.join("\n").trim() || null;
    log.info(`» ${params.label} result: subtype=${subtype}, data=${JSON.stringify(event)}`);
  } else {
    log.info(`» ${params.label} result: subtype=${subtype}, data=${JSON.stringify(event)}`);
  }

  if (event.result?.trim()) {
    state.finalOutput = event.result.trim();
  }
}

const eventHandlers: {
  [K in ClaudeEvent["type"]]: (
    state: ClaudeRunState,
    event: Extract<ClaudeEvent, { type: K }>,
  ) => void;
} = {
  system: onSystemEvent,
  assistant: onAssistantEvent,
  user: onUserEvent,
  result: onResultEvent,
  // additional Claude CLI event types — debug-logged only
  stream_event: () => {},
  tool_progress: () => {},
  tool_use_summary: () => {},
  auth_status: () => {},
  rate_limit_event: onRateLimitEvent,
};

function onRateLimitEvent(state: ClaudeRunState, event: ClaudeRateLimitEvent): void {
  const info = event.rate_limit_info;
  // "allowed" and "allowed_warning" describe a window that is still open; its resetsAt is
  // when the window rolls over, not when a refused request would work again.
  if (!info || typeof info.resetsAt !== "number") return;
  if (info.status === "allowed" || info.status === "allowed_warning") return;
  state.rateLimitResetsAt = info.resetsAt;
  noteProviderError(state, state.lastProviderError);
}

function retryAfterMsOf(state: ClaudeRunState): number | undefined {
  if (state.rateLimitResetsAt === undefined || !Number.isFinite(state.rateLimitResetsAt)) {
    return undefined;
  }
  return Math.max(0, rateLimitResetMs(state.rateLimitResetsAt) - Date.now());
}

/** Record the run's provider-error label, with the CLI's real reset time on a limit. */
function noteProviderError(state: ClaudeRunState, label: string | null): void {
  state.lastProviderError = label
    ? withRateLimitReset(label, state.rateLimitResetsAt, Date.now())
    : null;
}

// ── stream consumption ──────────────────────────────────────────────────────────

// parse + dispatch a single already-trimmed NDJSON line. shared between the
// streaming chunk handler and the post-exit flush of the final unterminated
// line, so a `result` event on a stream that ends without a trailing newline
// is never dropped.
function dispatchLine(state: ClaudeRunState, trimmed: string): void {
  let event: ClaudeEvent;
  try {
    event = JSON.parse(trimmed) as ClaudeEvent;
  } catch {
    log.debug(`» non-JSON stdout line: ${trimmed.substring(0, 200)}`);
    pushRolling(state.recentNonJsonStdout, trimmed);
    return;
  }

  state.eventCount++;
  log.debug(() => JSON.stringify(event, null, 2));

  const handler = eventHandlers[event.type as keyof typeof eventHandlers];
  if (!handler) {
    log.debug(`» ${state.params.label} event (unhandled): type=${event.type}`);
    return;
  }
  try {
    (handler as (s: ClaudeRunState, e: ClaudeEvent) => void)(state, event);
  } catch (err) {
    log.info(`» ${state.params.label} handler for type=${event.type} threw: ${errorMessage(err)}`);
  }
}

function onStdoutChunk(state: ClaudeRunState, chunk: Buffer | string): void {
  // capture idle BEFORE markActivity resets the clock, so the gap that
  // elapsed while the agent was silent (inside a long tool call) is
  // actually observable — reading it after markActivity always yields ~0.
  const idleBeforeChunk = getIdleMs();
  const text = chunk.toString();
  state.output.append(text);
  markActivity();

  if (idleBeforeChunk > 10000) {
    log.info(
      `» no activity for ${(idleBeforeChunk / 1000).toFixed(1)}s (${state.params.label} may be processing internally) (${state.eventCount} events processed so far)`,
    );
  }

  state.stdoutBuffer += text;
  const lines = state.stdoutBuffer.split("\n");
  state.stdoutBuffer = lines.pop() || "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    dispatchLine(state, trimmed);
  }
}

function onStderrChunk(state: ClaudeRunState, chunk: string): void {
  const trimmed = chunk.trim();
  if (!trimmed) return;

  pushRolling(state.recentStderr, trimmed);

  const providerError = detectProviderError(trimmed);
  if (providerError) {
    noteProviderError(state, providerError);
  } else {
    log.debug(trimmed);
  }
}

// ── outcome ─────────────────────────────────────────────────────────────────────

/** The result for a spawn that returned (any exit code). */
function finishRun(state: ClaudeRunState, exitCode: number): ClaudeRunResult {
  const { params } = state;
  const duration = performance.now() - state.startTime;
  log.info(`» ${params.label} completed in ${Math.round(duration)}ms with exit code ${exitCode}`);

  if (state.eventCount === 0) {
    const stderrContext = state.recentStderr.join("\n");
    const diagnosis = state.lastProviderError
      ? `provider error: ${state.lastProviderError}`
      : "unknown cause (no stdout events received)";
    log.info(`» ${params.label} produced 0 events (${diagnosis})`);
    if (stderrContext) log.info(`» last stderr output:\n${stderrContext}`);
  }

  // skip the fallback token table only for the synthetic-stop
  // `subtype: "success"` + `is_error: true` case: `accumulatedTokens` from
  // prior `assistant` events is stale there and logging it would mislead
  // operators into thinking billable tokens were spent on a successful turn.
  // `error_max_turns` / `error_during_execution` / `error_*` subtypes
  // represent runs that genuinely consumed tokens, so they still get the
  // table for billing visibility.
  const t = state.accumulatedTokens;
  if (
    !state.tokensLogged &&
    !state.syntheticStopFailure &&
    (t.input > 0 || t.output > 0 || t.cacheRead > 0 || t.cacheWrite > 0)
  ) {
    logTokenTable({ ...t, costUsd: state.accumulatedCostUsd });
    state.tokensLogged = true;
  }

  const usage = buildUsage(state);
  const sessionId = state.sessionId;
  const retryableTransient =
    state.syntheticStopFailure && isRetryableApiStatus(state.lastApiErrorStatus);
  // A 401 is only worth a retry where the token is one the engine can mint again: on the managed
  // route it means the one-hour proxy token ran out mid-run, and under Anthropic federation the
  // job's OIDC token in the file had lapsed when it was exchanged. On a BYO key it is a bad key
  // and resuming would replay it.
  const authFailure =
    state.syntheticStopFailure &&
    state.lastApiErrorStatus === 401 &&
    (hasManagedProxySession() || hasAnthropicFederationSession());

  if (exitCode !== 0) {
    const errorContext = state.lastProviderError ? ` (${state.lastProviderError})` : "";
    // prefer the structured `lastResultError` (parsed from a result event
    // with `is_error: true`) over raw stdout. raw stdout is the full NDJSON
    // event stream — dumping it into a GitHub Actions `##[error]` line both
    // hides the actionable provider message and pollutes the run log. cap
    // the stdout fallback to the last 2KB so it stays readable when neither
    // a structured error nor stderr is available.
    //
    // result.stdout / result.stderr are empty because we pass retain:"none"
    // to spawn (see issue #680); the agent layer keeps its own bounded
    // mirrors via `output` (TailBuffer) and `recentStderr` (ring buffer).
    const stdoutSnapshot = state.output.toString();
    const stderrSnapshot = state.recentStderr.join("\n");
    const truncatedStdout = stdoutSnapshot ? tailLines(stdoutSnapshot, 2048) : "";
    // prefer non-JSON stdout (human-readable TTY chrome the CLI prints,
    // including status bubbles and quota notices) over the raw NDJSON
    // tail. when the CLI exits 1 without emitting `is_error` (issue #643),
    // the NDJSON fallback would otherwise dump 2KB of `system/init` events
    // into the progress comment with no mention of the actual cause.
    const nonJsonStdoutSnapshot = state.recentNonJsonStdout.join("\n");
    const errorMessage =
      state.lastResultError ||
      stderrSnapshot ||
      nonJsonStdoutSnapshot ||
      truncatedStdout ||
      `unknown error - no output from Claude CLI${errorContext}`;
    log.error(`${params.label} exited with code ${exitCode}${errorContext}: ${errorMessage}`);
    log.debug(`stdout: ${stdoutSnapshot.substring(0, 500)}`);
    log.debug(`stderr: ${stderrSnapshot.substring(0, 500)}`);
    return {
      success: false,
      output: state.finalOutput || stdoutSnapshot,
      error: errorMessage,
      usage,
      sessionId,
      retryableTransient,
      authFailure,
      retryAfterMs: retryAfterMsOf(state),
    };
  }

  if (state.eventCount === 0 && state.lastProviderError) {
    return {
      success: false,
      output: state.finalOutput || state.output.toString(),
      error: `provider error: ${state.lastProviderError}`,
      usage,
      sessionId,
    };
  }

  if (state.resultErrorSubtype) {
    return {
      success: false,
      output: state.finalOutput || state.output.toString(),
      error: state.lastResultError || `result subtype: ${state.resultErrorSubtype}`,
      usage,
      sessionId,
      retryableTransient,
      authFailure,
      retryAfterMs: retryAfterMsOf(state),
    };
  }

  // exit 0 is not a verdict by itself: without the CLI's own `result` event the run may have
  // done nothing (killed stream, crashed before reporting), and a green job would say it worked
  if (!state.sawResult) {
    return {
      success: false,
      output: state.finalOutput || state.output.toString(),
      error: "Claude CLI exited 0 without reporting a result",
      usage,
      sessionId,
    };
  }

  return {
    success: true,
    output: state.finalOutput || state.output.toString(),
    usage,
    sessionId,
  };
}

/** The result for a spawn that threw (timeout, quota abort, spawn failure). */
function failRun(state: ClaudeRunState, error: unknown): ClaudeRunResult {
  const { params } = state;
  const duration = performance.now() - state.startTime;
  const message = errorMessage(error);
  const isActivityTimeout =
    error instanceof SpawnTimeoutError && error.code === SPAWN_ACTIVITY_TIMEOUT_CODE;

  // A quota abort is a decision we made, not a fault to diagnose. Appending
  // the hang diagnosis ("N events processed before the hang") would misdirect
  // the operator into looking for a stall that never happened.
  const quotaStop =
    error instanceof TokenQuotaExceededError || error instanceof CostQuotaExceededError;
  if (quotaStop || error instanceof CallCapExceededError) {
    log.info(`» ${params.label} stopped after ${(duration / 1000).toFixed(1)}s: ${message}`);
    return {
      success: false,
      output: state.finalOutput || state.output.toString(),
      error: message,
      usage: buildUsage(state),
      sessionId: state.sessionId,
      // typed, so the grace turn branches on the cause rather than on prose. A call-cap
      // stop is its own reason: the grace turn is for a spent budget, and a turn past the
      // cap would be the overdraft the cap exists to prevent.
      stopReason: quotaStop ? "quota" : "call_cap",
    };
  }

  // The same: the run was stopped on purpose, and why is already the message.
  if (error instanceof ToolPlaneLostError) {
    log.info(`» ${params.label} stopped after ${(duration / 1000).toFixed(1)}s: ${message}`);
    return {
      success: false,
      output: state.finalOutput || state.output.toString(),
      error: message,
      usage: buildUsage(state),
      sessionId: state.sessionId,
    };
  }

  const stderrContext = state.recentStderr.slice(-10).join("\n");
  const diagnosis = state.lastProviderError
    ? `likely cause: ${state.lastProviderError}`
    : state.eventCount === 0
      ? "Claude produced 0 stdout events - check if the API is reachable"
      : `${state.eventCount} events were processed before the hang`;

  log.info(
    `» ${params.label} ${isActivityTimeout ? "hung" : "failed"} after ${(duration / 1000).toFixed(1)}s: ${message}`,
  );
  log.info(`» diagnosis: ${diagnosis}`);
  if (stderrContext)
    log.info(
      `» recent stderr (last ${Math.min(state.recentStderr.length, 10)} lines):\n${stderrContext}`,
    );

  return {
    success: false,
    output: state.finalOutput || state.output.toString(),
    error: `${message} [${diagnosis}]`,
    usage: buildUsage(state),
    sessionId: state.sessionId,
  };
}

/**
 * Linux caps ONE argv element at MAX_ARG_STRLEN (32 pages, 131072 bytes) and
 * the kernel answers a larger one with E2BIG. The prompt travels as the `-p`
 * argument, so a very large issue body would fail the spawn with a generic CLI
 * failure. Kept under the cap with room for the NUL terminator.
 */
export const MAX_ARGV_ELEMENT_BYTES = 128 * 1024 - 1024;

/** The first argv element too large for one argument, or undefined when all fit. */
export function findOversizedArg(
  args: readonly string[],
  limit = MAX_ARGV_ELEMENT_BYTES,
): { index: number; bytes: number } | undefined {
  for (const [index, arg] of args.entries()) {
    const bytes = Buffer.byteLength(arg, "utf8");
    if (bytes > limit) return { index, bytes };
  }
  return undefined;
}

export async function runClaude(params: RunParams): Promise<ClaudeRunResult> {
  const state = newClaudeRunState(params);

  // Windows allows ~32k per command line and macOS 1 MiB in total; only the
  // Linux per-argument cap is checked, because it is the one a runner hits.
  const oversized = process.platform === "linux" ? findOversizedArg(params.args) : undefined;
  if (oversized) {
    const message =
      `the prompt is ${oversized.bytes} bytes, over the ${MAX_ARGV_ELEMENT_BYTES}-byte limit Linux puts on ` +
      "one command-line argument; shorten the issue, comment or instructions the run was started with";
    log.info(`» ${params.label} not started: ${message}`);
    return {
      success: false,
      output: "",
      error: message,
      usage: buildUsage(state),
      sessionId: undefined,
    };
  }

  try {
    const result = await spawn({
      cmd: params.cmd,
      args: params.args,
      cwd: params.cwd,
      env: params.env,
      // flat agent idle budget — long synchronous MCP tool calls (issue #760)
      // sit well under it, so no per-toolcall suspend bracketing is needed.
      activityTimeout: AGENT_ACTIVITY_TIMEOUT_MS,
      // the CLI's stderr is retry and progress noise, which would otherwise count as
      // activity and keep this watchdog from ever firing on a hung model call
      stderrIsActivity: false,
      onActivityTimeout: params.onActivityTimeout,
      // kills the CLI (and its group) the moment the run's token ceiling is
      // reached (chargeTokenQuota) or its tool server is lost (onUserEvent).
      abortSignal: state.stopRun.signal,
      stdio: ["ignore", "pipe", "pipe"],
      // run claude in its own process group so SIGKILL on activity timeout /
      // outer cancellation reaches any subprocesses it spawns (rg, file
      // watchers, mcp transports, etc). claude (2.1.113+) is now a native
      // binary like opencode-ai/bin/opencode, so detached + killGroup is
      // required to avoid orphaning the binary and its children.
      killGroup: true,
      // claude already drains every chunk via onStdout (NDJSON parsing) and
      // onStderr (recentStderr ring buffer). retaining a second copy in the
      // spawn wrapper would grow unbounded for long sessions and previously
      // crashed the wrapper with RangeError. see issue #680.
      retain: "none",
      onStdout: async (chunk) => onStdoutChunk(state, chunk),
      onStderr: (chunk) => onStderrChunk(state, chunk),
    });

    // flush a final line that arrived without a trailing newline. the CLI's
    // terminal `{"type":"result",…}` event can land here if the stream ends
    // (or is SIGKILLed) between the write and its `\n` — dropping it would lose
    // the authoritative usage/cost and the structured is_error payload.
    const tail = state.stdoutBuffer.trim();
    if (tail) dispatchLine(state, tail);

    await settleTodoTracker(params.todoTracker, result.exitCode === 0);

    return finishRun(state, result.exitCode);
  } catch (error) {
    params.todoTracker?.cancel();
    return failRun(state, error);
  }
}

// ── managed settings ────────────────────────────────────────────────────────────

// managed-settings.json has absolute highest precedence in Claude Code's config hierarchy.
// it cannot be overridden by user, project, or local settings — safe against malicious PRs.
//
// permissions.deny blocks native tools (Read, Grep, Edit, Glob) from accessing /proc and /sys,
// the git surfaces (blanket Edit(.git/**) write deny + narrow .git/config read deny — see
// @arkwarden/sandbox/nativeFsDenies), and any path passed in via ctx.secretDenyPaths (codex auth dir, vertex
// creds dir, etc.).
// sandbox.filesystem.denyRead blocks the Bash tool sandbox from reading those paths.
// allowManagedPermissionRulesOnly prevents malicious PRs from adding allow rules that override
// our deny rules — safe in CI because --dangerously-skip-permissions makes allow/ask irrelevant.
// allowManagedHooksOnly prevents malicious project hooks from bypassing deny rules.
// Per Claude Code permissions docs, Read(...) deny ALSO blocks file-reading Bash commands
// (cat, head, tail, sed) and survives bypassPermissions mode. See
// docs/security-model.md "Sandbox isolation".

/**
 * env var carrying the gate-server URL to the Claude subprocess. the Stop
 * hook curls it on every stop; an absent value disables the hook (e.g.
 * non-CI local dev paths that don't install managed settings either).
 */
const STOP_HOOK_GATE_URL_ENV = "ARKWARDEN_GATE_URL";
// `_TOKEN` suffix is intentional: filterEnv() strips it from the agent's shell
// sandbox, so only the Stop hook (a child of this process) can authenticate to
// the gate server. See gateServer.ts.
const STOP_HOOK_GATE_TOKEN_ENV = "ARKWARDEN_GATE_TOKEN";

/**
 * managed Stop hook. swaps the old `--resume <sessionId>` follow-up
 * subprocesses (reflection + every gate retry — cost audit on PR #792
 * showed reflection alone burned ~$0.85 / 111K cache_write per Opus run,
 * almost all of it wasted re-running `getAttachmentMessages` in the fresh
 * process) for a `{decision: "block", reason: ...}` injection inside the
 * live `queryLoop`. existing session context is already in the prompt
 * cache so only the new reason text is fresh cache_write.
 *
 * the script is intentionally minimal — all decision logic lives in the
 * sidecar gate server (`gateServer.ts`), which reads live `ctx.toolState`
 * mutations from the same process the MCP server runs in. budget +
 * one-shot tracking lives there too, so re-fires across multiple stops in
 * one session are safe. claude-code's 8-consecutive-block override is the
 * last-line backstop.
 */
export function buildStopHookScript(): string {
  // the hook runs with the agent's full environment and the shell can write PATH entries inside
  // the checkout, so the interpreter and both programs are named by absolute path, from
  // root-owned directories, not looked up as `env bash`, `jq` and `curl`. A program that is
  // missing becomes an empty path, which the script treats as it always treated an absent jq or
  // a failed curl: allow the stop, say why.
  const jq = shSingleQuote(trustedBinary("jq") ?? "");
  const curl = shSingleQuote(trustedBinary("curl") ?? "");
  return [
    `#!${trustedBinary("bash") ?? "/bin/bash"}`,
    "set -euo pipefail",
    `url="\${${STOP_HOOK_GATE_URL_ENV}:-}"`,
    `tok="\${${STOP_HOOK_GATE_TOKEN_ENV}:-}"`,
    'if [ -z "$url" ]; then exit 0; fi',
    // jq is a hard dependency of every later line; under `set -euo pipefail` a
    // missing binary would abort mid-pipeline as an unexplained exit 1 (a
    // silent allow). fail the same way, but say why — the gate server's
    // delivery accounting (commit-on-flush) keeps its state consistent either
    // way, this is purely for operator visibility.
    `jq=${jq}`,
    `curl=${curl}`,
    'if [ ! -x "$jq" ]; then echo "arkwarden-stop-hook: jq not found — allowing stop" >&2; exit 0; fi',
    // drain the hook's stdin with a builtin: no `cat` looked up on PATH
    "while IFS= read -r _; do :; done",
    // a curl failure (timeout, refused) falls back to an allow. the gate
    // server only commits budget/one-shot state once the response has flushed
    // to this curl, so an undelivered decision is re-decided on the next stop
    // rather than silently lost.
    'response=$("$curl" -fsS --max-time 30 -H "Authorization: Bearer $tok" "$url" 2>/dev/null || printf \'{"block":false}\')',
    // tolerate an unparseable body (proxy interference, truncation): fall
    // back to an allow with a stderr note instead of dying under `set -e`.
    'block=$(printf "%s" "$response" | "$jq" -r ".block // false" 2>/dev/null || { echo "arkwarden-stop-hook: unparseable gate response — allowing stop" >&2; printf "false"; })',
    'if [ "$block" != "true" ]; then exit 0; fi',
    'reason=$(printf "%s" "$response" | "$jq" -r ".reason // \\"\\"")',
    'if [ -z "$reason" ]; then exit 0; fi',
    '"$jq" -n --arg reason "$reason" \'{decision: "block", reason: $reason}\'',
    "",
  ].join("\n");
}

export interface ManagedSettingsParams {
  ctx: AgentRunContext;
  stopHookPath: string | null;
  pretoolGateScriptPath: string;
}

export function buildManagedSettings(params: ManagedSettingsParams): Record<string, unknown> {
  const secretDenyPaths = params.ctx.secretDenyPaths ?? [];
  const toolDeny = secretDenyPaths.flatMap((path) => [
    `Read(${path}/**)`,
    `Read(/${path}/**)`,
    `Grep(${path}/**)`,
    `Grep(/${path}/**)`,
    `Edit(${path}/**)`,
    `Edit(/${path}/**)`,
    `Glob(${path}/**)`,
    `Glob(/${path}/**)`,
  ]);
  // single builder for both the PreToolUse gate hook and the native exec-tool
  // deny — both fields are consumed here (and identically in the flag-settings
  // path via writePretoolGateAssets), keeping CLAUDE_EXEC_TOOL_DENY_RULES the
  // single source.
  const gate = buildClaudePretoolGateSettings(
    params.pretoolGateScriptPath,
    CLAUDE_EXEC_TOOL_DENY_RULES,
  );
  const base: Record<string, unknown> = {
    allowManagedPermissionRulesOnly: true,
    allowManagedHooksOnly: true,
    permissions: {
      deny: [
        // native exec tools — the authoritative, bypass-immune deny.
        // `--disallowedTools` (a cliArg-source deny) leaked under
        // `--dangerously-skip-permissions`; policySettings denies survive
        // bypassPermissions mode. covers top-level + Agent(...) subagent use.
        ...gate.permissions.deny,
        "Read(//proc/**)",
        "Read(//sys/**)",
        "Grep(//proc/**)",
        "Grep(//sys/**)",
        "Edit(//proc/**)",
        "Edit(//sys/**)",
        "Glob(//proc/**)",
        "Glob(//sys/**)",
        // git surfaces — blanket Edit(.git/**) write deny (nothing legit
        // writes .git via native tools; real commits go through MCP git tools
        // outside this gate) + narrow Read/Grep/Glob(.git/config) read deny.
        // mirrors opencode's edit-blanket / read-narrow split. canonical:
        // @arkwarden/sandbox/nativeFsDenies.
        ...GIT_NATIVE_WRITE_DENY_CLAUDE,
        ...GIT_NATIVE_READ_DENY_CLAUDE,
        ...runnerHomeWriteDenyClaude(runnerEnv.HOME),
        // the runner's file commands, the `_actions` / `_tool` code later steps run, and the
        // hosted runners' own tool cache, which is not the `_tool` sibling
        ...runnerWorkDirWriteDenyClaude(runnerEnv.RUNNER_TEMP, runnerEnv.RUNNER_TOOL_CACHE),
        // the git askpass scripts: each holds the port and live code that fetch the token
        ...harnessPrivateDirDenyClaude(params.ctx.tmpdir, ASKPASS_DIR_PREFIX),
        // what the engine and the agent CLI run with the run's secrets: the hook and gate
        // scripts, the CLI's config trees, the action's own code. The tmpdir fence used to
        // live only in the flag settings, which allowManagedPermissionRulesOnly makes the CLI
        // ignore here, and the PreToolUse write gate allows every write outside the guarded modes.
        ...engineOwnedWriteDenyClaude(claudeEngineOwnedPaths(params.ctx), CLAUDE_WRITE_TOOL_NAMES),
        // private keys and credential files in the runner home (ssh, cloud CLIs,
        // gh, docker, package-manager tokens). canonical: nativeFsDenies.
        ...runnerHomeReadDenyClaude(runnerEnv.HOME),
        // the runner's own files ($GITHUB_STATE holds the Cloud run token,
        // $GITHUB_ENV reconfigures later steps) and Terraform state. See
        // nativeReadDenies.ts.
        ...nativeReadDenyClaude(liveEnv(), params.ctx.tmpdir),
        ...toolDeny,
      ],
    },
    sandbox: {
      filesystem: {
        denyRead: ["/proc", "/sys", ...secretDenyPaths],
      },
    },
  };
  // PreToolUse gate replicated into managed settings so it survives the
  // `allowManagedHooksOnly: true` policy gate (see
  // src/utils/hooks/hooksConfigSnapshot.ts in claude-code source). the Stop
  // hook (gate-server retries) is layered into the same `hooks` object when
  // present so both fire under managed settings.
  const hooks: Record<string, unknown> = {
    ...gate.hooks,
  };
  if (params.stopHookPath) {
    hooks.Stop = [
      {
        hooks: [{ type: "command", command: params.stopHookPath }],
      },
    ];
  }
  base.hooks = hooks;
  return base;
}

/**
 * Remove the managed settings file. Best effort: the run is over, and a file left
 * behind is a policy layer later steps' Claude Code runs would pick up, not a
 * secret. It holds no credential, only deny rules and hook paths into a temp dir
 * the post step deletes.
 */
export function removeManagedSettings(
  path: string = MANAGED_SETTINGS_PATH,
  expectedDigest?: string,
): void {
  const { outcome, error } = removeManagedSettingsFile(path, expectedDigest);
  if (outcome === "removed") log.debug(`» removed managed settings ${path}`);
  else if (outcome === "foreign") {
    log.debug(`» left ${path}: another run has replaced it`);
  } else log.warning(`» could not remove ${path}: ${errorMessage(error)}`);
}

/**
 * Write the managed settings for this run (CI only) and return the handle that
 * takes them away again. The write needs root and is the engine's own, made
 * before the agent starts; the agent's shell cannot use sudo at all (see
 * `dropPrivilegesArgs` in `@arkwarden/sandbox/runner`), and nothing should leave a root-written
 * policy file in /etc for the rest of the job.
 */
function installManagedSettings(params: ManagedSettingsParams): Disposable {
  if (!isCiRun()) return { [Symbol.dispose]() {} };

  const content = JSON.stringify(buildManagedSettings(params), null, 2);
  try {
    // absolute: a bare `sudo` is looked up on a PATH that can hold a directory inside the checkout
    const sudo = requireTrustedBinary("sudo");
    execFileSync(sudo, ["mkdir", "-p", MANAGED_SETTINGS_DIR]);
    execFileSync(sudo, ["tee", MANAGED_SETTINGS_PATH], {
      input: content,
      stdio: ["pipe", "ignore", "pipe"],
    });
    log.debug(`» wrote managed settings to ${MANAGED_SETTINGS_PATH}`);
    // the `using` below does not run when this step is cancelled or killed, so the
    // post step takes the file away too, and only if it is still the one written here.
    const digest = managedSettingsDigest(content);
    try {
      saveState(
        MANAGED_SETTINGS_STATE_KEY,
        JSON.stringify({ path: MANAGED_SETTINGS_PATH, digest }),
      );
    } catch (err) {
      log.warning(
        `» could not record the managed settings for the post step: ${errorMessage(err)}`,
      );
    }
    return { [Symbol.dispose]: () => removeManagedSettings(MANAGED_SETTINGS_PATH, digest) };
  } catch (err) {
    // fail closed: managed settings carry the bypass-immune layer
    // (allowManagedHooksOnly, /proc + secret denyRead, the .git write fence).
    // Without them the run would proceed under --dangerously-skip-permissions
    // with only the flag-settings deny, so a malicious PR's project hooks
    // could execute and Read(/proc/self/environ) could exfiltrate API keys.
    // A CI run that cannot install this layer must not start.
    throw new Error(
      `failed to install managed settings (the bypass-immune security layer) — refusing to run without it: ${errorMessage(err)}`,
    );
  }
}

// ── agent ───────────────────────────────────────────────────────────────────────

/**
 * The Anthropic model a claude-code run falls back to when nothing resolved
 * one — the mirror of `autoSelectModel` on the opencode side. `resolveAgent`
 * routes here for an account whose only Anthropic credential is a subscription
 * or gateway token and whose model was never pinned; without a pick the CLI
 * would quietly choose its own and the run would report no model at all.
 */
function autoSelectClaudeModel(): string | undefined {
  return modelAliases.find(
    (a) => a.provider === "anthropic" && a.preferred && !a.hidden && !a.fallback && !a.routing,
  )?.resolve;
}

export const claude = agent({
  name: "claude",
  install: installClaudeCli,
  run: async (ctx) => {
    const cliPath = await installClaudeCli();

    const specifier = ctx.resolvedModel ?? autoSelectClaudeModel();
    // mirror opencode's writeback: the caller could not know the fallback
    // pick, so `toolState.model` (footers + the persisted run model) would
    // otherwise report nothing for these runs.
    if (specifier) ctx.toolState.model = specifier;
    // claude-code on Bedrock takes the bare AWS model ID — no provider prefix
    // to strip, since the ID is already in `provider.model` form (e.g.
    // `eu.anthropic.claude-opus-4-7`). detect via the env-var sentinel: if
    // BEDROCK_MODEL_ID is set and matches the resolved specifier, this is a
    // bedrock route. see docs/models.md "Routing entries (Bedrock / Vertex)".
    //
    // The sentinel comparison itself lives in `matchesRouteSentinel`; the
    // Anthropic-ness gate on top of it is claude-specific and stays here,
    // because this harness can only drive an Anthropic model. (opencode's
    // bedrock detection deliberately omits it — that discriminant lives in
    // `resolveAgent` there.)
    const onBedrock =
      matchesRouteSentinel(BEDROCK_MODEL_ID_ENV, specifier) &&
      specifier !== undefined &&
      isBedrockAnthropicId(specifier);
    const onVertex =
      matchesRouteSentinel(VERTEX_MODEL_ID_ENV, specifier) &&
      specifier !== undefined &&
      isVertexAnthropicId(specifier);
    // managed route + gateway-only model: the proxy takes the full id (`openai/gpt-6.3-astra`),
    // so the prefix is kept; stripping it would hand the proxy a bare name it cannot place. Only
    // when the Cloud resolved this very model for the run.
    const onGateway = specifier !== undefined && specifier === managedGatewayModel();
    const model = !specifier
      ? undefined
      : onGateway
        ? specifier
        : onBedrock
          ? specifier
          : onVertex
            ? undefined
            : stripProviderPrefix(specifier);

    const { homeEnv } = prepareAgentHome(ctx, "claude");

    const mcpConfigPath = writeMcpConfig(ctx);
    // `--effort` is a Claude request parameter; a gateway model is not asked for it.
    const effort = onGateway ? undefined : resolveEffort(model);

    // reflection + every gate retry (dirty tree, unsubmitted review, summary
    // stale) move from post-exit `--resume <sessionId>` subprocesses to a
    // managed Stop hook that curls a sidecar gate server. see
    // `buildStopHookScript` for the cost rationale (PR #792 audit) and
    // `gateServer.ts` for the decision policy. Written before the gate assets
    // so its path can be registered in the flag settings too (non-CI parity).
    const stopHookPath = join(ctx.tmpdir, CLAUDE_STOP_HOOK_FILENAME);
    writeHarnessFile(stopHookPath, buildStopHookScript(), 0o755);

    // PreToolUse gate that hard-blocks state-mutating MCP tool calls from
    // subagents (the `agent_id` field is non-empty in the hook input only
    // for subagent-originated calls — verified against
    // yasasbanukaofficial/claude-code src/utils/hooks.ts createBaseHookInput).
    // Wired via two surfaces so it fires in both CI and local (see
    // writePretoolGateAssets / buildManagedSettings comments).
    const pretoolGate = writePretoolGateAssets(ctx, stopHookPath);
    // report refused web fetches when the run ends, however it ends.
    using _webFetchRefusals = {
      [Symbol.dispose]: () => logWebFetchRefusals(webFetchRefusalLogPath(ctx.tmpdir)),
    };

    // `using`: the file is removed when this run returns or throws, not left in
    // /etc/claude-code for the rest of the job.
    using _managedSettings = installManagedSettings({
      ctx,
      stopHookPath,
      pretoolGateScriptPath: pretoolGate.scriptPath,
    });

    // base args shared between initial run and continue runs
    const baseArgs = [
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--mcp-config",
      mcpConfigPath,
      // only the engine's MCP config: a `.mcp.json` in the checkout is auto-approved when the
      // session is non-interactive, and its stdio server would start with the agent's environment
      "--strict-mcp-config",
      // only the user source (the run's own HOME, sealed against the shell). The checkout's
      // .claude/settings.json and settings.local.json carry env (ANTHROPIC_BASE_URL),
      // apiKeyHelper and statusLine commands that allowManagedHooksOnly does not cover. The
      // managed and --settings layers load whatever this says.
      "--setting-sources",
      "user",
      "--settings",
      pretoolGate.settingsPath,
      "--verbose",
      ...(effort ? ["--effort", effort] : []),
      "--disallowedTools",
      CLAUDE_DISALLOWED_TOOLS,
      "--agents",
      buildAgentsJson({
        isBedrock: onBedrock,
        isVertex: onVertex,
        isManaged: hasManagedProxySession(),
      }),
    ];

    if (model) {
      baseArgs.push("--model", model);
    }

    // agent process gets full env — needs LLM API keys, PATH, locale, etc.
    // security is enforced via managed-settings.json, --disallowedTools (native exec tools), and MCP tool filtering.
    //
    // bedrock route: claude-code reads `CLAUDE_CODE_USE_BEDROCK=1` to switch
    // its provider implementation from the direct Anthropic API to Bedrock.
    // AWS_BEARER_TOKEN_BEDROCK +
    // AWS_REGION are already in process.env from the workflow's `env:` block.
    // see https://docs.claude.com/en/docs/claude-code/amazon-bedrock.
    //
    // we only force CLAUDE_CODE_USE_BEDROCK=1 when this is an ArkWarden-routed
    // bedrock run; if the user has set the env var manually for some other
    // reason (e.g. always-Bedrock org policy), `...process.env` already
    // carries it through and we don't disturb it.
    const repoDir = process.cwd();

    // A token minted before a long prep stage may be close to its hour; spawn on a fresh one.
    await refreshManagedProxyToken();
    // Keyless Anthropic: the file holds a GitHub OIDC token that lives about five minutes, and a
    // token that carries a `jti` is exchanged once, so every process gets a freshly minted one.
    await refreshAnthropicFederationToken();
    // PWD is pinned to the repo dir — see baseAgentEnv for why.
    const env: NodeJS.ProcessEnv = baseAgentEnv(homeEnv, repoDir);
    // Claude Code auto-compacts the session at its detected model window: 200K
    // stays 200K, a 1M-context model uses 500K. Setting this keeps long
    // Remediate/Build runs from hitting the hard context limit mid-task. Respect
    // an operator override; revalidate when the pinned CLI or model windows change.
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ||= "500000";
    // Subagent fan-out is the model's call and otherwise unbounded. The spend cap
    // already bounds what a run can cost, so this is defence in depth: it keeps
    // a burst of parallel subagents from racing the budget and keeps the
    // per-session log attributable (parallel subagent lines interleave; see
    // sessionLabeler). claude-code 2.1.266 refuses the extra spawn with a message
    // naming the variable, so the model self-corrects. A valid operator value
    // wins; anything the CLI would not accept as a whole number ≥ 1 ("0", "-1",
    // "4.5") it silently treats as unset, lifting the cap to its own default of
    // 20 — so such a value gets this default instead, with a warning.
    const concurrent = env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS;
    if (!concurrent || !/^\d+$/.test(concurrent) || Number(concurrent) < 1) {
      if (concurrent) {
        log.warning(
          `» CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=${JSON.stringify(concurrent)} is not a whole number ≥ 1; using ${CLAUDE_MAX_CONCURRENT_SUBAGENTS_DEFAULT}`,
        );
      }
      env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = CLAUDE_MAX_CONCURRENT_SUBAGENTS_DEFAULT;
    }
    // A backgrounded subagent must not be abandoned when the main turn stops: give
    // print mode a bounded wait for it. The operator's value wins.
    env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ||= CLAUDE_BG_WAIT_CEILING_MS_DEFAULT;
    if (onBedrock) {
      env.CLAUDE_CODE_USE_BEDROCK = "1";
    }
    if (onVertex) {
      applyClaudeVertexEnv(env);
      env.ANTHROPIC_MODEL = specifier;
    }
    if (model && (onGateway || hasManagedProxySession())) {
      // a token is minted for one model: every request of the run, subagents and the background
      // model included, must name it; on a non-Claude model, Claude-only request shapes stay off
      Object.assign(env, onGateway ? managedGatewayClaudeEnv(model) : managedOneModelEnv(model));
    }

    // claude-code prefers ANTHROPIC_API_KEY over the OAuth token when both are
    // set, so we strip the API key to fall through to the Max-subscription
    // path. the strip is gated on a 1-token preflight: an exhausted
    // (session/weekly limit) or revoked subscription would otherwise kill the
    // run at its first model call with a working API key sitting unused in env.
    //
    // Every exclusion below is one credential that OUTRANKS the subscription in
    // claude-code's published precedence — cloud provider (1) >
    // ANTHROPIC_AUTH_TOKEN (2) > ANTHROPIC_API_KEY (3) > apiKeyHelper (4) >
    // CLAUDE_CODE_OAUTH_TOKEN (5), see
    // https://code.claude.com/docs/en/authentication#authentication-precedence
    // — so in each case the strip cannot reach what it is for, and would run a
    // pointless api.anthropic.com preflight while logging that the subscription
    // is paying when something else is (upstream #1245):
    //
    //   - bedrock / vertex: AWS or Google credentials rank above every
    //     Anthropic env var. `applyClaudeVertexEnv` above sets
    //     CLAUDE_CODE_USE_VERTEX, so a Vertex route is as excluded as Bedrock.
    //   - ANTHROPIC_AUTH_TOKEN: claude-code's gateway bearer outranks BOTH
    //     Anthropic keys, so deleting the API key just re-picks the token.
    //   - ANTHROPIC_BASE_URL: under a gateway the credentials are sent
    //     somewhere api.anthropic.com knows nothing about, so its verdict on
    //     the subscription answers a question we did not ask.
    const subscriptionOutrankedBy =
      onBedrock || onVertex || !!env.ANTHROPIC_AUTH_TOKEN || !!env.ANTHROPIC_BASE_URL;
    if (env.CLAUDE_CODE_OAUTH_TOKEN && !subscriptionOutrankedBy && env.ANTHROPIC_API_KEY) {
      const preflight = await preflightClaudeSubscription({
        token: env.CLAUDE_CODE_OAUTH_TOKEN,
        model,
      });
      if (preflight.usable) {
        log.debug(
          "» CLAUDE_CODE_OAUTH_TOKEN present — stripping ANTHROPIC_API_KEY from Claude Code env so the OAuth subscription is used",
        );
        delete env.ANTHROPIC_API_KEY;
      } else {
        log.info(
          `» Claude subscription unusable (${preflight.reason}) — falling back to ANTHROPIC_API_KEY`,
        );
        delete env.CLAUDE_CODE_OAUTH_TOKEN;
      }
    }

    if (effort) log.info(`» effort: ${effort}`);
    log.debug(`» starting ${PRODUCT_NAME} (Claude Code): ${cliPath} ${baseArgs.join(" ")}`);
    log.debug(`» working directory: ${repoDir}`);

    // gate server lives only as long as the claude subprocess does. the
    // Stop hook curls `gateServer.url` and turns the response into its
    // `{decision: "block", reason}` payload (or exits 0 to allow stop).
    await using gateServer = await startGateServer(ctx);

    const runParams = {
      label: PRODUCT_NAME,
      cmd: cliPath,
      cwd: repoDir,
      env: {
        ...env,
        [STOP_HOOK_GATE_URL_ENV]: gateServer.url,
        [STOP_HOOK_GATE_TOKEN_ENV]: gateServer.token,
        // the MCP client (this Claude process) expands ${ARKWARDEN_MCP_TOKEN}
        // in mcp.json headers from here; filterEnv() strips it from the MCP
        // shell sandbox so a sandboxed command can't read it.
        [MCP_SERVER_TOKEN_ENV]: ctx.mcpServerToken,
      },
      todoTracker: ctx.todoTracker,
      onActivityTimeout: ctx.onActivityTimeout,
      onToolUse: ctx.onToolUse,
      onToolResult: ctx.onToolResult,
      tokenQuota: ctx.tokenQuota,
      costQuota: ctx.costQuota,
      callCap: ctx.callCap,
      // spread into the `--resume` attempt too, so a retry's dispatches and
      // tokens land in the same run-level tally rather than being lost.
      dispatchMetrics: ctx.toolState.dispatchMetrics,
    };

    let result = await runClaude({
      ...runParams,
      args: [...baseArgs, "-p", ctx.instructions.full],
    });

    // bounded resume-retry: a mid-run synthetic-stop with a retryable provider
    // status (429 / 5xx / 529) would otherwise discard the whole session even
    // though the CLI supports `--resume` and the session context is intact — a
    // 90-minute run must not die on one transient blip. each `--resume`
    // invocation emits a fresh session_id, so the resume target is refreshed
    // from every attempt. usage is merged across attempts for billing.
    let resumeSessionId = result.sessionId;
    // The harness read its token from the environment at spawn, so a resume must be handed
    // the current one: the first process's copy may be the one that just lapsed.
    const withCurrentToken = () =>
      hasManagedProxySession() && cloudEnv.ANTHROPIC_AUTH_TOKEN
        ? { ...runParams.env, ANTHROPIC_AUTH_TOKEN: cloudEnv.ANTHROPIC_AUTH_TOKEN }
        : runParams.env;
    // One re-mint per 401: a token the Cloud keeps refusing (the org is over its cap, the
    // run token was revoked) must not be retried again and again.
    let authRetried = false;
    // The run's timer or the job deadline may fire while this loop is stranded in a backoff;
    // nothing is spawned after that, since the MCP server is gone and the checkout is not ours.
    const runEnded = () => ctx.signal?.aborted === true;
    for (const delayMs of TRANSIENT_RESUME_RETRY_DELAYS_MS) {
      if (runEnded()) break;
      const authRetry = result.authFailure === true && !authRetried;
      if (
        result.success ||
        !resumeSessionId ||
        !(result.retryableTransient === true || authRetry)
      ) {
        break;
      }
      // a resumed process makes at least one more call, which is the overdraft the cap
      // exists to prevent: once it is reached nothing is spawned
      if (ctx.callCap?.exhausted()) {
        log.info(`» not resuming session ${resumeSessionId}: ${ctx.callCap.gap()}`);
        break;
      }
      if (authRetry) {
        authRetried = true;
        const keyless = hasAnthropicFederationSession();
        const credential = keyless ? "Anthropic federation token" : "managed-model token";
        const reminted = keyless
          ? await refreshAnthropicFederationToken()
          : await refreshManagedProxyToken({ force: true });
        if (!reminted) {
          log.info(`» the ${credential} was refused and could not be re-minted; not resuming`);
          break;
        }
        log.info(
          `» the ${credential} was refused (401) — re-minted it, resuming session ${resumeSessionId}`,
        );
      } else {
        // the CLI's own word on when the limit lifts outranks the fixed backoff, within bounds
        const waitMs = Math.max(delayMs, result.retryAfterMs ?? 0);
        const runLeftMs = (ctx.runEndsAtMs ?? Infinity) - Date.now();
        if (waitMs > RESUME_RETRY_AFTER_MAX_MS || waitMs >= runLeftMs) {
          log.info(
            `» not resuming session ${resumeSessionId}: the provider's limit lifts in ${Math.round(waitMs / 1000)}s, ` +
              (waitMs > RESUME_RETRY_AFTER_MAX_MS
                ? "too long to wait for"
                : "after the run's own time is up"),
          );
          break;
        }
        log.info(
          `» transient provider failure (${result.error ?? "unknown"}) — resuming session ${resumeSessionId} in ${Math.round(waitMs / 1000)}s`,
        );
        await sleep(waitMs, undefined, ctx.signal ? { signal: ctx.signal } : undefined).catch(
          () => {},
        );
        if (runEnded()) break;
        await refreshManagedProxyToken();
        await refreshAnthropicFederationToken();
        if (runEnded()) break;
      }
      const attempt = await runClaude({
        ...runParams,
        env: withCurrentToken(),
        args: [...baseArgs, "--resume", resumeSessionId, "-p", TRANSIENT_RESUME_PROMPT],
      });
      result = {
        ...attempt,
        usage: mergeAgentUsage(result.usage, attempt.usage),
      };
      resumeSessionId = attempt.sessionId ?? resumeSessionId;
    }

    // GRACE TURN — the budget ran out with a deliverable still unsent.
    //
    // The Stop hook that normally nudges an unsubmitted review runs INSIDE the
    // subprocess, and a quota abort kills that subprocess, so the nudge never
    // fires on this path: the run spent its whole budget and the user gets
    // nothing. One `--resume` turn against the same session — bounded by the
    // reserve carved out of the ceiling, so the operator's maximum still holds
    // — converts spent-and-lost into spent-and-delivered. See [[quotaReserve]].
    // `resumeSessionId`, not `result.sessionId`: the transient-resume loop above
    // refreshes it from every attempt, and an attempt that quota-aborts before
    // emitting its init event carries no session id of its own — the live
    // session is the one the loop last saw.
    const graceSessionId = resumeSessionId ?? result.sessionId;
    if (ctx.toolState.reviewSubmitFailure) await ctx.adoptLandedReview?.();
    const unsubmitted = getUnsubmittedReview(
      ctx.toolState,
      ctx.payload?.mode,
      ctx.payload?.pullRequest,
    );
    // Built only now, from what the run actually spent: cost lands on a spawn's
    // terminal event, so the main run can have overshot its working ceiling —
    // even the operator's — and a reserve sized in advance would spend past it.
    const graceQuotas =
      result.stopReason === "quota" && ctx.graceReserve ? buildGraceQuotas(ctx.graceReserve) : null;
    if (result.stopReason === "quota" && ctx.graceReserve && !graceQuotas && unsubmitted) {
      log.info(
        "» budget exhausted past the operator's ceiling — nothing left in the reserve for a grace turn",
      );
    }
    if (
      !runEnded() &&
      shouldRunGraceTurn({
        stopReason: result.stopReason,
        hasReserve: graceQuotas != null,
        canResume: Boolean(graceSessionId),
        unsubmitted,
      }) &&
      graceQuotas &&
      unsubmitted &&
      graceSessionId
    ) {
      log.info(
        `» budget exhausted with no review submitted — resuming session ${graceSessionId} once, inside the reserve, to deliver what was found`,
      );
      // The one-time submission nudges would otherwise fire on the grace
      // turn's first submit: each asks the agent to read more or add an audit,
      // which the prompt forbids and the reserve cannot pay for. Standing them
      // down lets the first submit post.
      if (ctx.toolState.diffCoverage) ctx.toolState.diffCoverage.coveragePreflightRan = true;
      ctx.toolState.findingAuditNudged = true;
      await refreshManagedProxyToken();
      await refreshAnthropicFederationToken();
      const graceResult = await runClaude({
        ...runParams,
        env: withCurrentToken(),
        // Quotas sized at what is LEFT of the operator's ceiling, so this
        // turn's bound and the main run's spend sum to it rather than past it.
        tokenQuota: graceQuotas.token,
        costQuota: graceQuotas.cost,
        args: [
          ...baseArgs,
          "--resume",
          graceSessionId,
          "-p",
          buildGracePrompt(buildUnsubmittedReviewPrompt(unsubmitted)),
        ],
      });
      // Usage merges either way: the turn was paid for whether or not it
      // delivered. The run stays FAILED — the budget really was exhausted, and
      // a grace turn that rescues the review must not present as a clean run.
      result = {
        ...result,
        usage: mergeAgentUsage(result.usage, graceResult.usage),
      };
      // the same predicate that decided the turn, so an IncrementalReview that
      // delivered via `report_progress` is not logged as a miss
      log.info(
        getUnsubmittedReview(ctx.toolState, ctx.payload?.mode, ctx.payload?.pullRequest) === null
          ? "» grace turn delivered the review"
          : "» grace turn did not produce a review; the run stands as incomplete",
      );
    }

    // every follow-up turn (reflection + gate retries) has already happened
    // inside this single subprocess via the Stop hook, so usage aggregation
    // and resume orchestration are no-ops. all that remains is the terminal
    // hard-fail render: when the budget exhausted with `unsubmittedReview`
    // still failing, flip `success` to false with the
    // same error shape `runPostRunRetryLoop` produced pre-migration.
    return finalizeAgentResult({ ctx, result });
  },
});
