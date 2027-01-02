import { errorMessage } from "@arkwarden/core/errors";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { FastMCP, Tool } from "fastmcp";
import { isGeminiRouted, sanitizeToolForGemini } from "#app/mcp/geminiSanitizer";
import { withObjectProperties } from "#app/mcp/objectSchema";
import { assertNoOutsiderText } from "#app/mcp/outsiderGuard";
import type { ElicitationHost } from "#app/mcp/pushConfirmation";
import type { ToolContext } from "#app/mcp/server";
import type { ToolState } from "#app/toolState";
import { formatJsonValue, log } from "#app/utils/cli";
import { logReasonOf } from "#app/utils/refusal";
import { startSpan, telemetryEnabled } from "#app/utils/telemetry";
import { toonEncode } from "#app/utils/toon";
import { transcriptNamed } from "#app/utils/transcriptDetail";

/**
 * A FastMCP tool augmented with arkwarden's `mutates` flag: `true` marks a
 * state-changing tool (working tree, remote, GitHub state, run state, fs/process)
 * that subagents must not call. The subagent deny list is derived from this flag
 * at runtime (see `subagentDeniedToolNames`) rather than a hand-maintained list,
 * so a new mutating tool is gated the moment it's tagged — no separate list to
 * drift out of sync.
 */
export type ArkwardenTool = Tool<any, any> & { mutates?: boolean; reach?: WriteReach };

/**
 * How far a mutating tool reaches, declared on every tool that sets `mutates`
 * (the `tool()` helper rejects a mutating tool without one, so a new write tool
 * cannot be added unclassified):
 *
 * - `local`: the checkout, the run's own files or run state; nothing leaves the machine.
 * - `git`: a push-side tool. It refuses itself through `assertRemoteWriteAllowed`.
 * - `github`: writes to GitHub (REST or GraphQL) or to a public URL. `addTools`
 *   refuses it once the run has read text from somebody without write access
 *   (`toolState.untrustedTextReason`), whatever the tool's own checks say.
 * - `github-exempt`: writes to GitHub but stays allowed after such a read, because
 *   it is the run's own output channel or an engine mechanism, not something the
 *   text can use to reach further. Each use is explained at the tool.
 */
export type WriteReach = "local" | "git" | "github" | "github-exempt";

/**
 * The modes that need a given tool, for the tools worth withholding from the
 * ones that don't. Absent from this map = advertised on every run, which is the
 * safe default and what every tool did before: only a tool listed here can ever
 * be withheld, so a mis-entry can under-advertise but never silently break a
 * mode that was relying on an untagged tool.
 *
 * Why withhold anything: the advertised tool block is re-sent as context on every
 * turn, and the full surface measures ~24.6k tokens across 72 tools. A pinned
 * `Plan` run needs 17 of them. That is both money on a metered plan and a
 * double-digit percentage of the context window spent before any work starts,
 * and selection accuracy falls as the list grows.
 *
 * The entries are derived from the mode prompts — a mode names the tools it
 * expects an agent to call — and `modeToolCoverage.test.ts` re-derives that
 * mapping from the prompts and fails if any mode would lose a tool it names.
 * So this map cannot drift out of sync with the prompts in the direction that
 * breaks a run.
 */
export const MODE_SCOPED_TOOLS: Readonly<Record<string, readonly string[]>> = {
  // compliance / evidence emitters
  // RemediateAndRefactor never names it in its prompt, but a pinned
  // `refactor_source: third-party` adoption can only clear the refactor push
  // gate through it (`proposed_unproven` / `reviewed_plan`).
  terraform_emit_evidence: [
    "ComplianceAudit",
    "ModernizeDeprecated",
    "Refactor",
    "RemediateAndRefactor",
    "UpdateDependencies",
  ],
  terraform_emit_vex: ["ComplianceAudit"],
  terraform_emit_oscal: ["ComplianceAudit"],
  terraform_emit_sarif: ["Assess", "Remediate"],
  terraform_emit_cost: ["CostOptimization"],
  terraform_compliance_crosswalk: ["ComplianceAudit", "Remediate"],
  terraform_standards_report: ["Assess"],
  // refactor / module surgery
  module_extraction_candidates: ["Refactor", "RemediateAndRefactor"],
  terraform_consolidation_candidates: ["Refactor"],
  terraform_normalization_candidates: ["Refactor", "RemediateAndRefactor"],
  terraform_equivalence_check: [
    "ModernizeDeprecated",
    "Refactor",
    "RemediateAndRefactor",
    "UpdateDependencies",
  ],
  terraform_fold_for_each: ["Refactor"],
  terraform_generate_moved: ["ModernizeDeprecated", "Refactor", "RemediateAndRefactor"],
  terraform_module_docs: ["Refactor", "RemediateAndRefactor"],
  // finding intake + the remediation-PR fleet
  ingest_external_findings: ["Remediate"],
  read_findings: ["Remediate"],
  list_remediation_prs: ["Remediate", "RefreshRemediation"],
  close_pull_request: ["Remediate", "RefreshRemediation"],
  upsert_remediation_dashboard: ["Remediate", "RefreshRemediation"],
  // single-mode specialists
  detect_plan_drift: ["DriftDetect"],
  terraform_change_summary: ["SummarizePr"],
  review_scan_delta: ["TerraformCodeReview"],
};

