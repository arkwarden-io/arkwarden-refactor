import { join } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import type { RunCostQuota } from "@arkwarden/models/costQuota";
import type { RunTokenQuota } from "@arkwarden/models/tokenQuota";
import { type AgentUsage, formatCostUsd } from "@arkwarden/models/usage";
import type { RunCallCap } from "#app/agents/callCap";
import type { RunQuotas } from "#app/agents/quotaReserve";
import type { AgentId } from "#app/external";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { gitExecAsync } from "#app/utils/gitExec";
import type { ResolvedInstructions } from "#app/utils/prompt/instructions";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";

// re-export so the existing `#app/agents/shared` importers of AgentUsage
// (postRun.ts and the test files) stay untouched now that its canonical home is
// the leaf `usage` module — which `#app/toolState` and `#app/utils/log` import
// directly, breaking the shared ⇄ toolState and shared → cli → log → shared
// import cycles. formatCostUsd is used below but no longer re-exported: every
// consumer imports it from @arkwarden/models/usage directly.
export type { AgentUsage };

// maximum number of stderr lines to keep in the rolling buffer during agent execution
export const MAX_STDERR_LINES = 20;

// ── post-run retry loop ────────────────────────────────────────────────────────

/**
 * how many times the post-run loop may resume the agent to fix a dirty tree
 * or a missing review submission before giving up.
 */
export const MAX_POST_RUN_RETRIES = 3;

/**
 * `git status --porcelain`, asynchronously: the gate server calls it from its
 * request handler, and a synchronous spawn (up to its 10 s timeout on a huge
 * repo) would stall every other request the process is serving.
 */
export async function getGitStatus(): Promise<string> {
  try {
    return await gitExecAsync(["status", "--porcelain"], { log: false, timeoutMs: 10_000 });
  } catch (err) {
    // a git failure (timeout on a huge repo, index lock held by a stray
    // agent-spawned process) is otherwise indistinguishable from a clean tree,
    // silently disabling the dirty-tree gate — surface it so a lost-work run
    // can be diagnosed.
    log.warning(`git status failed — dirty-tree gate skipped for this check: ${errorMessage(err)}`);
    return "";
  }
}

export function buildCommitPrompt(status: string): string {
  return [
    `UNCOMMITTED CHANGES — the working tree is dirty. push all changes to a pull request (new or existing). \`git status\` must be clean before you finish.`,
    "",
    "```",
    status,
    "```",
  ].join("\n");
}

interface SummaryStale {
  /** absolute path to the seeded snapshot file the agent was meant to edit. */
  filePath: string;
}

export interface PostRunIssues {
  dirtyTree?: string;
  /** populated when the rolling PR summary file is byte-identical to its
   * seed, i.e. the agent never touched it. soft gate — nudges once via a
   * resume turn but never fails the run, parallel to dirtyTree semantics. */
  summaryStale?: SummaryStale;
  /**
   * populated when the agent selected a review mode but the post-run check
   * over toolState shows neither a `create_pull_request_review` submission
   * nor a final `report_progress` write happened. derived inline from
   * `toolState.selectedMode` + `toolState.review` + `toolState.finalSummaryWritten`
   * via {@link getUnsubmittedReview} — no parallel toolState flag is stored.
   * carries the mode name so the resume prompt can reference it. a hard gate:
   * nudge via resume, hard-fail if still unsatisfied after
   * `MAX_POST_RUN_RETRIES`.
   */
  unsubmittedReview?: "Review" | "IncrementalReview" | "TerraformCodeReview";
  /**
   * populated when the workflow passed `output_schema` and the agent has not
   * called `set_output`. a soft gate: it nudges once via a resume turn and
   * never fails the run itself, because main.ts owns the terminal failure and
   * only raises it for a run that otherwise succeeded.
   */
  missingOutput?: true;
}

export function hasPostRunIssues(issues: PostRunIssues): boolean {
  return (
    issues.dirtyTree !== undefined ||
    issues.summaryStale !== undefined ||
    issues.missingOutput !== undefined ||
    issues.unsubmittedReview !== undefined
  );
}

/**
 * token/cost usage data from a single agent run.
 *
 * NOTE on semantics: `inputTokens` here is the *total* billable input for the
 * run — non-cached input + cache read + cache write — matching the per-agent
 * SDK conventions. This is what gets persisted to `WorkflowRun.inputTokens`.
 *
 * The stdout token table and markdown step summary display a different "Input"
 * column that shows only the non-cached portion (derivable as
 * `inputTokens - cacheReadTokens - cacheWriteTokens`) so humans can see the
 * cache hit ratio at a glance. Dashboards that query `WorkflowRun.inputTokens`
 * directly are seeing the full total, not the log column.
 */
