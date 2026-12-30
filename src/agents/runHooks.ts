/**
 * One lifecycle both harnesses report into.
 *
 * The Claude harness reads a stream-json feed from a subprocess and gates tool
 * calls in a PreToolUse hook script; the opencode harness reads SDK events and
 * gates in a `tool.execute.before` plugin. The runtimes could hardly be more
 * different, but the run-level concerns are the same: refuse a tool call that
 * is not allowed, charge what a model call used against the run's quotas, and
 * stop the run when a limit is reached. Those are written once, against the
 * events below, and each harness only turns what its runtime emits into them.
 * The shape follows the plugin lifecycle of Google's adk-js (`BasePlugin`), as
 * a pattern only.
 *
 * Which hook runs where is not a choice. `beforeTool` must run inside the
 * runtime's own process — the hook script, the plugin — because that is the
 * only place a tool call can still be refused, so it is implemented as plain
 * JavaScript source both scripts embed (see gateCore.ts). The rest run in the
 * engine process, where the stream is read ({@link EngineRunHooks}).
 *
 * Emitted today: `beforeTool` by both gate scripts; `afterModel` by both
 * harnesses. `beforeModel`, `afterTool` and `onError` are part of the contract
 * for a runtime that can report them, and no harness emits them yet: neither
 * runtime has a pre-call signal worth acting on, and nothing yet needs a tool
 * result or an error as a hook rather than as a return value.
 */
import type { RunCostQuota } from "@arkwarden/models/costQuota";
import type { RunTokenQuota } from "@arkwarden/models/tokenQuota";
import { CallCapExceededError, type RunCallCap } from "#app/agents/callCap";
import { observeCostQuota, observeTokenQuota } from "#app/agents/harness";
import type { TokenUsage } from "#app/agents/quotaTokens";
import { log } from "#app/utils/cli";

// ── gate decisions ─────────────────────────────────────────────────────────────

/**
 * What the pre-tool gate says about one tool call.
 *
 *  - `allow`: let it run.
 *  - `deny`: refuse it; `reason` is what the agent is told.
 *  - `confirm`: it may run if someone approves it. A CI run has no one to ask,
 *    so {@link settleGateDecision} resolves it to a deny that says approval is
 *    needed. No rule returns it yet; it exists so a rule that wants a person
 *    can say so, and so approvals relayed through a PR comment or the Cloud can
 *    be added by changing the one place a confirm is resolved.
 */
export type GateDecision =
  { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "confirm"; reason: string };

/** A decision with nothing left to ask: the call goes ahead, or it is refused with `message`. */
export type SettledGate = { allow: true } | { allow: false; message: string };

/**
 * The tool call a gate decides on, in the runtime-neutral shape both adapters
 * produce. The adapters classify (a runtime's native names and argument shapes
 * differ); the rules never see a runtime.
 */
export interface BeforeToolEvent {
  /**
   * What the call is. `bash` and `websearch` are refused outright (only opencode
   * reports them: Claude's equivalents are denied by permission rules); `webfetch`
   * is checked by host; `write` by the write policy; `read` (opencode's native file tools)
   * by where its path really leads; anything else is `tool`.
   */
  kind: "bash" | "webfetch" | "websearch" | "write" | "read" | "tool";
  /** The runtime's own tool name, as the agent used it (`Write`, `write`, `websearch`). */
  tool: string;
  /** The tool name without the runtime's prefix for ArkWarden's MCP tools. */
  bareTool: string;
  /** The call comes from a subagent rather than the orchestrator. */
  isSubagent: boolean;
  /** `webfetch`: the URL the agent asked for. */
  url?: string | undefined;
  /** `read`: every path the call names. */
  readPaths?: readonly string[] | undefined;
  /** `write`: every path the call would write. Empty when none could be read. */
  writePaths: readonly string[];
  /** `write`: the call carries a patch whose target paths could not be parsed. */
  unparsedPatch?: boolean | undefined;
  /** `tool`: the call's arguments, as the runtime passed them. */
  input?: unknown;
}

// ── model and tool events ──────────────────────────────────────────────────────

interface BeforeModelEvent {
  /** the run label the log lines carry. */
  label: string;
  /** which session's call it is: `orchestrator` or the subagent's label. */
  session: string;
}

