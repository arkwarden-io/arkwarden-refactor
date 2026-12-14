import { type } from "arktype";
import { refreshWritePolicy } from "#app/agents/writePolicy";
import { formatMcpToolRef } from "#app/external";
import { isGuardedModeName } from "#app/mcp/guardrails/paths";
import { isTargetInScope, scopedTarget } from "#app/mcp/scope";
import type { ToolContext } from "#app/mcp/server";
import { execute, tool } from "#app/mcp/shared";
import {
  ASSESS_DEPRECATION_NOTICE,
  type AssembledPrompt,
  assemblePrompt,
  type Mode,
  NON_COMMITTING_MODES,
} from "#app/modes";
import { log } from "#app/utils/cli";
import { emitActivity } from "#app/utils/cloud/activityFeed";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { liveEnv } from "#app/utils/processEnv";

const SelectModeParams = type({
  mode: type.string.describe(
    "the name of the mode to select (e.g., 'Build', 'Plan', 'Review', 'IncrementalReview', 'Fix', 'AddressReviews', 'Task', 'ResolveConflicts')",
  ),
  "issue_number?": type("number").describe(
    "optional issue number; when provided with Plan mode, used to look up an existing plan comment for this issue (edit vs create)",
  ),
});

/** Dispatched events that are a person asking for the run: their own words, or a deliberate
 *  request (assigning the issue, implementing a plan, fixing a review). */
const HUMAN_COMMAND_TRIGGERS: ReadonlySet<string> = new Set([
  "issue_comment_created",
  "pull_request_review_comment_created",
  "pull_request_review_submitted",
  "issues_assigned",
  "workflow_dispatch",
  "fix_review",
  "implement_plan",
]);

/** The same, for a workflow the Action runs in directly (its own `GITHUB_EVENT_NAME`). */
const HUMAN_COMMAND_EVENTS: ReadonlySet<string> = new Set([
  "issue_comment",
  "pull_request_review_comment",
  "pull_request_review",
  "workflow_dispatch",
]);

/** Whether a person started this run by asking for it, rather than an event (a push, a schedule,
 *  a PR opening) or a bot. */
function isHumanCommand(
  payload: Pick<ToolContext["payload"], "event" | "triggerer">,
  env: NodeJS.ProcessEnv = liveEnv(),
): boolean {
  const triggerer = payload.triggerer;
  if (!triggerer || triggerer.endsWith("[bot]")) return false;
  const trigger = payload.event.trigger;
  if (trigger !== "unknown") return HUMAN_COMMAND_TRIGGERS.has(trigger);
  const eventName = env.GITHUB_EVENT_NAME?.trim();
  return eventName !== undefined && HUMAN_COMMAND_EVENTS.has(eventName);
}

/**
 * The modes `select_mode` offers. A committing mode outside the path, branch and tag guardrails
 * (Build, Fix, Task, ResolveConflicts, AddressReviews, any custom mode) does whatever its prompt
 * says with the run's push token, so it is offered only when the workflow pinned it or a person
 * asked for the run. An unpinned run an event started on its own keeps the guarded and the
 * read-only modes: whatever text it reads cannot talk it into an unguarded push.
 */
function selectableModes(ctx: Pick<ToolContext, "modes" | "payload">): Mode[] {
  if (ctx.payload.mode || isHumanCommand(ctx.payload)) return ctx.modes;
  return ctx.modes.filter((m) => NON_COMMITTING_MODES.has(m.name) || isGuardedModeName(m.name));
}

function resolveMode(modes: Mode[], modeName: string): Mode | null {
  return modes.find((m) => m.name.toLowerCase() === modeName.toLowerCase()) ?? null;
}

function buildModeOverrides(t: (name: string) => string): Record<string, string> {
  return {
    PlanEdit: `### Checklist (editing existing plan)

An existing plan comment was found for this issue. Update that comment with the revised plan — do not create a new plan comment.

1. **task list**: create your task list for this run as your first action.
2. Use \`previousPlanBody\` from this response as the plan to revise; do not call \`get_issue\` or \`get_issue_comments\`.
3. Revise the plan based on the user's request:
   - incorporate the current plan (\`previousPlanBody\`) and the user's revision request
   - gather relevant codebase context (file paths, architecture notes from AGENTS.md)
   - produce a structured plan with clear milestones
4. Call \`${t("report_progress")}\` with the full revised plan text and \`{ target_plan_comment: true }\` so it updates the existing plan comment (not the progress comment).
5. Then post a short note to the progress comment (e.g. "Plan has been updated in the comment above.") via \`${t("report_progress")}\` so it is not left as "Leaping...".`,
  };
}