interface AgentToolUseEvent {
  toolName: string;
  input: unknown;
}

/** A finished tool call with what it printed, so a shell read of the diff can be credited. */
interface AgentToolResultEvent {
  toolName: string;
  input: unknown;
  output: string;
}

/**
 * Result returned by agent execution
 */
export interface AgentResult {
  success: boolean;
  output?: string | undefined;
  error?: string | undefined;
  metadata?: Record<string, unknown>;
  usage?: AgentUsage | undefined;
  /**
   * Why the run stopped, when the harness knows something more specific than
   * "it failed".
   *
   * A TYPED field rather than a substring of `error`, because the one consumer
   * that has to branch on it — the grace resume in [[quotaReserve]] — would
   * otherwise be matching provider prose that changes without notice. Two are
   * distinguished: both are a decision we made rather than a fault. `quota` is
   * the one whose remedy (resume once inside the reserve) differs from every
   * other failure's; `call_cap` is a stop at the operator's `max_llm_calls`,
   * which gets no resume, because a turn past the cap would defeat it.
   */
  stopReason?: "quota" | "call_cap" | undefined;
}

/**
 * Env var that carries the per-run MCP bearer token to BOTH agent harnesses,
 * which reference it from their MCP client config so the on-disk/in-config form
 * holds only a placeholder, never the raw token:
 *   - Claude Code expands `${ARKWARDEN_MCP_TOKEN}` in .mcp.json headers.
 *   - opencode expands `{env:ARKWARDEN_MCP_TOKEN}` in remote-MCP headers.
 * The `_TOKEN` suffix also makes filterEnv() strip it from the MCP shell
 * sandbox. Set only on the agent/server spawn env (never process.env), so a
 * co-located dependency-install subprocess never inherits it. See
 * ToolContext.mcpServerToken and gateServer.ts for the same pattern.
 */
export const MCP_SERVER_TOKEN_ENV = "ARKWARDEN_MCP_TOKEN";

/**
 * Context passed to agent.run() and threaded through the post-run loop.
 *
 * design rule: this is the single object that flows through the harness and
 * downstream utilities by reference. derived predicates (e.g.
 * `getUnsubmittedReview`), tmpfile paths, and seed bytes live on
 * `toolState` — read them at the call site, do not duplicate them onto this
 * interface. utilities that need run state should accept `ctx` whole, not
 * destructure a narrow subset.
 */
