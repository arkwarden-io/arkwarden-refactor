import {
  createProgressComment,
  deleteProgressCommentApi,
  updateProgressComment,
} from "@arkwarden/ci/progressComment";
import { errorMessage } from "@arkwarden/core/errors";
import { type } from "arktype";
import { scaffoldingStrings } from "#app/i18n/scaffolding";
import type { GitHubToolContext, GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { runMode } from "#app/mcp/guardrails/paths";
import { defangRemoteImages } from "#app/mcp/remoteImages";
import { neutralizeEngineMarkers } from "#app/mcp/reviewMarkers";
import { assertTargetInScope, isTargetInScope, scopedTarget } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import { log } from "#app/utils/cli";
import { emitActivity } from "#app/utils/cloud/activityFeed";
import { getApiUrl } from "#app/utils/cloud/apiUrl";
import { serialized } from "#app/utils/concurrency";
import { isArkwarden } from "#app/utils/config/payload";
import { fixDoubleEscapedString } from "#app/utils/fixDoubleEscapedString";
import {
  ARKWARDEN_DIVIDER,
  buildArkwardenFooter,
  stripExistingFooter,
} from "#app/utils/github/buildArkwardenFooter";
import { patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";
import { redactSecrets } from "#app/utils/redact";

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Not Found");
}

function buildCommentFooter(ctx: GitHubToolContext, customParts?: string[]): string {
  return buildArkwardenFooter({
    triggeredBy: true,
    customParts,
    model: ctx.toolState.model,
    fallbackFrom: ctx.toolState.modelFallback?.from,
    language: ctx.payload.language,
  });
}

/**
 * The body of an in-place comment update: any footer already on it is stripped
 * and a fresh one appended. Double-escaped `\n`/`\t`/`\"` are fixed first, matching
 * the create path's `addFooter` — an update (final summary / plan revision) must
 * not render escape sequences literally where the initial create wouldn't.
 */
function replaceCommentFooter(
  ctx: GitHubToolContext,
  body: string,
  customParts?: string[],
): string {
  // an engine marker in model text is shown as text: the apply command trusts
  // markers only the engine wrote
  const bodyWithoutFooter = neutralizeEngineMarkers(
    stripExistingFooter(defangRemoteImages(fixDoubleEscapedString(body))),
  );
  const footer = buildCommentFooter(ctx, customParts);
  return `${bodyWithoutFooter}${footer}`;
}

function buildImplementPlanLink(
  ctx: GitHubToolContext,
  issueNumber: number,
  commentId: number,
): string {
  const apiUrl = getApiUrl();
  const label = scaffoldingStrings(ctx.payload.language).implementPlan;
  return `[${label} ➔](${apiUrl}/trigger/${ctx.repo.owner}/${ctx.repo.name}/${issueNumber}?action=implement&comment_id=${commentId})`;
}

export function addFooter(ctx: GitHubToolContext, body: string): string {
  if (/<br\s*\/?>[ \t]*\n(?!\s*\n)/i.test(body)) {
    throw new Error(
      "body contains <br/> followed by a non-blank line, which breaks GitHub markdown rendering. always add a blank line after <br/> tags.",
    );
  }
  // an engine marker in model text is shown as text: the apply command trusts
  // markers only the engine wrote
  const bodyWithoutFooter = neutralizeEngineMarkers(
    stripExistingFooter(defangRemoteImages(fixDoubleEscapedString(body))),
  );
  const footer = buildCommentFooter(ctx);
  // LLM02: scrub secrets before the comment becomes a durable, public artifact.
  return redactSecrets(`${bodyWithoutFooter}${footer}`);
}

const Comment = type({
  issueNumber: type.number.describe("the issue number to comment on"),
  body: type.string.describe("the comment body content"),
  type: type
    .enumerated("Plan", "Comment")
    .describe("Plan: record as the plan for this run. Comment: regular comment (default).")
    .optional(),
});

export function CreateCommentTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "create_issue_comment",
    description:
      "Create a comment on a GitHub issue or PR. " +
      'Example: `create_issue_comment({ issueNumber: 1234, body: "Thanks for the report." })`. ' +
      "For progress/plan updates on the current run use report_progress instead — plan output (initial post AND revisions) is always posted via report_progress, never via this tool.",
    parameters: Comment,
    execute: execute(async ({ issueNumber, body, type: commentType }) => {
      assertTargetInScope(ctx, issueNumber, "comment on");
      const bodyWithFooter = addFooter(ctx, body);

      const result = await ctx.octokit.rest.issues.createComment({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        issue_number: issueNumber,
        body: bodyWithFooter,
      });

      ctx.toolState.wasUpdated = true;
      ctx.toolState.ownCommentIds = (ctx.toolState.ownCommentIds ?? new Set<number>()).add(
        result.data.id,
      );
      log.info(`» created comment ${result.data.id}`);

      // a standalone answer comment on the run's OWN target makes the sticky
      // progress comment redundant — record it so run-end cleanup deletes the
      // progress comment even after report_progress finalized (see runLifecycle).
      // scoped to the target so commenting on a DIFFERENT issue/PR doesn't trip it,
      // and excludes Plan comments (their own deliberate deliverable, not chrome).
      if (commentType !== "Plan" && issueNumber === ctx.payload.event.issue_number) {
        ctx.toolState.answerCommentPosted = true;
      }

      if (commentType === "Plan") {
        if (result.data.node_id) {
          await patchWorkflowRunFields(ctx, { planCommentNodeId: result.data.node_id });
        }
        // add "Implement plan" link (needs comment ID, so create-then-update)
        const customParts = [buildImplementPlanLink(ctx, issueNumber, result.data.id)];
        // match the create path's addFooter: fix double-escaped `\n`/`\t`/`\"`
        // before re-posting, so the final visible plan comment (this update
        // overwrites the create) doesn't render escape sequences literally.
        // LLM02: this Plan update bypasses addFooter, so redact here too.
        const bodyWithPlanLink = redactSecrets(replaceCommentFooter(ctx, body, customParts));

        const updateResult = await ctx.octokit.rest.issues.updateComment({
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          comment_id: result.data.id,
          body: bodyWithPlanLink,
        });
        log.info(`» updated comment ${updateResult.data.id}`);

        return {
          success: true,
          commentId: updateResult.data.id,
          url: updateResult.data.html_url,
          body: updateResult.data.body,
        };
      }

      return {
        success: true,
        commentId: result.data.id,
        url: result.data.html_url,
        body: result.data.body,
      };
    }),
  });
}