/**
 * Composition of a mode's guidance lives in `modes/assemblePrompt.ts` (E12) —
 * one seam for all four contributing layers, snapshot-tested there. This wrapper
 * only supplies the run-scoped pieces the tool knows about.
 */
function buildOrchestratorGuidance(
  ctx: ToolContext,
  mode: Mode,
  overrideGuidance?: string,
  summaryAddendum?: string,
): AssembledPrompt {
  return assemblePrompt(mode, {
    modeInstructions: ctx.modeInstructions,
    overrideGuidance,
    summaryAddendum,
  });
}

// matches the API response for /repo/[owner]/[repo]/issue/[issueNumber]/plan-comment
export type PlanCommentResponsePayload = { error: string } | { commentId: number; body: string };

// IMPORTANT: this route authenticates via GitHub installation token (getEnrichedRepo),
// NOT the ArkWarden API JWT (ctx.apiToken). use ctx.githubInstallationToken here.
// the two patterns are distinguished by which token the route needs, not by
// the route's shape — read the `ctx` field it consumes.
async function fetchExistingPlanComment(
  ctx: ToolContext,
  issueNumber: number,
): Promise<Extract<PlanCommentResponsePayload, { commentId: number }> | null> {
  if (!ctx.githubInstallationToken) return null;
  try {
    const response = await cloudRequest({
      path: `/api/repo/${ctx.repo.owner}/${ctx.repo.name}/issue/${issueNumber}/plan-comment`,
      method: "GET",
      credential: ctx.githubInstallationToken,
      timeoutMs: 10_000,
    });
    const data = (await response.json()) as PlanCommentResponsePayload;
    return response.ok && "commentId" in data ? data : null;
  } catch {
    return null;
  }
}

const SUMMARY_MODES = new Set(["Review", "IncrementalReview", "Task"]);

/** modes that gain the PR summary edit step when toolState.summaryFilePath is set.
 *
 * NOTE: this snapshot is an internal artifact consumed by future agent runs. it is
 * deliberately NOT shaped by user-supplied summary instructions — those would warp
 * the durable agent context. user-facing summarization (e.g. the review body's
 * "Reviewed changes" section) is governed by review-mode prompts and review
 * instructions, separately from this snapshot. */
function buildSummaryAddendum(t: (name: string) => string, ctx: ToolContext): string {
  const filePath = ctx.toolState.summaryFilePath;
  if (!filePath) return "";
  return `### PR summary snapshot — required step

A rolling PR summary lives at \`${filePath}\`. It is your durable cross-run agent context — a functional summary of what this PR does, the subsystems and files it touches, the material behavior of its changes, and any risks or open questions worth carrying forward. It is NOT a chronological log of past review runs; commit-level history can already be reconstructed from \`${t("list_pull_request_reviews")}\`.

How to use it:

- read \`${filePath}\` at the START of the run, alongside the diff. it represents what previous agent runs already understood about this PR — absorb it before picking lenses or crafting subagent dispatch prompts. if it's a fresh seed (file is one or two lines), this is a first review and you'll be filling it in from the diff.
- let the snapshot inform triage and dispatch. when it already tracks a risk, your lens prompts to subagents are stronger when they reference that context (e.g. "the JSDoc explicitly scopes to code points — do not flag grapheme-cluster issues" if the snapshot already documents that contract). when something the snapshot tracks is now resolved by new commits, note that. when new commits introduce something the snapshot doesn't yet describe, that's exactly where your fan-out should focus.
- update the file in place to reflect the PR's CURRENT state. revise stale claims, drop resolved risks, add new behavior or risks. accuracy over breadth — every claim must be grounded in the diff. write for the next agent run, not for a human.
- structure however serves THIS PR. there is no required section template. a refactor might organize by renamed export and call-site impact; a feature by capability; a billing change by money path. a compact note of which commit ranges have been reviewed should always be present so future runs scope correctly, but the rest is your call. when the structure works across runs, keep it stable so range-diffs are clean; when the PR's character changes (e.g. scope expands), reshape.

Do NOT call \`${t("create_issue_comment")}\` for the summary — the server reads this file at end-of-run and persists it. The file edit is mandatory regardless of whether a review is submitted; the snapshot feeds the next run.`;
}

