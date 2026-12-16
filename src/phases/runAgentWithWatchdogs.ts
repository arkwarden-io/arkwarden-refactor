import {
  recordDiffReadFromToolResult,
  recordDiffReadFromToolUse,
} from "@arkwarden/ci/diffCoverage";
import { errorMessage } from "@arkwarden/core/errors";
import {
  createCostQuota,
  RUN_COST_QUOTA_INPUT,
  resolveRunCostQuota,
} from "@arkwarden/models/costQuota";
import {
  createTokenQuota,
  RUN_TOKEN_QUOTA_INPUT,
  resolveRunTokenQuota,
} from "@arkwarden/models/tokenQuota";
import { onExitSignal } from "@arkwarden/sandbox/exitHandler";
import { resolveRunCallCap } from "#app/agents/callCap";
import { buildRunQuotas, hasGraceReserve } from "#app/agents/quotaReserve";
import type { Agent, AgentResult } from "#app/agents/shared";
import { reportProgress } from "#app/mcp/comment";
import { adoptLandedReview } from "#app/mcp/review";
import type { ToolContext } from "#app/mcp/server";
import type { ToolState } from "#app/toolState";
import { raceAgentRun, runBudgetMs } from "#app/utils/agent/agentRace";
import { ARKWARDEN_DATA_DIR } from "#app/utils/agent/codexHome";
import type { VertexCredentials } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";
import {
  type ActivityTimeout,
  AGENT_ACTIVITY_TIMEOUT_MS,
  createProcessOutputActivityTimeout,
  DEFAULT_ACTIVITY_CHECK_INTERVAL_MS,
} from "#app/utils/cloud/activity";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { runnerEnv } from "#app/utils/processEnv";
import type { ResolvedInstructions } from "#app/utils/prompt/instructions";
import { createTodoTracker } from "#app/utils/prompt/todoTracking";
import { count } from "#app/utils/prose";
import {
  type JobDeadlineSource,
  jobEndsAtMs,
  remainingUntil,
  resolveJobDeadline,
} from "#app/utils/run/jobDeadline";

/**
 * Phase 4 of the run — spawn the agent and hold it inside four independent bounds:
 * a token quota, a cost quota, an inner per-turn activity watchdog with its
 * deferred safety net, and an outer wall-clock timeout (the run timer, or the
 * job's own `timeout-minutes` less a reserve to report, whichever ends first).
 *
 * The MCP server is an `await using` disposable held by `main()`, so this phase
 * takes a {@link RunAgentParams.stopToolPlane} callback rather than the server
 * itself — holding the disposable would dispose it on return.
 */

/**
 * Everything `main()` must tear down that this phase creates, written as soon as
 * each exists so the catch/finally can reach it on every path — including a throw
 * out of this phase, which a return value cannot survive.
 */
export type RunTeardownHandles = {
  activityTimeout: ActivityTimeout | null;
  safetyNetTimer: NodeJS.Timeout | undefined;
  todoTracker: ReturnType<typeof createTodoTracker> | undefined;
};

export type RunAgentParams = {
  agent: Agent;
  payload: ResolvedPayload;
  toolContext: ToolContext;
  toolState: ToolState;
  instructions: ResolvedInstructions;
  resolvedModel: string | undefined;
  mcpServerUrl: string;
  mcpServerToken: string;
  tmpdir: string;
  subagentDeniedTools: string[];
  vertexCredentials: VertexCredentials | undefined;
  apiToken: string;
  /** Idempotent stop for the MCP HTTP server. Called only if the safety net elapses. */
  stopToolPlane: () => Promise<void>;
  /** Reads a live boolean — `main()` flips this the moment it enters its catch. */
  isProgressDisabled: () => boolean;
  /** See {@link RunTeardownHandles}. Mutated, deliberately. */
  handles: RunTeardownHandles;
};

export type AgentOutcome = {
  result: AgentResult;
};

const JOB_START_SOURCE: Record<JobDeadlineSource, string> = {
  "runner-process": "the runner process",
  "jobs-api": "the jobs API",
  "this-step": "the start of this step, so earlier steps are not counted",
};

/**
 * How long the job lets this run go on, or `undefined` when that cannot be worked out. GitHub
 * cancels a job at its `timeout-minutes` and posts nothing, so the run ends itself ahead of
 * that. Never throws: this is an extra bound, and a failure to find it leaves the run timer.
 */
async function findJobDeadline(
  toolContext: ToolContext,
  toolState: ToolState,
): Promise<{ remainingMs: number; timeoutMinutes: number } | undefined> {
  try {
    const deadline = await resolveJobDeadline({ env: runnerEnv, octokit: toolContext.octokit });
    if (!deadline) return undefined;
    toolState.jobEndsAtMs = jobEndsAtMs(deadline);
    const remainingMs = remainingUntil(deadline, Date.now());
    const minutesIn = Math.round((Date.now() - deadline.startedAtMs) / 60_000);
    log.info(
      `» job timeout-minutes is ${deadline.timeoutMinutes}, ${minutesIn} min used (counted from ${JOB_START_SOURCE[deadline.startedFrom]}): ` +
        `the run stops within ${Math.round(remainingMs / 60_000)} min at the latest, with time left to report`,
    );
    return { remainingMs, timeoutMinutes: deadline.timeoutMinutes };
  } catch (err) {
    log.debug(`job deadline not resolved: ${errorMessage(err)}`);
    return undefined;
  }
}