const EditComment = type({
  commentId: type.number.describe("the ID of the comment to edit"),
  body: type.string.describe("the new comment body content"),
});

/** parse the issue/PR number a comment belongs to from its API `issue_url`
 * (`https://api.github.com/repos/o/r/issues/123`). undefined when unparseable. */
function issueNumberFromUrl(url: string | undefined): number | undefined {
  const m = url?.match(/\/issues\/(\d+)(?:$|[/?#])/);
  return m ? Number(m[1]) : undefined;
}

/**
 * Whether the run wrote this comment: its progress or plan comment, one it
 * created this session, or one an ArkWarden Bot account posted with the
 * engine's footer (the app, or the workflow token's `github-actions[bot]`).
 * A person's comment, or another bot's, is never the run's.
 */
function isOwnComment(
  ctx: GitHubWriteToolContext,
  data: {
    id: number;
    body?: string | null | undefined;
    user?: { login?: string; type?: string } | null;
  },
): boolean {
  const { toolState } = ctx;
  if (data.id === toolState.progressComment?.id || data.id === toolState.existingPlanCommentId) {
    return true;
  }
  if (toolState.ownCommentIds?.has(data.id)) return true;
  const login = data.user?.login?.replace("[bot]", "");
  return (
    data.user?.type === "Bot" &&
    (isArkwarden(data.user.login) || login === "github-actions") &&
    (data.body ?? "").includes(ARKWARDEN_DIVIDER)
  );
}

/**
 * SECURITY: bind edit_issue_comment to what this run may edit. A comment id is
 * repo-global, so resolve it first: it must live on the run's scoped issue/PR
 * (an injected agent must not overwrite a comment on an UNRELATED issue/PR) and
 * it must be one the run itself wrote — a person's comment on the same PR is
 * theirs, and the app holds the permission to rewrite it. A lookup that fails
 * refuses the edit: it cannot be shown to be the run's own.
 */
async function assertCommentEditable(
  ctx: GitHubWriteToolContext,
  commentId: number,
): Promise<void> {
  let data: Awaited<ReturnType<typeof ctx.octokit.rest.issues.getComment>>["data"];
  try {
    ({ data } = await ctx.octokit.rest.issues.getComment({
      owner: ctx.repo.owner,
      repo: ctx.repo.name,
      comment_id: commentId,
    }));
  } catch (e) {
    throw new Error(
      `could not look up comment ${commentId} to confirm this run wrote it, so it was not edited: ${errorMessage(e)}`,
    );
  }
  const issueNumber = issueNumberFromUrl(data.issue_url);
  if (issueNumber !== undefined) assertTargetInScope(ctx, issueNumber, "edit a comment on");
  if (!isOwnComment(ctx, data)) {
    throw new Error(
      `comment ${commentId} was not written by this run, so it was not edited. edit_issue_comment only changes the run's own comments; post a new comment instead.`,
    );
  }
}

export function EditCommentTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "edit_issue_comment",
    description: "Edit a GitHub issue comment by its ID",
    parameters: EditComment,
    execute: execute(async ({ commentId, body }) => {
      await assertCommentEditable(ctx, commentId);
      const bodyWithFooter = addFooter(ctx, body);

      const result = await ctx.octokit.rest.issues.updateComment({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        comment_id: commentId,
        body: bodyWithFooter,
      });
      log.info(`» updated comment ${result.data.id}`);

      return {
        success: true,
        commentId: result.data.id,
        url: result.data.html_url,
        body: result.data.body,
        updatedAt: result.data.updated_at,
      };
    }),
  });
}

