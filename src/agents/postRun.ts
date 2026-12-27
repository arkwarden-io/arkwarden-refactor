import { readFile } from "node:fs/promises";
import {
  type AgentResult,
  type AgentRunContext,
  type AgentUsage,
  buildCommitPrompt,
  getGitStatus,
  hasPostRunIssues,
  MAX_POST_RUN_RETRIES,
  mergeAgentUsage,
  type PostRunIssues,
} from "#app/agents/shared";
import { runMode } from "#app/mcp/guardrails/paths";
import { NON_COMMITTING_MODES } from "#app/modes";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { settleWithin } from "#app/utils/settleWithin";

/**
 * derive "agent picked a review mode but never produced visible output" from
 * the literal facts on `toolState`. returns the selected mode when the gate
 * should fire, `null` otherwise — pure read, no side effects, safe to invoke
 * after every agent attempt.
 *
 * the gate is anchored to `hadProgressComment` (or, for a native pull_request
 * Terraform review, the pull request itself) so silent runs (non-issue
 * events, dispatcher skipped seeding) don't fire a nudge there's no UI for.
 *
 * `Review` and `IncrementalReview` have different valid exits:
 *   - Review: only `create_pull_request_review` counts. `report_progress` is
 *     not a substitute — a Review run that exits with just a summary comment
 *     has produced nothing reviewable on the PR. matches the hard-fail
 *     message at `expected = "create_pull_request_review"` below.
 *   - IncrementalReview: `report_progress` is a legitimate "no review
 *     warranted" exit, so either toolState flag short-circuits.
 * splitting per mode also closes the bypass where a subagent (e.g. a
 * `task`-dispatched `loupe` lens) calls `report_progress` and silences
 * the gate even though the orchestrator never submitted a review.
 *
 * `dispatchedMode` (the payload's pinned mode) backstops `selectedMode`,
 * which is only set when the agent voluntarily calls `select_mode` — a
 * review-dispatched run that never opts in would otherwise produce no review
 * yet pass the gate, the exact silent outcome the gate exists to catch.
 * `selectedMode` still wins when present: it reflects what actually ran.
 */
export function getUnsubmittedReview(
  toolState: ToolState,
  dispatchedMode?: string | undefined,
  pullRequest?: unknown,
): "Review" | "IncrementalReview" | "TerraformCodeReview" | null {
  const mode = runMode({ toolState, payload: { mode: dispatchedMode } });
  // a native `pull_request` Terraform review has no dispatcher-seeded progress comment, but it
  // is a review of a real pull request all the same: the pull request anchors the gate, so a
  // run that ends without a review is not a green run with nothing posted.
  const nativePrReview = mode === "TerraformCodeReview" && pullRequest !== undefined;
  if (!toolState.hadProgressComment && !nativePrReview) return null;
  // Review and TerraformCodeReview share the same hard contract: only
  // `create_pull_request_review` counts (their mode prompts forbid a
  // `report_progress` exit), so an unsubmitted run must be nudged.
  if (mode === "Review" || mode === "TerraformCodeReview") {
    return toolState.review ? null : mode;
  }
  if (mode === "IncrementalReview") {
    return toolState.review || toolState.finalSummaryWritten ? null : "IncrementalReview";
  }
  return null;
}

/** how long the stop gate waits for a write to GitHub the agent left behind. */
const WRITES_IN_FLIGHT_WAIT_MS = 15_000;

/**
 * `getUnsubmittedReview`, asked only once the answer can be trusted. An agent can stop, or be
 * stopped, while its review is still being posted, and a submission that threw may have posted
 * it all the same: wait for the first and look for the second before calling a review missing.
 */