/**
 * The review modes: they read someone else's pull request and answer with a
 * review, and must never write to that branch, the PR or the repo.
 */
export const REVIEW_MODES: ReadonlySet<string> = new Set([
  "Review",
  "IncrementalReview",
  "TerraformCodeReview",
]);

/**
 * The write tools a pinned review mode is never offered. The git tools also
 * refuse at call time in any read-only mode (an agent-selected mode is only
 * known once `select_mode` runs), but a refusal still hands prompt-injected PR
 * content a tool to reach for; a tool that is not advertised cannot be called.
 */
export const REVIEW_WITHHELD_TOOLS: ReadonlySet<string> = new Set([
  "push_branch",
  "push_tags",
  "delete_branch",
  "create_pull_request",
  "update_pull_request_body",
  "create_issue",
]);

/**
 * Filter an advertised tool set down to one pinned mode.
 *
 * `mode` is the canonical name from `payload.mode` (a CI-only pin), or undefined
 * when the run lets the agent choose with `select_mode` — in which case nothing
 * can be withheld, because the choice has not been made yet, and the full set is
 * returned unchanged.
 */
export function toolsForMode<T extends { name: string }>(
  tools: readonly T[],
  mode: string | undefined,
): T[] {
  if (!mode) return [...tools];
  const review = REVIEW_MODES.has(mode);
  return tools.filter((t) => {
    if (review && REVIEW_WITHHELD_TOOLS.has(t.name)) return false;
    const needed = MODE_SCOPED_TOOLS[t.name];
    return !needed || needed.includes(mode);
  });
}

export const tool = <const params>(
  toolDef: Tool<any, StandardSchemaV1<params>> &
    ({ mutates: true; reach: WriteReach } | { mutates?: false; reach?: never }),
): Tool<any, StandardSchemaV1<params>> & { mutates?: boolean; reach?: WriteReach } => toolDef;

export interface ToolResult {
  content: {
    type: "text";
    text: string;
  }[];
  isError?: boolean;
}

/**
 * Structured tool-outcome envelope ("Structured tool errors"). Every tool
 * that can be unavailable, skipped, or degrade green returns the SAME shape so a
 * caller (the agent, or a downstream parser) can branch deterministically:
 *   - success: `{ ok: true, … }`
 *   - skip / unavailable / soft failure: `{ ok: false, code, detail }`
 * where `code` is a stable machine token (snake_case) and `detail` a human
 * sentence. The newer tools (terraform_roots / terraform_module_interface /
 * terraform_provider_schema / policy_check) emit this natively; the older
 * degrade-green tools historically returned `{ ran|found: false,
 * skipped_reason|reason }`. Those keep their legacy aliases ALONGSIDE the new
 * fields (the call site spreads `toolSkip(...)` into its existing object) so
 * prompt + test contracts keep working while the surface converges — additive,
 * never breaking.
 */
export type ToolOk<T extends Record<string, any>> = T & { ok: true };

/** wrap a success payload with `ok: true`. */
export const toolOk = <T extends Record<string, any>>(data: T): ToolOk<T> => ({
  ok: true,
  ...data,
});

/** the structured skip/unavailable envelope: `{ ok: false, code, detail }`. */
export const toolSkip = (
  code: string,
  detail: string,
): { ok: false; code: string; detail: string } => ({ ok: false, code, detail });

/**
 * A degrade-green skip result carrying the structured envelope
 * (`ok: false` + machine `code` + human `detail`) PLUS the legacy alias the tool
 * returned before it converged on the envelope — `ran`/`found` and
 * `skipped_reason`/`reason` — so existing prompt + test contracts keep working.
 * Additive, never breaking. `extra` folds in any tool-specific fields (e.g.
 * read_findings' empty `concerns`/`groups`).
 */