const ReportProgress = type({
  body: type.string.describe("the progress update content to share"),
  "target_plan_comment?": type("boolean").describe(
    "for revising an existing plan comment ONLY. set to true only when the PlanEdit checklist from select_mode tells you to (i.e. a prior plan comment was found for this issue). NEVER set on the initial plan post — the initial plan reuses the run's progress comment and is posted by calling report_progress without this flag.",
  ),
});

/**
 * Report progress to a GitHub comment.
 *
 * progressComment has three states:
 *   - undefined: no comment yet — will create one if an issue/PR target exists
 *   - object:    active comment — will update it in place via the right REST endpoint for its type
 *   - null:      deliberately deleted (e.g. after submitting a PR review) — skips silently
 *
 * The body is tracked in lastProgressBody for the job summary regardless of comment state,
 * EXCEPT for `liveProgress` (todo-tracker) writes — see the param note below.
 *
 * The "existing plan comment" path always targets a top-level issue comment (plan comments are
 * created by create_issue_comment with type:"Plan", never as review-thread replies).
 */
export function reportProgress(
  ctx: GitHubWriteToolContext,
  params: { body: string; target_plan_comment?: boolean; liveProgress?: boolean },
): Promise<ReportProgressResult> {
  // one write at a time: two parallel calls would each see "no progress comment
  // yet" and both create one.
  return serialized(ctx.toolState, "progress-comment", () => writeProgress(ctx, params));
}

type ReportProgressResult = {
  commentId?: number;
  url?: string;
  body: string;
  action: "created" | "updated" | "skipped";
};