export async function settleUnsubmittedReview(
  ctx: AgentRunContext,
): Promise<ReturnType<typeof getUnsubmittedReview>> {
  const unsubmitted = () =>
    getUnsubmittedReview(ctx.toolState, ctx.payload?.mode, ctx.payload?.pullRequest);
  if (unsubmitted() && ctx.toolState.writesInFlight?.size) {
    await settleWithin(ctx.toolState.writesInFlight, WRITES_IN_FLIGHT_WAIT_MS);
  }
  if (unsubmitted() && ctx.toolState.reviewSubmitFailure) await ctx.adoptLandedReview?.();
  return unsubmitted();
}

/** check whether the seeded summary file is byte-identical to its seed.
 * a missing or unreadable file returns false (don't nudge — the agent
 * may have legitimately deleted it, or the seed step failed; the read-
 * back path in main.ts handles both cases by skipping persist). */
async function isSummaryUnchanged(filePath: string, seed: string): Promise<boolean> {
  try {
    const current = await readFile(filePath, "utf8");
    return current === seed;
  } catch {
    return false;
  }
}

export function buildSummaryStalePrompt(filePath: string): string {
  return [
    `PR SUMMARY UNTOUCHED — the rolling PR summary file at \`${filePath}\` is byte-identical to its seed; this run did not edit it.`,
    "",
    "review the diff and update the file in place to reflect what changed in the PR. update intent, key changes, and any risks worth flagging — keep the existing section headings stable so incremental runs produce clean diffs.",
    "",
    "if the diff is genuinely too small or noisy to warrant rewriting (e.g. a one-line typo fix, a comment tweak, a formatting-only change), it's fine to leave the structure as-is — but at minimum confirm you considered it by appending one line to the appropriate section noting the run. silence is not an option; the snapshot is what the next review run reads as context.",
  ].join("\n");
}

export function buildUnsubmittedReviewPrompt(
  mode: "Review" | "IncrementalReview" | "TerraformCodeReview",
): string {
  // mode-aware: Review and TerraformCodeReview share the "always submit one
  // review" contract — their mode prompts forbid `report_progress`, so the
  // nudge here must not offer it as an exit. IncrementalReview legitimately
  // allows a report_progress exit when there are no new issues since the last
  // review (mode prompt step 8), so the nudge mirrors that contract.
  if (mode === "Review" || mode === "TerraformCodeReview") {
    return [
      `MISSING REVIEW OUTPUT — you selected ${mode} mode but stopped without calling \`create_pull_request_review\`. the user has no visible signal that this run produced anything; the progress comment will be deleted on exit and no review will appear on the PR.`,
      "",
      `call \`create_pull_request_review\` now with your aggregated review (body + inline comments). pick the tier per the mode prompt — ${mode} mode has no no-submit exit, so even informational \`> ✅ No new issues found.\` reviews must be submitted (with \`approved: true\`). the first call may error once with a diff-coverage nudge — retry the same call to proceed.`,
      "",
      "do NOT stop again until `create_pull_request_review` has been called successfully.",
    ].join("\n");
  }
  return [
    `MISSING REVIEW OUTPUT — you selected IncrementalReview mode but stopped without calling \`create_pull_request_review\` or \`report_progress\`. the user has no visible signal that this run produced anything; the progress comment will be deleted on exit and no review will appear on the PR.`,
    "",
    "do exactly one of:",
    "- if you have findings: call `create_pull_request_review` now with your aggregated review (body + inline comments). the first call may error once with a diff-coverage nudge — retry the same call to proceed.",
    "- if there are genuinely no actionable findings since the last review (e.g. only formatting / comment / lockfile changes): call `report_progress` with a 1-2 sentence summary explaining that no review was warranted.",
    "",
    "do NOT stop again until one of those tools has been called successfully.",
  ].join("\n");
}

/**
 * nudge for a run that owes `output_schema` output but stopped without calling
 * `set_output`. fires once per run: a model that forgot gets one more turn
 * with nothing else competing for attention, not an open-ended retry budget.
 */