export function skipResult(
  code: string,
  detail: string,
  opts: {
    key?: "ran" | "found";
    reasonKey?: "skipped_reason" | "reason";
    extra?: Record<string, any>;
  } = {},
): Record<string, any> {
  const key = opts.key ?? "ran";
  const reasonKey = opts.reasonKey ?? "skipped_reason";
  return {
    ...toolSkip(code, detail),
    [key]: false,
    [reasonKey]: detail,
    ...(opts.extra ?? {}),
  };
}

const handleToolSuccess = (data: Record<string, any> | string): ToolResult => {
  const text = typeof data === "string" ? data : toonEncode(data);
  return {
    content: [{ type: "text", text }],
  };
};

const handleToolError = (error: unknown): ToolResult => {
  return {
    content: [
      {
        type: "text",
        text: `Error: ${errorMessage(error)}`,
      },
    ],
    isError: true,
  };
};

/**
 * Helper to wrap a tool execute function with error handling.
 * Captures ctx in closure so tools don't need to handle try/catch.
 * @param fn - the function to execute
 * @param toolName - optional tool name for error logging
 */
/**
 * Log a tool's error. The message can quote what the call was about (a pre-flight lists the
 * files and lines it wants read), so a run that counts its findings logs it at debug level and
 * names only the tool at info, with the reason when it can be told without that content
 * ({@link logReasonOf}).
 */
function logToolPlaneError(prefix: string, error: unknown): void {
  if (transcriptNamed()) {
    log.info(`${prefix} error: ${errorMessage(error)}`);
    return;
  }
  const reason = logReasonOf(error);
  log.info(`${prefix} error${reason ? `: ${reason}` : ""} (at debug level: \`details\`)`);
  log.debug(`${prefix} error: ${errorMessage(error)}`);
}

export const execute = <T, R extends Record<string, any> | string>(
  fn: (params: T, context?: ElicitationHost) => Promise<R>,
  toolName?: string,
) => {
  // FastMCP calls `execute(args, context)`; a tool that wants to ask the client something
  // reads it from the second argument, every other tool ignores it
  const _fn = async (params: T, context?: ElicitationHost): Promise<ToolResult> => {
    try {
      const result = await fn(params, context);
      return handleToolSuccess(result);
    } catch (error) {
      const prefix = toolName ? `[${toolName}]` : "tool";
      logToolPlaneError(prefix, error);
      log.debug(`${prefix} params: ${formatJsonValue(params)}`);
      return handleToolError(error);
    }
  };
  return _fn;
};

/**
 * Wrap one tool's execute in a telemetry span.
 *
 * Here rather than in {@link execute} because this is where the tool's NAME is
 * known for every tool — `execute`'s name argument is optional and most callers
 * omit it, so instrumenting there would produce a trace of anonymous spans.
 * Records the name, whether the tool mutates, and whether the call errored;
 * never the arguments, which are agent-authored text quoting a repo we do not
 * trust. A no-op when telemetry is not armed.
 */
function instrument(tool: ArkwardenTool): ArkwardenTool {
  if (!telemetryEnabled() || typeof tool.execute !== "function") return tool;
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    execute: async (...args: Parameters<typeof inner>) => {
      const span = startSpan(`tool ${tool.name}`, {
        "tool.name": tool.name,
        "tool.mutates": tool.mutates === true,
      });
      try {
        const result = await inner(...args);
        // `execute` already converts a throw into an isError result, so the
        // error signal is in the payload, not in an exception.
        const failed =
          typeof result === "object" && result !== null && "isError" in result
            ? result.isError === true
            : false;
        span.end({}, failed);
        return result;
      } catch (err) {
        span.end({}, true);
        throw err;
      }
    },
  } as ArkwardenTool;
}

/**
 * How often a running tool tells the client it is still working. Claude Code
 * aborts a call that sends neither a response nor a progress notification for
 * five minutes, and a scan that downloads external modules, or a plan, can run
 * longer than that while working normally.
 */
export const PROGRESS_HEARTBEAT_MS = 30_000;

/**
 * Send a progress notification every {@link PROGRESS_HEARTBEAT_MS} while the
 * tool runs, carrying the seconds elapsed (the spec requires `progress` to
 * increase). It only reaches the client while the event loop is free, so a tool
 * that blocks on a synchronous subprocess still looks idle — which is why the
 * Terraform and scanner paths spawn asynchronously.
 */