async function writeProgress(
  ctx: GitHubWriteToolContext,
  params: { body: string; target_plan_comment?: boolean; liveProgress?: boolean },
): Promise<ReportProgressResult> {
  // LLM02: redact once at entry so every derived progress/plan body — and the
  // salvaged `lastProgressBody` / job-summary copy below — is scrubbed before it
  // becomes a durable comment. redactSecrets is idempotent + a no-op on clean text.
  const { body: rawProgressBody, target_plan_comment } = params;
  // the job summary renders this copy too, so images are defanged before it is kept
  const body = defangRemoteImages(redactSecrets(rawProgressBody));
  // `liveProgress` marks the automatic todo-tracker checklist render — a live
  // progress update, NOT the agent's deliberate final answer. such writes must
  // not record `lastProgressBody` or flip `wasUpdated`: both signal "a real
  // user-facing answer landed", and letting an auto checklist trip them masks
  // the #868 salvage (it would post the checklist instead of the real output,
  // or skip salvage entirely) and triggers stranded-comment deletion.
  if (!params.liveProgress) {
    ctx.toolState.lastProgressBody = body;
  }

  // silent events (e.g., auto-label, pr-summary Task) should never create or update progress comments.
  // the body is still tracked above for the GitHub Actions job summary.
  if (ctx.payload.event.silent) {
    return { body, action: "skipped" };
  }

  // an Import hand-off reports on its import PR; `toolState.issueNumber` is set by whatever the
  // agent last read (get_issue, checkout_pr), so it must not choose where a hand-off writes.
  // the run's scoped target decides (the triggering issue/PR, a pull-request comment's PR, an
  // Import hand-off's PR); the issue the agent last read is only a fallback, and only where it
  // is a target a bound run may write to
  const lastRead = ctx.toolState.issueNumber;
  const issueNumber =
    scopedTarget(ctx) ??
    (lastRead !== undefined && isTargetInScope(ctx, lastRead) ? lastRead : undefined);
  const isPlanMode = runMode(ctx) === "Plan";
  const apiCtx = { octokit: ctx.octokit, owner: ctx.repo.owner, repo: ctx.repo.name };

  // when editing existing plan: update the plan comment from tool state (set by select_mode)
  if (target_plan_comment === true && ctx.toolState.existingPlanCommentId === undefined) {
    log.warning("target_plan_comment requested but no existingPlanCommentId in tool state");
  }
  if (target_plan_comment === true && ctx.toolState.existingPlanCommentId !== undefined) {
    const commentId = ctx.toolState.existingPlanCommentId;
    const customParts =
      issueNumber !== undefined ? [buildImplementPlanLink(ctx, issueNumber, commentId)] : undefined;
    const bodyWithFooter = replaceCommentFooter(ctx, body, customParts);

    const result = await updateProgressComment(
      apiCtx,
      { id: commentId, type: "issue" },
      bodyWithFooter,
    );

    if (!params.liveProgress) ctx.toolState.wasUpdated = true;

    if (isPlanMode && result.node_id) {
      await patchWorkflowRunFields(ctx, { planCommentNodeId: result.node_id });
    }

    return {
      commentId: result.id,
      url: result.html_url,
      body: result.body || "",
      action: "updated",
    };
  }

  const existingComment = ctx.toolState.progressComment;

  // if we already have a progress comment, update it
  if (existingComment) {
    const customParts =
      isPlanMode && issueNumber !== undefined
        ? [buildImplementPlanLink(ctx, issueNumber, existingComment.id)]
        : undefined;

    const bodyWithFooter = replaceCommentFooter(ctx, body, customParts);

    // a review-reply progress comment (seeded by the dispatch path) can become
    // stale before final delivery — the thread is deleted or otherwise
    // unreachable, so updateProgressComment 404s. rather than fail an
    // already-completed run, fall back to a fresh top-level comment on the PR
    // and retarget future writes there.
    let result: Awaited<ReturnType<typeof updateProgressComment>>;
    try {
      result = await updateProgressComment(apiCtx, existingComment, bodyWithFooter);
    } catch (error) {
      // only a deliberate write to a stale review-reply comment falls back. a
      // liveProgress (todo-tracker) 404 rethrows — it must never create a
      // user-facing comment, and the next deliberate report_progress recovers.
      if (
        params.liveProgress ||
        existingComment.type !== "review" ||
        !isNotFoundError(error) ||
        issueNumber === undefined
      ) {
        throw error;
      }
      log.warning(
        `progress review comment ${existingComment.id} is gone (404); posting a top-level comment on #${issueNumber} instead`,
      );
      const created = await createProgressComment(
        apiCtx,
        { kind: "issue", issueNumber },
        bodyWithFooter,
      );
      ctx.toolState.progressComment = created.comment;
      if (!params.liveProgress) ctx.toolState.wasUpdated = true;
      return {
        commentId: created.comment.id,
        url: created.html_url,
        body: created.body || "",
        action: "created",
      };
    }

    if (!params.liveProgress) ctx.toolState.wasUpdated = true;

    if (isPlanMode && result.node_id) {
      await patchWorkflowRunFields(ctx, { planCommentNodeId: result.node_id });
    }

    return {
      commentId: result.id,
      url: result.html_url,
      body: result.body || "",
      action: "updated",
    };
  }

  // null = progress comment was deleted by stranded-comment cleanup in main.ts
  if (existingComment === null) {
    return { body, action: "skipped" };
  }

  // no existing comment - need an issue/PR to create one on
  // use fallback chain: dynamically set context > event payload
  if (issueNumber === undefined) {
    // no-op: no comment target (e.g., workflow_dispatch events)
    // body is already tracked for job summary
    return { body, action: "skipped" };
  }

  // for new comments, we need to create first, then update with Plan link if in Plan mode
  // self-created progress comments are always top-level issue comments — review-reply
  // progress comments only originate from the dispatch path and arrive pre-created.
  const initialBody = addFooter(ctx, body);
  const created = await createProgressComment(apiCtx, { kind: "issue", issueNumber }, initialBody);

  ctx.toolState.progressComment = created.comment;
  if (!params.liveProgress) ctx.toolState.wasUpdated = true;

  // if Plan mode, update the comment to add the "Implement plan" link
  if (isPlanMode) {
    const customParts = [buildImplementPlanLink(ctx, issueNumber, created.comment.id)];
    const bodyWithPlanLink = replaceCommentFooter(ctx, body, customParts);

    const updateResult = await updateProgressComment(apiCtx, created.comment, bodyWithPlanLink);

    if (updateResult.node_id) {
      await patchWorkflowRunFields(ctx, { planCommentNodeId: updateResult.node_id });
    }

    return {
      commentId: updateResult.id,
      url: updateResult.html_url,
      body: updateResult.body || "",
      action: "created",
    };
  }

  return {
    commentId: created.comment.id,
    url: created.html_url,
    body: created.body || "",
    action: "created",
  };
}