export function buildMissingOutputPrompt(): string {
  return [
    "MISSING OUTPUT — this workflow requires structured output, and you stopped without calling `set_output`. the run fails without it.",
    "",
    "call `set_output` now with the result of the work you already did, matching the schema the tool declares. do not redo the task and do not call any other tool first.",
  ].join("\n");
}

/**
 * check the post-run gates: is the working tree clean, and (when applicable) did the agent touch the rolling PR summary
 * snapshot or produce review output? returns everything that still needs
 * nudging so the caller can render a single combined resume prompt.
 *
 * reads run state directly off `ctx.toolState` so each invocation sees the
 * latest mutations from MCP tool calls. `skipSummaryStale` lets the loop
 * suppress the summary-stale check after the one-shot nudge has been
 * delivered (re-firing it would burn the retry budget on a soft gate the
 * agent has already decided not to act on).
 */
export async function collectPostRunIssues(
  ctx: AgentRunContext,
  options: { skipSummaryStale?: boolean; skipMissingOutput?: boolean } = {},
): Promise<PostRunIssues> {
  const issues: PostRunIssues = {};
  // dirty-tree gate fires only in modes that legitimately commit. Review /
  // IncrementalReview / Plan complete via review submission or a Plan
  // comment, not by touching files — any tree dirt is incidental (e.g. a
  // tool-installed `node_modules/`) and the worktree is ephemeral, so
  // nudging the agent to commit it would produce a spurious PR. see
  // `NON_COMMITTING_MODES` in `src/modes/index.ts`.
  const status = await getGitStatus();
  const mode = runMode(ctx);
  if (status) {
    if (mode && NON_COMMITTING_MODES.has(mode)) {
      log.info(`» dirty-tree gate suppressed: mode \`${mode}\` does not commit`);
    } else {
      issues.dirtyTree = status;
    }
  }
  const summaryFilePath = ctx.toolState.summaryFilePath;
  const summarySeed = ctx.toolState.summarySeed;
  if (!options.skipSummaryStale && summaryFilePath && summarySeed !== undefined) {
    const stale = await isSummaryUnchanged(summaryFilePath, summarySeed);
    if (stale) issues.summaryStale = { filePath: summaryFilePath };
  }
  const unsubmittedMode = await settleUnsubmittedReview(ctx);
  if (unsubmittedMode) issues.unsubmittedReview = unsubmittedMode;
  if (!options.skipMissingOutput && ctx.toolState.outputRequired && !ctx.toolState.output) {
    issues.missingOutput = true;
  }
  return issues;
}

export function buildPostRunPrompt(issues: PostRunIssues): string {
  // order matches the terminal hard-fail order in `runPostRunRetryLoop` so
  // the prompt's emphasis (which gate the agent should fix first) lines up
  // with the user-visible failure message reported when retries exhaust.
  // the hard-fail gate first (`unsubmittedReview`), then the soft gates
  // (`dirtyTree` → `summaryStale`), then the missing structured output.
  const parts: string[] = [];
  if (issues.unsubmittedReview) {
    parts.push(buildUnsubmittedReviewPrompt(issues.unsubmittedReview));
  }
  if (issues.dirtyTree) parts.push(buildCommitPrompt(issues.dirtyTree));
  if (issues.summaryStale) parts.push(buildSummaryStalePrompt(issues.summaryStale.filePath));
  if (issues.missingOutput) parts.push(buildMissingOutputPrompt());
  return parts.join("\n\n---\n\n");
}

/**
 * terminal-only post-run finalize: re-checks the hard-fail gates after the
 * agent has exited and converts a successful result to a hard-fail when
 * `unsubmittedReview` is still failing. used by harnesses
 * that inject follow-up turns via a mechanism other than the resume
 * callback (e.g. the Claude managed Stop hook + gate server). soft gates
 * (`dirtyTree`, `summaryStale`) are intentionally not re-checked here —
 * they never flip a successful run to failed.
 */
