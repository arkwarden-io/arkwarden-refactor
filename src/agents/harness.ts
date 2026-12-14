/**
 * What the Claude and OpenCode harnesses do the same way.
 *
 * The agents drive their CLIs very differently (a subprocess per turn streaming
 * NDJSON, versus one server spoken to over the SDK), but around that core they
 * share run-level concerns: charging the per-run quotas and stopping the run,
 * announcing tool calls and subagent dispatches, driving the todo tracker,
 * reading provider errors off stderr, preparing the redirected home and
 * resolving the optional MCP servers. They live here so a change reaches both.
 *
 * Deliberately NOT here: the filesystem-deny wiring (Claude writes
 * `permissions.deny` rule strings, OpenCode a permission map — the shared part
 * is already `@arkwarden/sandbox/nativeFsDenies`), the spawn and watchdog
 * mechanics, and the usage parsing (a result event versus step-finish parts).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CostQuotaExceededError, type RunCostQuota } from "@arkwarden/models/costQuota";
import { type RunTokenQuota, TokenQuotaExceededError } from "@arkwarden/models/tokenQuota";
import type { DispatchRecorder } from "#app/agents/dispatchMetrics";
import { quotaComponents, type TokenUsage } from "#app/agents/quotaTokens";
import {
  ORCHESTRATOR_LABEL,
  type SessionLabeler,
  type TaskDispatchInput,
  withLabel,
} from "#app/agents/sessionLabeler";
import { type AgentRunContext, agentHomeEnv, MAX_STDERR_LINES } from "#app/agents/shared";
import { DEFAULT_WEB_FETCH_HOSTS } from "#app/agents/webFetchPolicy";
import { findProviderErrorMatch } from "#app/utils/agent/providerErrors";
import { formatJsonValue, log } from "#app/utils/cli";
import { installBundledSkills } from "#app/utils/prompt/skills";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";
import { resolveOpenTofuMcp } from "#app/utils/setup/opentofuMcp";
import { resolveTerraformMcp } from "#app/utils/setup/terraformMcp";
import { transcriptNamed } from "#app/utils/transcriptDetail";

// ── run setup ──────────────────────────────────────────────────────────────────

/**
 * Redirect the agent's HOME / XDG config into the run tmpdir, create the
 * agent's own config directory under `XDG_CONFIG_HOME` (`segments` is its path
 * below it) and install the bundled skills into that home.
 */
export function prepareAgentHome(
  ctx: AgentRunContext,
  ...segments: [string, ...string[]]
): { homeEnv: ReturnType<typeof agentHomeEnv>; configDir: string } {
  const homeEnv = agentHomeEnv(ctx.tmpdir);
  const configDir = join(homeEnv.XDG_CONFIG_HOME, ...segments);
  mkdirSync(configDir, { recursive: true });
  installBundledSkills({ home: homeEnv.HOME });
  return { homeEnv, configDir };
}

/**
 * The two opt-in MCP servers a run may add beside the ArkWarden one:
 * HashiCorp's terraform-mcp-server (docker stdio) and the OpenTofu registry
 * server (hosted HTTP). Each harness renders them in its own config format.
 */
export function resolveOptionalMcpServers(payload: AgentRunContext["payload"]): {
  terraformMcp: ReturnType<typeof resolveTerraformMcp>;
  opentofuMcp: ReturnType<typeof resolveOpenTofuMcp>;
} {
  const terraformMcp = resolveTerraformMcp(payload);
  if (terraformMcp.kind === "docker_missing") log.info(`» ${terraformMcp.note}`);
  const opentofuMcp = resolveOpenTofuMcp(payload);
  return { terraformMcp, opentofuMcp };
}

/** The hosts the run's web fetch may reach: the defaults plus the workflow's extras. */
export function webFetchHostsOf(ctx: AgentRunContext): readonly string[] {
  return ctx.payload.webFetchHosts ?? DEFAULT_WEB_FETCH_HOSTS;
}

// ── quotas ─────────────────────────────────────────────────────────────────────

/**
 * Charge the run's token quota with a running total and, when the ceiling is
 * reached, log the gap and hand `stop` the error that ends the run (LLM10).
 * Stopping is the point: a flag alone would let the CLI keep streaming until it
 * happened to finish. `source` is the quota's accumulator key, which charges
 * only increases, so each spawn / turn needs its own or a retry's tokens would
 * be free until they exceeded the previous attempt's total. The caller owns the
 * "already stopped" guard, since what marks that differs per harness.
 */
export function observeTokenQuota(params: {
  quota: RunTokenQuota | undefined;
  source: string;
  usage: TokenUsage;
  label: string;
  stop: (reason: Error) => void;
}): void {
  const { quota } = params;
  if (!quota?.observe(params.source, quotaComponents(params.usage))) return;
  log.info(`» ${params.label}: ${quota.gap()}`);
  params.stop(new TokenQuotaExceededError(quota.gap()));
}