export interface AfterModelEvent {
  /** the run label the log lines carry. */
  label: string;
  /**
   * The quota accumulator key. The quotas charge only the increase under a key,
   * so it must be stable for the life of one running total and distinct per
   * invocation: a retry that reused it would be charged nothing until it passed
   * the attempt before.
   */
  source: string;
  /** The runtime's id for the call, when it has one, so a repeated report counts once. */
  callId?: string | undefined;
  /** the running token total under {@link source} (not this call's delta). */
  usage: TokenUsage;
  /** the running cost under {@link source}, in the figure the cost quota guards. */
  costUsd: number;
  /**
   * `true` when `usage` and `costUsd` are the runtime's authoritative total for
   * the spawn (Claude's terminal `result` event), replacing the running
   * accumulation. It settles the books and is not a model call.
   */
  settles?: boolean | undefined;
}

interface AfterToolEvent {
  label: string;
  tool: string;
  isError: boolean;
  output: string;
}

interface RunErrorEvent {
  label: string;
  error: Error;
}

/** The lifecycle. See the module comment for who emits what. */
export interface RunHooks {
  beforeModel?: (event: BeforeModelEvent) => void;
  afterModel?: (event: AfterModelEvent) => void;
  beforeTool: (event: BeforeToolEvent) => GateDecision;
  afterTool?: (event: AfterToolEvent) => void;
  onError?: (event: RunErrorEvent) => void;
}

/** The hooks that run in the engine process, where the stream is read. */
export type EngineRunHooks = Omit<RunHooks, "beforeTool">;

// ── resolving a decision ───────────────────────────────────────────────────────

/**
 * The one place a `confirm` becomes something a runtime can act on. CI has no
 * one to approve, so it is a deny whose reason says approval is needed. A way to
 * ask (a PR comment, the Cloud) replaces this and nothing else.
 *
 * The generated gate scripts run without the engine, so gateCore.ts embeds this
 * function's own source in them (the way the write-policy helpers embed
 * `globToRegex`): one definition, used in both places. That is why it must stay
 * self-contained: no imports, no helpers, nothing from outside its body.
 */
export function settleGateDecision(decision: GateDecision): SettledGate {
  switch (decision.kind) {
    case "allow":
      return { allow: true };
    case "deny":
      return { allow: false, message: decision.reason };
    case "confirm":
      return {
        allow: false,
        message: `approval is needed and this run has no one to give it: ${decision.reason}`,
      };
    default:
      // a gate that returns something else is a bug; refuse rather than allow
      return { allow: false, message: "the gate returned a decision it does not understand" };
  }
}

// ── metering ───────────────────────────────────────────────────────────────────

/**
 * What the run's `afterModel` does, for both harnesses: charge the token and
 * cost quotas with the running totals, then count the call against the call
 * cap, and `stop` the run with the error that says why when one is reached.
 *
 * The first limit reached stops the run, and nothing is charged after a stop.
 * `isStopped` lets the harness say the run was already stopped for another
 * reason (Claude: its abort controller fired for a lost tool server).
 */
export function createMeteringHooks(params: {
  tokenQuota: RunTokenQuota | undefined;
  costQuota: RunCostQuota | undefined;
  callCap: RunCallCap | undefined;
  stop: (reason: Error) => void;
  isStopped?: () => boolean;
}): Required<Pick<EngineRunHooks, "afterModel">> {
  let stopped = false;
  const isStopped = () => stopped || params.isStopped?.() === true;
  const stop = (reason: Error) => {
    stopped = true;
    params.stop(reason);
  };
  return {
    afterModel(event) {
      if (isStopped()) return;
      observeTokenQuota({
        quota: params.tokenQuota,
        source: event.source,
        usage: event.usage,
        label: event.label,
        stop,
      });
      if (isStopped()) return;
      observeCostQuota({
        quota: params.costQuota,
        source: event.source,
        costUsd: event.costUsd,
        label: event.label,
        stop,
      });
      if (isStopped() || event.settles) return;
      const cap = params.callCap;
      if (!cap?.observe(event.callId)) return;
      log.info(`» ${event.label}: ${cap.gap()}`);
      stop(new CallCapExceededError(cap.gap()));
    },
  };
}