export async function finalizeAgentResult<R extends AgentResult>(params: {
  ctx: AgentRunContext;
  result: R;
}): Promise<R> {
  if (!params.result.success) return params.result;
  const issues = await collectPostRunIssues(params.ctx, {
    skipSummaryStale: true,
    skipMissingOutput: true,
  });
  if (issues.unsubmittedReview) {
    const expected =
      issues.unsubmittedReview === "Review" || issues.unsubmittedReview === "TerraformCodeReview"
        ? "create_pull_request_review"
        : "create_pull_request_review or report_progress";
    return {
      ...params.result,
      success: false,
      error: `${issues.unsubmittedReview} mode finished without calling ${expected}`,
    };
  }
  return params.result;
}

/**
 * shared post-run retry loop used by every agent harness.
 *
 * checks the post-run gates (unsubmitted review + dirty tree), and if either is
 * failing, invokes `resume` to let the agent fix and push in the same turn.
 * bails at `MAX_POST_RUN_RETRIES` attempts. the `canResume` predicate is
 * consulted before each retry — harnesses that can't re-enter the session
 * (e.g. claude without a sessionId) return false here.
 *
 * a review mode must submit its review for the run to succeed; a persistent
 * miss is surfaced as `AgentResult.error`. dirty-tree-only failures preserve
 * prior behavior: they're logged but don't fail the run.
 */