export function withProgressHeartbeat(tool: ArkwardenTool): ArkwardenTool {
  if (typeof tool.execute !== "function") return tool;
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    execute: async (...args: Parameters<typeof inner>) => {
      const [, context] = args;
      const started = Date.now();
      const timer = setInterval(() => {
        const seconds = Math.round((Date.now() - started) / 1000);
        void context.reportProgress({ progress: seconds, message: `${tool.name}: ${seconds}s` });
      }, PROGRESS_HEARTBEAT_MS);
      timer.unref?.();
      try {
        return await inner(...args);
      } finally {
        clearInterval(timer);
      }
    },
  } as ArkwardenTool;
}

/**
 * Hand a tool the capabilities its client advertised when it connected, which FastMCP's
 * tool context does not carry. A tool that asks the client something (`push_branch`
 * confirming a push) needs them to know whether it can be asked at all. The session is the
 * one the call came in on (HTTP), else the only one there is (stdio); with several sessions
 * and no way to tell which, nothing is advertised and the context says `sessionAmbiguous`, so
 * a push is refused rather than sent as if the client could not be asked.
 */
export function withClientCapabilities(server: FastMCP<any>, tool: ArkwardenTool): ArkwardenTool {
  if (typeof tool.execute !== "function") return tool;
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    execute: async (...args: Parameters<typeof inner>) => {
      const [params, context] = args;
      const sessions = server.sessions ?? [];
      const session =
        sessions.find(
          (s) => context.sessionId !== undefined && s.sessionId === context.sessionId,
        ) ?? (sessions.length === 1 ? sessions[0] : undefined);
      return await inner(params, {
        ...context,
        clientCapabilities: session?.clientCapabilities ?? null,
        sessionAmbiguous: session === undefined && sessions.length > 1,
      } as typeof context);
    },
  } as ArkwardenTool;
}

/**
 * Refuse a tool that writes to GitHub once the run has read text from somebody
 * without write access. That text steers what the model writes next, and a comment,
 * a label, a closed pull request or an uploaded file is visible outside the run, so
 * none of them leaves for the rest of the run (the push tools apply the same rule
 * themselves). Applies to every tool declared `reach: "github"`; it runs before the
 * tool's own checks and before anything is sent. The result is an error the model
 * sees, like any other refusal.
 */
export function guardOutwardWrite(
  toolState: Pick<ToolState, "untrustedTextReason">,
  tool: ArkwardenTool,
): ArkwardenTool {
  if (tool.reach !== "github" || typeof tool.execute !== "function") return tool;
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    execute: async (...args: Parameters<typeof inner>) => {
      try {
        assertNoOutsiderText(
          toolState,
          tool.name,
          "Nothing is written to GitHub through this tool for the rest of this run; report_progress still reports the outcome on the thread that started it. Ask a maintainer to start a new run if the change should go out.",
        );
      } catch (error) {
        logToolPlaneError(`[${tool.name}]`, error);
        return handleToolError(error);
      }
      return await inner(...args);
    },
  } as ArkwardenTool;
}

/**
 * Keep every call to a tool that writes to GitHub on `toolState.writesInFlight` until it
 * settles. The call runs in this process, so it goes on after the agent that made it is gone.
 */
export function trackGitHubWrite(
  toolState: Pick<ToolState, "writesInFlight">,
  tool: ArkwardenTool,
): ArkwardenTool {
  const writes = tool.reach === "github" || tool.reach === "github-exempt";
  if (!writes || typeof tool.execute !== "function") return tool;
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    execute: async (...args: Parameters<typeof inner>) => {
      const call = Promise.resolve(inner(...args));
      toolState.writesInFlight ??= new Set();
      const inFlight = toolState.writesInFlight;
      inFlight.add(call);
      try {
        return await call;
      } finally {
        inFlight.delete(call);
      }
    },
  } as ArkwardenTool;
}

export const addTools = (ctx: ToolContext, server: FastMCP<any>, tools: ArkwardenTool[]) => {
  const shouldSanitize = isGeminiRouted(ctx);
  for (const tool of tools) {
    server.addTool(
      withProgressHeartbeat(
        instrument(
          withClientCapabilities(
            server,
            guardOutwardWrite(
              ctx.toolState,
              trackGitHubWrite(
                ctx.toolState,
                withObjectProperties(shouldSanitize ? sanitizeToolForGemini(tool) : tool),
              ),
            ),
          ),
        ),
      ),
    );
  }
  return server;
};