export function SelectModeTool(ctx: ToolContext) {
  const t = (name: string) => formatMcpToolRef(ctx.agentId, name);
  const overrides = buildModeOverrides(t);

  return tool({
    mutates: true,
    reach: "local",
    name: "select_mode",
    description:
      "Select a mode and receive step-by-step guidance on how to handle the task. Call this to understand the best workflow for the current mode. " +
      'Example: `select_mode({ mode: "Review" })` or `select_mode({ mode: "Plan", issue_number: 1234 })`.',
    parameters: SelectModeParams,
    execute: execute(async (params) => {
      if (ctx.toolState.selectedMode) {
        return {
          error: `mode already selected: "${ctx.toolState.selectedMode}". mode selection is final and cannot be changed. complete your current workflow within this mode.`,
        };
      }

      const modeName = params.mode;

      const selectedMode = resolveMode(ctx.modes, modeName);
      const selectable = selectableModes(ctx);
      const availableModes = selectable.map((m) => m.name).join(", ");

      if (!selectedMode) {
        return {
          error: `mode "${modeName}" not found. available modes: ${availableModes}`,
          availableModes: selectable.map((m) => ({
            name: m.name,
            description: m.description,
          })),
        };
      }

      // A pinned run (the `mode` action input) is deterministic by contract, and
      // the tool server took that at its word: it withheld the tools the other
      // modes need before the agent ever spoke. Honouring a different choice here
      // would hand the agent a playbook whose tools were never registered, so
      // the pin is enforced, not merely instructed. The refusal names the mode
      // the prompt already told the agent to select.
      const pinnedMode = ctx.payload.mode;
      if (pinnedMode && selectedMode.name !== pinnedMode) {
        return {
          error: `this run is pinned to "${pinnedMode}" mode by the workflow; "${selectedMode.name}" cannot be selected. call select_mode with mode: "${pinnedMode}".`,
          pinnedMode,
        };
      }

      if (!selectable.includes(selectedMode)) {
        return {
          error: `mode "${selectedMode.name}" is not available on this run: it commits outside the path and branch guardrails, and this run was neither pinned to it by the workflow nor asked for by a person. available modes: ${availableModes}`,
        };
      }

      ctx.toolState.selectedMode = selectedMode.name;
      if (selectedMode.name === "Assess") log.warning(ASSESS_DEPRECATION_NOTICE);
      // ACT-1 — the run's shape is decided here and nowhere else. Mode selection
      // is final, so this is the one place the dashboard can learn what the run
      // is actually going to DO, before it starts doing it.
      emitActivity(ctx, {
        phase: "planning",
        message: `Mode selected: ${selectedMode.name} — ${selectedMode.description}`,
      });
      // publish the write-time path policy for the agent gates. mode selection
      // is final (see the guard above), so this runs exactly once per run — and
      // it must run HERE rather than at agent launch, because an auto-selected
      // mode isn't known until this point.
      refreshWritePolicy(ctx);

      if (selectedMode.name === "Plan") {
        // the run's scoped issue decides; the agent's own number counts only where a bound run may write
        const named = params.issue_number;
        const issueNumber =
          scopedTarget(ctx) ??
          (named !== undefined && isTargetInScope(ctx, named) ? named : undefined);
        if (issueNumber !== undefined) {
          const existing = await fetchExistingPlanComment(ctx, issueNumber);
          if (existing !== null) {
            ctx.toolState.existingPlanCommentId = existing.commentId;
            ctx.toolState.previousPlanBody = existing.body;
            return {
              ...buildOrchestratorGuidance(ctx, selectedMode, overrides.PlanEdit),
              previousPlanBody: existing.body,
            };
          }
        }
      }

      const summaryAddendum = SUMMARY_MODES.has(selectedMode.name)
        ? buildSummaryAddendum(t, ctx)
        : "";

      const base = buildOrchestratorGuidance(ctx, selectedMode, undefined, summaryAddendum);
      if (summaryAddendum.length > 0) {
        return { ...base, summaryFilePath: ctx.toolState.summaryFilePath };
      }
      return base;
    }),
  });
}