export interface AgentRunContext {
  payload: ResolvedPayload;
  resolvedModel?: string | undefined;
  mcpServerUrl: string;
  /** per-run bearer token the agent's MCP client presents to mcpServerUrl. See
   * ToolContext.mcpServerToken — delivered to the client config out-of-band so
   * it never lands in a readable file. */
  mcpServerToken: string;
  tmpdir: string;
  /** harness-owned secret paths that agent filesystem tools must never read. */
  secretDenyPaths?: string[] | undefined;
  /**
   * canonical bare names of the state-mutating MCP tools subagents must not
   * call, derived from each tool's `mutates` flag (`subagentDeniedToolNames`).
   * Embedded into the claude/opencode subagent gate sources written at startup.
   */
  subagentDeniedTools: readonly string[];
  instructions: ResolvedInstructions;
  todoTracker?: TodoTracker | undefined;
  /**
   * mutable per-run state shared with the MCP server (by reference). post-run
   * gates read fresh values from it after each agent attempt — `summaryFilePath`,
   * `summarySeed`, `selectedMode`, `review`, `finalSummaryWritten`,
   * `hadProgressComment` are all consulted by `collectPostRunIssues`. see
   * `action/toolState.ts` for the literal-state design rule.
   */
  toolState: ToolState;
  /**
   * counts a review that reached the PR although its submission reported a failure (see
   * `adoptLandedReview`). The post-run gate calls it before it decides the run produced no
   * review; absent in a context with no GitHub client.
   */
  adoptLandedReview?: (() => Promise<void>) | undefined;
  /**
   * called synchronously when the agent subprocess is killed for inner
   * activity timeout. lets main.ts tear down shared resources (MCP HTTP
   * server) so lingering SSE reconnects don't keep the outer timer alive.
   */
  onActivityTimeout?: (() => void) | undefined;
  /**
   * called when an aborted turn actually comes back and the harness intends
   * to keep going. stands down the safety-net timer `onActivityTimeout`
   * armed, so it only ever guards the window where an abort might have been
   * IGNORED, rather than force-exiting a run mid-salvage.
   */
  onTurnRecovered?: (() => void) | undefined;
  /**
   * Aborted when the run's timer, the job deadline or the activity watchdog has ended the run
   * (the race has already rejected and the children are killed). A harness that loops must
   * not start another process, or wake from a backoff and spawn one, once it is aborted.
   */
  signal?: AbortSignal | undefined;
  /**
   * When the run's timer or the job deadline ends the run (epoch ms), or `undefined` when
   * nothing does. A harness that waits before a retry checks the wait against it: a retry
   * that would start after the run is over only spends.
   */
  runEndsAtMs?: number | undefined;
  onToolUse?: ((event: AgentToolUseEvent) => void) | undefined;
  /** called with each orchestrator tool call's output once it succeeds */
  onToolResult?: ((event: AgentToolResultEvent) => void) | undefined;
  /**
   * Per-run token ceiling (OWASP LLM10). Harnesses report their running total
   * to `observe()` as usage arrives and must stop the run when it returns true
   * — the activity watchdogs bound idleness, and a runaway loop is never idle.
   * Absent for call sites with nothing to bound (subagents, tests); use
   * `unlimitedTokenQuota()` rather than a null check when one is required.
   */
  tokenQuota?: RunTokenQuota | undefined;
  /**
   * Per-run cost ceiling in USD (OWASP LLM10, the money half). Same contract
   * as {@link tokenQuota} — harnesses report their running cost total to
   * `observe()` and must stop the run when it returns true. Tokens bound
   * volume; this bounds spend, which tokens proxy poorly across models with
   * ~10× price spreads. Absent for call sites with nothing to bound.
   */
  costQuota?: RunCostQuota | undefined;
  /**
   * Per-run cap on model calls (`max_llm_calls`). Harnesses count a call in their
   * `afterModel` hook and stop the run when the cap is reached. Absent means no
   * cap, which is the default. Unlike the quotas it has no grace turn: a turn past
   * the cap would be the overdraft the cap exists to prevent.
   */
  callCap?: RunCallCap | undefined;
  /**
   * The run's quotas and the ceilings they were carved from, for the one grace
   * turn a harness may run after {@link tokenQuota} / {@link costQuota} trip —
   * see [[quotaReserve]]. The grace quotas are built from this when the turn is
   * about to start (`buildGraceQuotas`), because they are sized at what
   * the run has LEFT, which only the spent total can say. Present only when a
   * reserve was actually carved out; a harness with no grace path ignores it.
   */
  graceReserve?: RunQuotas | undefined;
  /**
   * ArkWarden API JWT scoped to this run. agents only need this when they
   * have to write state back to ArkWarden mid-run (today: opencode.ts uses
   * it to seed the post-hook's writeback envelope for Codex auth refresh).
   * empty string when the run wasn't context-resolved (e.g. local dry-runs).
   */
  apiToken: string;
}

export interface Agent {
  name: AgentId;
  install: (token?: string) => Promise<string>;
  run: (ctx: AgentRunContext) => Promise<AgentResult>;
}

export const agent = (input: Agent): Agent => {
  return {
    ...input,
    run: async (ctx: AgentRunContext): Promise<AgentResult> => {
      log.debug(() => `» payload: ${JSON.stringify(ctx.payload, null, 2)}`);
      return input.run(ctx);
    },
  };
};

/**
 * Redirect the sub-agent's HOME / XDG config into the run tmpdir so it never
 * reads or writes the runner's real home. Both harnesses build this identically
 * (then `mkdir` under `XDG_CONFIG_HOME` for their provider config).
 */
export function agentHomeEnv(tmpdir: string): {
  HOME: string;
  XDG_CONFIG_HOME: string;
} {
  return { HOME: tmpdir, XDG_CONFIG_HOME: join(tmpdir, ".config") };
}

/**
 * The base spawn env every harness starts from: the process env, the tmpdir
 * HOME/XDG redirect, and `PWD` pinned to the repo dir.
 *
 * PWD is load-bearing: opencode (≥1.14) resolves the session `directory` from
 * `process.env.PWD`, and claude-code (2.1.x) registers `PWD` as a "session"
 * additional working dir when it differs from `process.cwd()` — so inheriting
 * the harness's own PWD via `...process.env` would add the wrong dir to the
 * agent's allowed working set under `pnpm runtest`/`dev:run`. Providers spread
 * this and layer their own keys (config content, credentials) on top.
 */