/** The money half of {@link observeTokenQuota}: `costUsd` is what the cap guards. */
export function observeCostQuota(params: {
  quota: RunCostQuota | undefined;
  source: string;
  costUsd: number;
  label: string;
  stop: (reason: Error) => void;
}): void {
  const { quota } = params;
  if (!quota?.observe(params.source, params.costUsd)) return;
  log.info(`» ${params.label}: ${quota.gap()}`);
  params.stop(new CostQuotaExceededError(quota.gap()));
}

// ── events ─────────────────────────────────────────────────────────────────────

/**
 * Log the model's text in a box, titled with the subagent's label unless it is the orchestrator's.
 * On a run that counts its findings the text is logged at debug level, and its size at info.
 */
export function logAssistantText(runLabel: string, label: string, text: string): void {
  const title = label === ORCHESTRATOR_LABEL ? runLabel : `${runLabel} [${label}]`;
  if (transcriptNamed()) {
    log.box(text, { title });
    return;
  }
  log.info(`» ${title}: ${text.length} character(s) of text (at debug level: \`details\`)`);
  log.debug(`${title}: ${text}`);
}

/**
 * Log one tool call as `» name(input)`, or `» name()` for an empty input. On a run that counts
 * its findings the call is logged as `» name` and its input at debug level.
 */
export function logToolCall(label: string, toolName: string, input: unknown): void {
  const inputFormatted = formatJsonValue(input);
  const line = inputFormatted !== "{}" ? `» ${toolName}(${inputFormatted})` : `» ${toolName}()`;
  if (transcriptNamed()) {
    log.info(withLabel(label, line));
    return;
  }
  log.info(withLabel(label, `» ${toolName}`));
  log.debug(withLabel(label, line));
}

/**
 * Log a failed tool call as `» <what>: <message>`. On a run that counts its findings the
 * message, which can quote what the call was about, is logged at debug level, and the info
 * line names only the tool.
 */
export function logToolError(
  label: string,
  toolName: string | undefined,
  message: string,
  what = "tool error",
): void {
  if (transcriptNamed()) {
    log.info(withLabel(label, `» ${what}: ${message}`));
    return;
  }
  log.info(withLabel(label, `» ${what}${toolName ? ` (${toolName})` : ""}`));
  log.debug(withLabel(label, `» ${what}: ${message}`));
}

/**
 * Record a Task / subagent dispatch and announce it: bind the dispatched label
 * (for Claude also the Agent tool_use id), count it for the specialist-routing
 * watch and log it. Counted at the call, not at completion: a dispatch that
 * errors out still cost the routing decision and usually the tokens. Returns
 * the label the dispatch resolved to.
 */
export function announceSubagentDispatch(params: {
  label: string;
  labeler: SessionLabeler;
  input: TaskDispatchInput;
  toolUseId?: string | null;
  dispatchMetrics: DispatchRecorder | undefined;
}): string {
  const { input } = params;
  const dispatched = params.labeler.recordTaskDispatch(input, params.toolUseId);
  params.dispatchMetrics?.recordDispatch(dispatched);
  log.info(
    withLabel(
      params.label,
      `» dispatching subagent: ${dispatched}` +
        (input.subagent_type ? ` (subagent_type=${input.subagent_type})` : ""),
    ),
  );
  return dispatched;
}

/** The agent's explicit MCP `report_progress` takes priority over todo tracking. */
export function cancelTodosOnProgressReport(
  todoTracker: TodoTracker | undefined,
  toolName: string,
): void {
  if (toolName.includes("report_progress") && todoTracker) {
    log.debug("» report_progress detected, disabling todo tracking");
    todoTracker.cancel();
  }
}

/** Flush the tracked todos to GitHub when the run succeeded, drop them when it did not. */
export async function settleTodoTracker(
  todoTracker: TodoTracker | undefined,
  succeeded: boolean,
): Promise<void> {
  if (succeeded) await todoTracker?.flush();
  else todoTracker?.cancel();
}

// ── stderr ─────────────────────────────────────────────────────────────────────

/** Append to a rolling tail of recent lines, dropping the oldest past the cap. */
export function pushRolling(buffer: string[], line: string, max = MAX_STDERR_LINES): void {
  buffer.push(line);
  if (buffer.length > max) buffer.shift();
}

/**
 * Look for a known provider failure (auth, quota, overload…) in a line of the
 * agent's stderr. Returns its label after logging what matched, or `undefined`.
 */
export function detectProviderError(line: string): string | undefined {
  const match = findProviderErrorMatch(line);
  if (!match) return undefined;
  log.info(`» provider error detected (${match.label}): ${match.excerpt}`);
  return match.label;
}