export async function runPostRunRetryLoop<R extends AgentResult>(params: {
  ctx: AgentRunContext;
  initialResult: R;
  initialUsage: AgentUsage | undefined;
  resume: (context: { prompt: string; previousResult: R }) => Promise<R>;
  canResume?: ((result: R) => boolean) | undefined;
}): Promise<AgentResult> {
  let result = params.initialResult;
  let aggregatedUsage = params.initialUsage;
  let finalIssues: PostRunIssues = {};
  let gateResumeCount = 0;
  // nudge for an untouched summary file fires AT MOST ONCE per run. once
  // delivered, subsequent collectPostRunIssues calls skip the check — the
  // agent may have legitimately decided no edit is warranted, and
  // re-prompting would burn the retry budget without adding signal.
  let summaryStaleNudged = false;
  // same one-shot rule for a missing `set_output`: main.ts fails the run if it is
  // still missing afterwards, so a second nudge would only spend retries.
  let missingOutputNudged = false;

  // NO GRACE TURN HERE, and that is a fact about opencode rather than an
  // oversight. When its quota trips, `chargeTokenQuota` calls `abortRun()`,
  // which aborts the RUN-scoped controller: that kills the SSE event loop and
  // leaves every later `session.prompt` rejecting as already-aborted (the
  // hazard opencode.ts documents where it splits the two controllers). A resume
  // issued from here could not reach the model. The runner also copies the
  // quotas onto its own context at construction, so swapping them on `ctx`
  // afterwards would change nothing.
  //
  // The Claude harness spawns a fresh `--resume` process instead of continuing
  // a live socket, which is why the grace turn works there and is implemented
  // in claude.ts. Making it work here means changing what a quota trip aborts —
  // a change to the runaway guard itself, not to this loop — and that is a
  // deliberate decision, not a follow-up to slip in. See [[quotaReserve]].

  while (gateResumeCount < MAX_POST_RUN_RETRIES) {
    if (!result.success) break;
    const issues = await collectPostRunIssues(params.ctx, {
      skipSummaryStale: summaryStaleNudged,
      skipMissingOutput: missingOutputNudged,
    });
    if (issues.summaryStale) summaryStaleNudged = true;
    if (issues.missingOutput) missingOutputNudged = true;
    finalIssues = issues;

    if (!hasPostRunIssues(issues)) break;

    // checks still ran even if we can't resume, so the failure gate below
    // can still catch a persistent unsubmitted review.
    if (params.canResume && !params.canResume(result)) {
      log.info("» post-run retry skipped: cannot resume agent session");
      break;
    }

    log.info(`» post-run retry (attempt ${gateResumeCount + 1}/${MAX_POST_RUN_RETRIES})`);
    const prompt = buildPostRunPrompt(issues);
    // summary-stale is a soft gate that must never flip a successful run to
    // failed. when it's the only issue and the resume itself errors out,
    // restore the pre-resume successful result and break — persistSummary
    // detects the unchanged file via its seed comparison and skips the DB
    // write on its own, so no further coordination is needed here.
    const onlySummaryStale =
      issues.summaryStale !== undefined &&
      issues.dirtyTree === undefined &&
      // a hard gate co-occurring means the resume must be retried on its own
      // budget, not short-circuited — otherwise an errored resume that carried
      // a still-pending `unsubmittedReview` restores the pre-resume result and
      // bypasses the 3-attempt budget for the hard gate.
      issues.unsubmittedReview === undefined;
    const preResume = result;
    result = await params.resume({ prompt, previousResult: result });
    aggregatedUsage = mergeAgentUsage(aggregatedUsage, result.usage);
    if (!result.success && onlySummaryStale) {
      log.warning(
        `» summary-stale resume turn failed (${result.error ?? "unknown error"}), preserving prior successful result`,
      );
      result = preResume;
      break;
    }
    // the summary gate exists to refresh a snapshot file, so its resume turn
    // narrates that ("the summary has been updated successfully...") and must
    // not replace the answer the run already produced.
    if (onlySummaryStale) result = { ...result, output: preResume.output || result.output };
    gateResumeCount++;
  }

  // we exhausted retries without observing a clean state — finalIssues
  // reflects pre-resume state, so re-check to see what the last resume
  // actually did. when the subprocess failed we skip: its own error is more
  // actionable than a stale gate message. when the loop already observed a
  // clean state we skip: re-running the gates risks flaky false positives
  // right after they just passed.
  if (gateResumeCount > 0 && result.success && hasPostRunIssues(finalIssues)) {
    // re-check the gates that can actually fail the run (dirty tree /
    // unsubmitted review). summary-stale is intentionally
    // NOT re-checked here: we already delivered the one-shot nudge, and
    // a still-unchanged file at this point is the agent's deliberate
    // choice.
    finalIssues = await collectPostRunIssues(params.ctx, {
      skipSummaryStale: true,
      skipMissingOutput: true,
    });
  }

  if (result.success && finalIssues.unsubmittedReview) {
    const retryNote =
      gateResumeCount > 0
        ? ` after ${gateResumeCount} retry ${gateResumeCount === 1 ? "attempt" : "attempts"}`
        : "";
    // mode-aware: Review's contract requires a review submission; only
    // IncrementalReview accepts `report_progress` as an exit. mirroring
    // the nudge prompt avoids contradicting the agent-facing copy.
    const expected =
      finalIssues.unsubmittedReview === "Review" ||
      finalIssues.unsubmittedReview === "TerraformCodeReview"
        ? "create_pull_request_review"
        : "create_pull_request_review or report_progress";
    return {
      ...result,
      success: false,
      error: `${finalIssues.unsubmittedReview} mode finished without calling ${expected}${retryNote}`,
      usage: aggregatedUsage,
    };
  }

  // soft gates that survived the loop don't fail the run (dirty-tree-only work
  // and an untouched summary are the agent's deliberate choice), but they mean
  // work may be discarded with the ephemeral runner — surface it rather than
  // returning success in silence, which the docstring's contract promises.
  if (result.success && (finalIssues.dirtyTree || finalIssues.summaryStale)) {
    const surviving = [
      finalIssues.dirtyTree ? "uncommitted changes" : "",
      finalIssues.summaryStale ? "an untouched PR summary" : "",
    ].filter(Boolean);
    log.warning(
      `» run completed with unresolved soft gate(s): ${surviving.join(", ")} — not failing the run, but this work is not persisted to a PR`,
    );
  }

  return { ...result, usage: aggregatedUsage };
}