export function baseAgentEnv(
  homeEnv: { HOME: string; XDG_CONFIG_HOME: string },
  repoDir: string,
): NodeJS.ProcessEnv {
  // env-direct: the agent child inherits the whole runner environment on purpose
  return { ...process.env, ...homeEnv, PWD: repoDir };
}

/**
 * Normalize a run's raw token/cost components into an {@link AgentUsage}, or
 * `undefined` when the run produced nothing billable. The single home for the
 * convention both harnesses previously re-implemented in their `buildUsage`:
 *   - total `inputTokens` = non-cached input + cache read + cache write
 *   - a zero cache / cost field collapses to `undefined` (symmetry with
 *     {@link mergeAgentUsage})
 *   - all-zero input/output/cost → `undefined` (no empty usage rows)
 */
export function buildAgentUsage(parts: {
  agent: string;
  /** non-cached input tokens sent this run. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}): AgentUsage | undefined {
  const inputTokens = parts.input + parts.cacheRead + parts.cacheWrite;
  if (inputTokens <= 0 && parts.output <= 0 && parts.costUsd <= 0) return undefined;
  return {
    agent: parts.agent,
    inputTokens,
    outputTokens: parts.output,
    cacheReadTokens: parts.cacheRead > 0 ? parts.cacheRead : undefined,
    cacheWriteTokens: parts.cacheWrite > 0 ? parts.cacheWrite : undefined,
    costUsd: parts.costUsd > 0 ? parts.costUsd : undefined,
  };
}

/**
 * merge two AgentUsage snapshots into one running total.
 *
 * both agent harnesses invoke their runner multiple times per `run()` when the
 * post-run retry loop kicks in (MAX_POST_RUN_RETRIES). each invocation
 * produces its own AgentUsage; we sum them so downstream callers (usage
 * summary, WorkflowRun persistence) see the whole session — not just the
 * final retry's slice.
 *
 * returns `undefined` when both sides are empty so callers can short-circuit
 * without a special case. zero-valued cache / cost fields are dropped to
 * `undefined` for symmetry with each harness's `buildUsage`.
 */
export function mergeAgentUsage(
  a: AgentUsage | undefined,
  b: AgentUsage | undefined,
): AgentUsage | undefined {
  // always return a fresh object — callers treat AgentUsage as immutable, and
  // returning `a` / `b` directly would leak that invariant to future callers
  if (!a && !b) return undefined;
  if (!a) return { ...(b as AgentUsage) };
  if (!b) return { ...a };
  const cacheRead = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  const cacheWrite = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  const cost = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  return {
    agent: a.agent,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: cacheRead > 0 ? cacheRead : undefined,
    cacheWriteTokens: cacheWrite > 0 ? cacheWrite : undefined,
    costUsd: cost > 0 ? cost : undefined,
  };
}

/**
 * unified per-run token table used by every agent harness.
 *
 * columns are kept stable across agents and models so downstream log parsers
 * (cost dashboards, log scrapers) only have to understand one format:
 *
 *   Input       non-cached input tokens sent this run
 *   Cache Read  input tokens served from prompt cache (Anthropic, etc.)
 *   Cache Write input tokens written to prompt cache this run
 *   Output      assistant output tokens
 *   Total       sum of the four columns — the real billable quantity
 *   Cost ($)    USD cost reported by the provider (only rendered when known)
 *
 * models that don't report prompt caching leave Cache Read / Write at 0.
 * OpenCode emits per-step `part.cost` sourced from models.dev (works across
 * Anthropic, OpenAI, Google, xAI, DeepSeek, Moonshot, OpenRouter, etc.);
 * Claude CLI emits `total_cost_usd` on its final `result` event. pass the
 * accumulated value via `costUsd` to render the Cost column.
 */
export function logTokenTable(t: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd?: number | undefined;
}): void {
  const total = t.input + t.cacheRead + t.cacheWrite + t.output;
  // narrow costUsd to a concrete number so the render path doesn't need a cast
  const costUsd = typeof t.costUsd === "number" && t.costUsd > 0 ? t.costUsd : undefined;

  const headerRow: Array<{ data: string; header: true }> = [
    { data: "Input", header: true },
    { data: "Cache Read", header: true },
    { data: "Cache Write", header: true },
    { data: "Output", header: true },
    { data: "Total", header: true },
  ];
  const dataRow: string[] = [
    String(t.input),
    String(t.cacheRead),
    String(t.cacheWrite),
    String(t.output),
    String(total),
  ];

  if (costUsd !== undefined) {
    headerRow.push({ data: "Cost ($)", header: true });
    dataRow.push(formatCostUsd(costUsd));
  }

  log.table([headerRow, dataRow]);
}