export async function runAgentWithWatchdogs(params: RunAgentParams): Promise<AgentOutcome> {
  const { toolContext, toolState, handles } = params;

  // LLM10 — bound the run in TOKENS and in COST as well as in time. The
  // watchdogs below bound idleness; a remediation loop that cannot converge
  // streams the whole way and never trips them, and on a self-hosted run no
  // Cloud meter sees it. Tokens bound volume; the cost ceiling bounds money —
  // across models the same token count spans ~10× in spend.
  // The ceilings the operator set, with a small slice held back so a run that
  // exhausts its budget can still post what it already found. The reserve is
  // carved OUT of the ceiling, never added to it — see [[quotaReserve]].
  //
  // ONLY ON A HARNESS THAT CAN SPEND IT. The grace turn resumes by spawning a
  // fresh `--resume` process, which only the Claude harness does; OpenCode's
  // quota stop aborts its run-scoped controller and leaves no session to
  // prompt. Reserving on a harness that can never use the reserve would shrink
  // that run's working budget for nothing.
  const graceCapable = params.agent.name === "claude";
  const quotas = buildRunQuotas(
    resolveRunTokenQuota(params.payload.maxRunTokens),
    resolveRunCostQuota(params.payload.maxRunCostUsd),
  );
  const reserved = graceCapable && hasGraceReserve(quotas);
  const tokenQuota = reserved ? quotas.token : createTokenQuota(quotas.tokenLimit.full);
  const costQuota = reserved ? quotas.cost : createCostQuota(quotas.costLimit.full);
  log.info(
    quotas.tokenLimit.full > 0
      ? `» run token quota: ${quotas.tokenLimit.full.toLocaleString("en-GB")} tokens` +
          (reserved
            ? ` (${tokenQuota.limit.toLocaleString("en-GB")} for the run, the rest reserved to deliver findings if it runs out)`
            : "") +
          "; a token read from the prompt cache counts as a tenth"
      : `» run token quota: disabled (${RUN_TOKEN_QUOTA_INPUT}: 0)`,
  );
  log.info(
    quotas.costLimit.full > 0
      ? `» run cost quota: $${quotas.costLimit.full.toFixed(2)}` +
          (reserved
            ? ` ($${costQuota.limit.toFixed(2)} for the run, the rest reserved to deliver findings if it runs out)`
            : "")
      : `» run cost quota: disabled (${RUN_COST_QUOTA_INPUT}: 0)`,
  );
  // The count half of the same bound, opt-in: no input, no cap, no log line. No grace
  // reserve either — a turn past the cap would be the overdraft the cap exists to prevent.
  const callCap = resolveRunCallCap(params.payload.maxLlmCalls);
  if (callCap) log.info(`» run model-call cap: ${callCap.limit.toLocaleString("en-GB")} calls`);

  const jobDeadline = await findJobDeadline(toolContext, toolState);

  // run agent, optionally with timeout enforcement
  const activityTimeout = createProcessOutputActivityTimeout({
    timeoutMs: AGENT_ACTIVITY_TIMEOUT_MS,
    checkIntervalMs: DEFAULT_ACTIVITY_CHECK_INTERVAL_MS,
  });
  activityTimeout.promise.catch(() => {}); // prevent unhandled rejection if agent wins race
  handles.activityTimeout = activityTimeout;

  const todoTracker = createTodoTracker(async (body) => {
    if (params.isProgressDisabled()) return;
    try {
      // liveProgress: this is the auto-rendered checklist, not a deliberate
      // final answer — must not flip wasUpdated / lastProgressBody (see #868).
      await reportProgress(toolContext, { body, liveProgress: true });
    } catch (err) {
      log.debug(`progress update failed: ${err}`);
    }
  });
  toolState.todoTracker = todoTracker;
  handles.todoTracker = todoTracker;

  // on cancellation, stop scheduling new tracker writes immediately. without this, a
  // debounced write queued just before SIGTERM could land at GitHub *after* the
  // workflow_run.completed webhook has already replaced the comment with the
  // "This run was cancelled" body, clobbering it back to the task list. we can't
  // await in-flight writes (the process is exiting), but cancelling the timer
  // shrinks the race window.
  onExitSignal(() => {
    todoTracker.cancel();
  });

  // when the agent is killed for inner activity timeout, start a short
  // safety-net timer — if the agent promise hasn't resolved within 5min
  // after the inner kill, stop the MCP HTTP server (so mcp-proxy's SSE
  // reconnect attempts don't keep the outer activity timer alive) and
  // force-reject the outer timer so the run can exit.
  //
  // Both used to happen the instant the watchdog fired, and that is what
  // made the salvage in `agents/opencode.ts` impossible: the re-prompt
  // landed on a DEAD MCP server, so the agent could not call any tool and
  // the "recovery" produced a confidently toolless turn. Deferring costs
  // nothing — `forceReject` ends the run directly, so it never depended on
  // the teardown — and `onTurnRecovered` cancels the whole thing the moment
  // a turn actually comes back.
  let innerTimeoutFired = false;
  const onInnerActivityTimeout = () => {
    if (innerTimeoutFired) return;
    innerTimeoutFired = true;
    log.info("» inner activity timeout fired — starting 5min safety-net timer");
    handles.safetyNetTimer = setTimeout(
      () => {
        // fire and forget — the server's dispose is idempotent so the
        // `await using` cleanup at block exit is still safe.
        params.stopToolPlane().catch((err) => {
          log.debug(`mcp server stop after inner kill failed: ${errorMessage(err)}`);
        });
        activityTimeout.forceReject(
          "agent still pending 5min after inner activity kill — forcing exit",
        );
      },
      5 * 60 * 1000,
    );
    handles.safetyNetTimer.unref?.();
  };

  // the aborted turn came back, so the harness is salvaging rather than
  // dying. the net exists only to catch an abort the agent IGNORED; leaving
  // it armed would force-exit a run that is legitimately working again.
  // re-arming is safe because the watchdog fires per turn.
  const onTurnRecovered = () => {
    if (!innerTimeoutFired) return;
    innerTimeoutFired = false;
    if (handles.safetyNetTimer) clearTimeout(handles.safetyNetTimer);
    handles.safetyNetTimer = undefined;
    // the one observable for this handshake, and the counterpart to the
    // `log.info` above. only reachable on a run that already stalled, so it
    // costs nothing on a healthy one — and without it a log shows the net
    // armed and then nothing, leaving "stood down" indistinguishable from
    // "still counting, the run just ended".
    log.info("» inner activity safety net stood down — turn recovered");
  };

  // Aborted once the race below rejects: the stranded agent must not spawn another process.
  const runEnded = new AbortController();

  const budgetMs = runBudgetMs(params.payload.timeout, jobDeadline);
  const agentPromise = params.agent.run({
    signal: runEnded.signal,
    runEndsAtMs: Number.isFinite(budgetMs) ? Date.now() + budgetMs : undefined,
    payload: params.payload,
    resolvedModel: params.resolvedModel,
    mcpServerUrl: params.mcpServerUrl,
    mcpServerToken: params.mcpServerToken,
    tmpdir: params.tmpdir,
    // ARKWARDEN_DATA_DIR (/var/lib/arkwarden) holds codex auth.json + any
    // future arkwarden-managed on-disk secrets. bash via MCP tmpfs-overlays
    // it; agent native FS tools deny it via the same secretDenyPaths plumbing
    // used for vertex creds. see FS_MOUNTS in `@arkwarden/sandbox/runner`.
    secretDenyPaths: [
      ARKWARDEN_DATA_DIR,
      ...(params.vertexCredentials ? [params.vertexCredentials.secretDir] : []),
    ],
    subagentDeniedTools: params.subagentDeniedTools,
    instructions: params.instructions,
    todoTracker,
    toolState,
    adoptLandedReview: () => adoptLandedReview(params.toolContext),
    apiToken: params.apiToken,
    onActivityTimeout: onInnerActivityTimeout,
    onTurnRecovered,
    tokenQuota,
    costQuota,
    callCap,
    graceReserve: reserved ? quotas : undefined,
    onToolUse: (event) => {
      const wasTracked = recordDiffReadFromToolUse({
        state: toolState.diffCoverage,
        toolName: event.toolName,
        input: event.input,
        cwd: process.cwd(),
      });
      if (!wasTracked) return;
      const trackedRanges = toolState.diffCoverage?.coveredRanges ?? [];
      log.debug(
        `» diff coverage tracked from tool ${event.toolName} (${count(trackedRanges.length, "merged range")})`,
      );
    },
    // a shell call has no offset/limit to trust, so it is credited from what it printed
    onToolResult: (event) => {
      const wasTracked = recordDiffReadFromToolResult({
        state: toolState.diffCoverage,
        toolName: event.toolName,
        input: event.input,
        output: event.output,
        cwd: process.cwd(),
      });
      if (!wasTracked) return;
      const trackedRanges = toolState.diffCoverage?.coveredRanges ?? [];
      log.debug(
        `» diff coverage tracked from ${event.toolName} output (${count(trackedRanges.length, "merged range")})`,
      );
    },
  });

  // Timeout enforcement: 1h by default, overridable from the prompt with
  // `--timeout=2h` (any duration string) or disabled entirely with
  // `--notimeout`. The activity watchdog bounds idleness either way, and the
  // stranded-promise handling that keeps a lost race from killing the process
  // mid-cleanup lives with the race itself.
  let result: AgentResult;
  try {
    result = await raceAgentRun({
      agentPromise,
      activityTimeout,
      timeout: params.payload.timeout,
      jobDeadline,
    });
  } catch (error) {
    runEnded.abort();
    throw error;
  }

  return { result };
}