export function ReportProgressTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    // exempt: the run's own single status comment on the thread that started it, and how a run that read outsider text still reports its outcome.
    reach: "github-exempt",
    name: "report_progress",
    description:
      "Share progress on the associated GitHub issue/PR. The first call creates a comment; subsequent calls update it in place. " +
      'Example: `report_progress({ body: "Implemented the auth check and added tests." })`. ' +
      "Call this at the end of every run with a brief final summary (1-3 sentences) unless the mode guidance instructs otherwise. The current task list is automatically appended in a collapsible section — do not restate individual steps.",
    parameters: ReportProgress,
    execute: execute(async (params) => {
      let body = params.body;

      // for non-plan calls: stop auto-updates, wait for in-flight writes to settle,
      // then append completed task list collapsible
      if (!params.target_plan_comment && ctx.toolState.todoTracker) {
        ctx.toolState.todoTracker.cancel();
        await ctx.toolState.todoTracker.settled();
        const collapsible = ctx.toolState.todoTracker.renderCollapsible({
          completeInProgress: true,
        });
        if (collapsible) {
          body = `${body}\n\n${collapsible}`;
        }
      }

      const reportParams: { body: string; target_plan_comment?: boolean } = { body };
      if (params.target_plan_comment !== undefined) {
        reportParams.target_plan_comment = params.target_plan_comment;
      }
      const result = await reportProgress(ctx, reportParams);

      if (result.action === "skipped") {
        return {
          success: true,
          message:
            "progress recorded (no GitHub comment created - this may occur for workflow_dispatch events or when there is no associated issue/PR)",
        };
      }

      if (result.commentId !== undefined) {
        log.info(`» ${result.action} comment ${result.commentId}`);
      }

      if (!params.target_plan_comment) {
        ctx.toolState.finalSummaryWritten = true;
      }

      // ACT-1 — mirror the narration to the dashboard's live feed. Deliberately
      // the agent's OWN progress text rather than a second, engine-authored
      // stream: it is already written for a human, already the thing the PR
      // comment shows, and adding it here needs no new prompt surface. The plan
      // comment is excluded — a plan is a document being revised, not progress.
      if (!params.target_plan_comment) {
        // the same scrub the PR comment gets: the feed is stored and shown to org members
        emitActivity(ctx, { phase: "progress", message: redactSecrets(params.body) });
      }

      return {
        success: true,
        ...result,
      };
    }),
  });
}

/**
 * Delete the progress comment if it exists.
 * Used by main.ts for stranded-comment cleanup (orphaned "Leaping into action" or
 * checklist left by the todo tracker when the agent didn't call report_progress).
 * Sets progressComment to null so subsequent report_progress calls are no-ops.
 */
export async function deleteProgressComment(ctx: GitHubWriteToolContext): Promise<boolean> {
  const existing = ctx.toolState.progressComment;
  if (!existing) {
    return false;
  }

  try {
    await deleteProgressCommentApi(
      { octokit: ctx.octokit, owner: ctx.repo.owner, repo: ctx.repo.name },
      existing,
    );
  } catch (error) {
    // ignore 404 - comment already deleted
    if (!isNotFoundError(error)) throw error;
  }

  // set to null (not undefined) so report_progress skips instead of creating a new comment
  ctx.toolState.progressComment = null;

  return true;
}

const ReplyToReviewComment = type({
  pull_number: type.number.describe("the pull request number"),
  comment_id: type.number.describe("the ID of the review comment to reply to"),
  body: type.string.describe(
    "extremely brief reply (1 sentence max) explaining what was fixed, e.g. 'Fixed by renaming to X' or 'Added null check'",
  ),
});

/**
 * decision returned by `duplicateReplyDecision` when a session has already
 * posted an identical reply to the same parent review comment.
 */
export interface DuplicateReplyDecision {
  kind: "already-replied";
  commentId: number;
  url: string | undefined;
  reason: string;
}

/**
 * decide whether a second reply_to_review_comment call in the same session
 * is a duplicate of an earlier reply to the same parent comment.
 *
 * the agent is instructed to call reply_to_review_comment exactly once per
 * parent comment per AddressReviews session, but in practice it sometimes
 * emits the same call twice. PR #610 reproduced this with Kimi K2:
 * identical body posted 3 seconds apart, only one tool_use event in the
 * agent log. the second post is always redundant and clutters the PR thread.
 *
 * we key on (comment_id, bodyWithFooter) so a legitimate follow-up reply
 * with different content still goes through. within a single run the
 * footer is constant (workflow run + model + jobId), so byte-equal bodies
 * catch the stutter without blocking real follow-ups.
 *
 * mirrors the shape of `duplicateReviewDecision` in mcp/review.ts.
 */
export function duplicateReplyDecision(params: {
  existing: { commentId: number; url: string | undefined; bodyWithFooter: string } | undefined;
  bodyWithFooter: string;
}): DuplicateReplyDecision | null {
  const existing = params.existing;
  if (!existing) return null;
  if (existing.bodyWithFooter !== params.bodyWithFooter) return null;
  return {
    kind: "already-replied",
    commentId: existing.commentId,
    url: existing.url,
    reason: `reply ${existing.commentId} with identical body was already posted in this session; ignoring duplicate call`,
  };
}

export function ReplyToReviewCommentTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    // exempt: review output on the pull request under review, bound by assertTargetInScope; review modes read outsider text by design.
    reach: "github-exempt",
    name: "reply_to_review_comment",
    description:
      "Reply to a PR review comment thread (NOT issue comments — this only works for inline review comments on PR diffs). " +
      'Example: `reply_to_review_comment({ pull_number: 1234, comment_id: 567890, body: "Fixed by adding a null check." })`. ' +
      "Call exactly ONCE per parent comment you address in AddressReviews mode — duplicate calls with the same body are a no-op. Keep replies extremely brief (1 sentence max).",
    parameters: ReplyToReviewComment,
    execute: execute(
      ({ pull_number, comment_id, body }) =>
        // the duplicate check below awaits a GitHub call before it records the
        // reply, so identical parallel calls are run one after the other.
        serialized(ctx.toolState, "review-reply", async () => {
          assertTargetInScope(ctx, pull_number, "reply to a review comment on");
          const bodyWithFooter = addFooter(ctx, body);

          // guard against duplicate reply submissions in the same session.
          // see duplicateReplyDecision for the rationale.
          const dup = duplicateReplyDecision({
            existing: ctx.toolState.reviewReplies?.get(comment_id),
            bodyWithFooter,
          });
          if (dup) {
            log.info(`skipping duplicate review reply: ${dup.reason}`);
            return {
              success: true,
              skipped: true,
              reason: dup.reason,
              commentId: dup.commentId,
              url: dup.url,
            };
          }

          const result = await ctx.octokit.rest.pulls.createReplyForReviewComment({
            owner: ctx.repo.owner,
            repo: ctx.repo.name,
            pull_number,
            comment_id,
            body: bodyWithFooter,
          });
          log.info(`» created review comment ${result.data.id} (in reply to ${comment_id})`);

          // mark progress as updated so error reporting + run-result handling know
          // a substantive write happened (used by reportErrorToComment / handleAgentResult)
          ctx.toolState.wasUpdated = true;

          // record this reply for in-session dedupe of subsequent identical calls.
          ctx.toolState.reviewReplies ??= new Map();
          ctx.toolState.reviewReplies.set(comment_id, {
            commentId: result.data.id,
            url: result.data.html_url,
            bodyWithFooter,
          });

          return {
            success: true,
            commentId: result.data.id,
            url: result.data.html_url,
            body: result.data.body,
            in_reply_to_id: result.data.in_reply_to_id,
          };
        }),
      "reply_to_review_comment",
    ),
  });
}
