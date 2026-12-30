import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  countLinesInRanges,
  getDiffCoverageBreakdown,
  renderDiffCoverageBreakdown,
} from "@arkwarden/ci/diffCoverage";
import { errorMessage } from "@arkwarden/core/errors";
import { retry } from "@arkwarden/core/retry";
import { resolveWithinCwd } from "@arkwarden/sandbox/pathSafety";
import { resolveRepoRoot } from "@arkwarden/sandbox/runner";
import type { RestEndpointMethodTypes } from "@octokit/rest";
import { type } from "arktype";
import { PRODUCT_NAME } from "#app/brand";
import { formatMcpToolRef } from "#app/external";
import { scaffoldingStrings } from "#app/i18n/scaffolding";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { deleteProgressComment } from "#app/mcp/comment";
import {
  auditComments,
  auditReportOrUndefined,
  claimsBlockingSeverity,
  FindingAudit,
  formatWithheldFindingsNote,
  leadingMarker,
  type WithheldFinding,
} from "#app/mcp/findingAudit";
import { defangRemoteImages } from "#app/mcp/remoteImages";
import { reproveStaleSuggestions } from "#app/mcp/reproveSuggestions";
import {
  commentableLinesForFile,
  formatReanchoredNote,
  reanchorComments,
} from "#app/mcp/reviewAnchor";
import {
  foldedFindingsStillIntroduced,
  formatOverflowNote,
  limitInlineComments,
} from "#app/mcp/reviewCommentLimit";
import { listOpenArkwardenThreads, type OpenArkwardenThread } from "#app/mcp/reviewComments";
import {
  type DuplicateComment,
  formatDuplicateCommentsNote,
  gistOf,
  partitionDuplicateComments,
  type ThreadSpan,
} from "#app/mcp/reviewDedup";
import { findingKeysIn, neutralizeEngineSyntax, renderCommentMarker } from "#app/mcp/reviewMarkers";
import {
  type CommentKind,
  classifyComments,
  type Dismissal,
  provenanceLine,
  renderReviewSummarySection,
  renderReviewVerdict,
  renderSuggestion,
  unaddressedFindings,
} from "#app/mcp/reviewProvenance";
import { assertTargetInScope, scopedTarget } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import {
  proveSuggestions,
  type SuggestionCandidate,
  type SuggestionProof,
} from "#app/mcp/suggestionProver";
import { deltaVerdict } from "#app/mcp/terraform/deltaSummary";
import { gateScanContext } from "#app/mcp/terraform/gateScanSession";
import { renderReviewDiagram } from "#app/mcp/terraform/reviewDiagram";
import { gateNotVerified, scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  findingKey,
  type GateDelta,
  needsPermissionLookup,
  type Severity,
  scanForProof,
} from "#app/scan/index";
import type { CommentableLines } from "#app/toolState";
import { log } from "#app/utils/cli";
import { getApiUrl, isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { isArkwarden } from "#app/utils/config/payload";
import { fixDoubleEscapedString } from "#app/utils/fixDoubleEscapedString";
import { APPLY_COMMAND } from "#app/utils/github/applyCommand";
import { ARKWARDEN_DIVIDER, buildArkwardenFooter } from "#app/utils/github/buildArkwardenFooter";
import { patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";
import { hasWriteRole } from "#app/utils/github/repositoryRole";
import { runnerEnv } from "#app/utils/processEnv";
import { redactSecrets } from "#app/utils/redact";
import { COUNTS_ONLY_NOTE, disclosureOf, findingDetailsShown } from "#app/utils/run/findingDetails";

export type { CommentableLines };

function getHttpStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const status = (err as Record<string, unknown>).status;
  return typeof status === "number" ? status : undefined;
}

/**
 * detect GitHub's generic server-side 422 ("An internal error occurred,
 * please try again.") that sometimes fires on `POST /pulls/{n}/reviews`.
 *
 * the body is stable across occurrences and distinct from every other 422
 * cause we care about (anchor validation, body length, malformed suggestion
 * blocks) — those all cite the specific problem. treating this as a
 * transient server error unlocks bounded in-tool retry instead of surfacing
 * it to the agent with the generic "likely causes (1)(2)(3)" prompt, which
 * induces whack-a-mole comment dropping on content that was never the issue.
 */
export function isTransientReviewError(err: unknown): boolean {
  if (getHttpStatus(err) !== 422) return false;
  const msg = errorMessage(err);
  return /internal error occurred, please try again/i.test(msg);
}

// backoff schedule for transient GitHub 422 "internal error" responses on the
// reviews endpoint. 3 attempts total (initial + 2 retries) with 1s/3s delays
// — most transient GH errors clear within a few seconds, and longer delays
// push review submission past agent-perceived responsiveness.
const TRANSIENT_REVIEW_RETRY_DELAYS_MS = [1_000, 3_000];

type PullFile = RestEndpointMethodTypes["pulls"]["listFiles"]["response"]["data"][number];

export async function buildCommentableMap(
  ctx: GitHubWriteToolContext,
  pullNumber: number,
): Promise<Map<string, CommentableLines>> {
  // prefer the snapshot captured by checkout_pr — it matches the diff GitHub
  // will anchor to (commit_id=checkoutSha). refetching via listFiles at review
  // time gives the LATEST PR state, which can drift from what the agent
  // actually reviewed if the PR was updated mid-run.
  //
  // only reuse the cache if it was built for THIS pull request AND for the
  // sha we will anchor the review to. a second checkout_pr that bumps
  // checkoutSha but fails before repopulating the cache (e.g., listFiles 5xx)
  // would otherwise leave a stale snapshot keyed to the right PR number but
  // the wrong sha, silently mis-validating comments.
  const cached = ctx.toolState.commentableLinesByFile;
  const cachedFor = ctx.toolState.commentableLinesPullNumber;
  const cachedSha = ctx.toolState.commentableLinesCheckoutSha;
  const currentSha = ctx.toolState.checkoutSha;
  if (cached && cachedFor === pullNumber && cachedSha && cachedSha === currentSha) return cached;

  const files: PullFile[] = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listFiles, {
    owner: ctx.repo.owner,
    repo: ctx.repo.name,
    pull_number: pullNumber,
    per_page: 100,
  });
  const map = new Map<string, CommentableLines>();
  for (const file of files) {
    map.set(file.filename, commentableLinesForFile(file.patch));
  }
  return map;
}

export type ReviewCommentInput = NonNullable<
  RestEndpointMethodTypes["pulls"]["createReview"]["parameters"]["comments"]
>[number];

export interface DroppedComment {
  path: string;
  line: number;
  startLine?: number | undefined;
  side: "LEFT" | "RIGHT";
  reason: string;
  /** a scanner finding's comment that could not be posted: what it said first, and the marker(s) it
   *  carried, so the note keeps the finding and a later approval is held for it */
  gist?: string | undefined;
  findingKeys?: string[] | undefined;
}

export function validateInlineComments(
  comments: ReviewCommentInput[],
  map: Map<string, CommentableLines>,
): { valid: ReviewCommentInput[]; dropped: DroppedComment[] } {
  const valid: ReviewCommentInput[] = [];
  const dropped: DroppedComment[] = [];
  for (const c of comments) {
    const side = c.side === "LEFT" ? "LEFT" : "RIGHT";
    const line = c.line ?? 0;
    const startLine = c.start_line ?? line;
    const lines = map.get(c.path);
    const record = (reason: string): void => {
      const entry: DroppedComment = { path: c.path, line, side, reason };
      if (c.start_line != null) entry.startLine = c.start_line;
      const keys = findingKeysIn(c.body ?? "");
      if (keys.length > 0) {
        entry.findingKeys = keys;
        const gist = gistOf(c.body);
        if (gist) entry.gist = gist;
      }
      dropped.push(entry);
    };
    if (!lines) {
      record(`file not in PR diff`);
      continue;
    }
    if (lines.LEFT.size === 0 && lines.RIGHT.size === 0) {
      // file is in the PR but has no textual patch — usually binary, a
      // pure rename with no content change, or a mode-only change. GitHub
      // won't accept inline comments on these regardless of line number.
      record(`file has no textual diff (binary, pure rename, or mode change)`);
      continue;
    }
    const anchors = lines[side];
    if (!anchors.has(line)) {
      record(`line ${line} (${side}) is not inside a diff hunk`);
      continue;
    }
    // GitHub requires start_line <= line. both anchors could be valid but
    // inverted (e.g. start=44, line=42) — GitHub 422s with "invalid line
    // numbers". catch it here so the agent sees a precise reason.
    if (c.start_line != null && c.start_line > line) {
      record(
        `start_line ${c.start_line} is after line ${line} — ranges must satisfy start_line <= line`,
      );
      continue;
    }
    if (startLine !== line && !anchors.has(startLine)) {
      record(`start_line ${startLine} (${side}) is not inside a diff hunk`);
      continue;
    }
    valid.push(c);
  }
  return { valid, dropped };
}

// cap the detail list so a pathological run (agent emits hundreds of invalid
// comments on a huge PR) doesn't push the review body past GitHub's ~65KB
// limit and fail the whole submission with a body-too-long 422.
export const MAX_DROPPED_COMMENT_LINES = 50;

/**
 * reason a create_pull_request_review call should be skipped without hitting
 * GitHub. returned by reviewSkipDecision; null means submit normally.
 */
export type ReviewSkipDecision =
  | { kind: "no-issues"; reason: string }
  | { kind: "empty-downgraded-approve"; reason: string }
  | { kind: "empty-request-changes"; reason: string };

/**
 * decision returned by duplicateReviewDecision when a session has already
 * submitted a review and the current call would be a duplicate.
 */
export type DuplicateReviewDecision = {
  kind: "already-submitted";
  reviewId: number;
  reason: string;
};

/**
 * decide whether a second create_pull_request_review call in the same session
 * is a duplicate of an earlier submission.
 *
 * the agent is instructed to call create_pull_request_review exactly once per
 * Review-mode session (see src/modes/review.ts), but in practice it sometimes
 * submits twice — once with substantive feedback, then again with the
 * canonical "No new issues found." body when the prompt's branch logic
 * re-classifies non-blocking observations. the second submission is
 * always redundant: the first review is the record, and the duplicate just
 * adds noise to the PR.
 *
 * legitimate follow-up reviews after new commits ARE allowed: when the agent
 * re-runs checkout_pr to fetch the new commits, checkoutSha advances past the
 * previously reviewed sha, so any call where checkoutSha has moved past the
 * prior reviewedSha is a real follow-up and goes through. anything else — same
 * sha (including an immediate re-submit that skipped checkout_pr), or no
 * checkoutSha to compare against — is a duplicate.
 */
export function duplicateReviewDecision(params: {
  existing: { id: number; reviewedSha: string | undefined } | undefined;
  currentCheckoutSha: string | undefined;
}): DuplicateReviewDecision | null {
  const existing = params.existing;
  if (!existing) return null;
  // checkoutSha advanced past the prior reviewed sha — legitimate follow-up
  // (e.g. after checkout_pr re-fetched new commits the agent was nudged to
  // pull). only treat as a duplicate when we cannot prove the SHA moved.
  if (
    params.currentCheckoutSha &&
    existing.reviewedSha &&
    params.currentCheckoutSha !== existing.reviewedSha
  ) {
    return null;
  }
  return {
    kind: "already-submitted",
    reviewId: existing.id,
    reason: `review ${existing.id} was already submitted in this session; ignoring duplicate call (call \`checkout_pr\` again first if new commits were pushed)`,
  };
}

/**
 * Verdict markers the review prompt mandates as the FIRST characters of a
 * review body (see `src/modes/review.ts`). Their presence is the cheapest
 * reliable proof that a body is a real review rather than a probe payload.
 */
const VERDICT_MARKERS = ["> ✅", "> ℹ️", "> [!IMPORTANT]", "> [!CAUTION]"];

/**
 * Shortest body accepted without a verdict marker. The margin is thin on
 * purpose: upstream's incident data puts the longest observed placeholder at
 * `Simple review body` (18) and the shortest legitimate body at
 * `No new issues found.` (20, which GPT emits bare). A higher floor refuses
 * real reviews.
 */
const MIN_UNMARKED_BODY_LENGTH = 20;

/**
 * Placeholder wording that clears the length floor — `test retry placeholder`
 * is 22 chars. Matched only against SHORT unmarked bodies, so a real review
 * discussing a test file is never at risk.
 */
const PLACEHOLDER_PATTERN = /\b(test|testing|placeholder|temp|foo|bar|asdf|dummy|sample)\b/i;

/** bodies below this length are scanned for placeholder wording. */
const PLACEHOLDER_SCAN_LENGTH = 50;

/**
 * Reject placeholder review bodies at the tool boundary.
 *
 * Every successful `create_pull_request_review` call posts a permanent,
 * publicly visible review that no tool we expose can retract
 * (`edit_issue_comment` 404s on a review id). A weak model that cannot get a
 * real submission through eventually PROBES the tool with a minimal payload to
 * test whether it works at all — `test`, `test body`, `placeholder`, `foo` —
 * and that probe lands on a contributor's PR. Upstream #1057 traced 27 such
 * reviews across 10 public repos. The tool description already says never to
 * submit test reviews; a prompt instruction is not a control.
 *
 * A body carrying a verdict marker is always accepted — `> ✅ No new issues
 * found.` is a legitimate 24-char review.
 */
export function isDegenerateReviewBody(body: string): boolean {
  const trimmed = body.trim();
  if (VERDICT_MARKERS.some((marker) => trimmed.startsWith(marker))) return false;
  if (trimmed.length < MIN_UNMARKED_BODY_LENGTH) return true;
  return trimmed.length < PLACEHOLDER_SCAN_LENGTH && PLACEHOLDER_PATTERN.test(trimmed);
}

/**
 * decide whether to skip a review submission before any network call.
 *
 * GitHub rejects `event: "COMMENT"` reviews with no body and no inline comments
 * with HTTP 422 "Unprocessable Entity". two paths produce that shape:
 *
 *   1. `!approved` + empty body/comments: agent's "no issues found" result.
 *      skipping preserves the agent's intent (nothing to post is a fine
 *      outcome for a review run) without a spurious 422.
 *      this shape is AMBIGUOUS: it is equally the signature of a weak model
 *      that meant to submit a real review but dropped `body` from the tool
 *      call. the skip reason must therefore describe the empty PAYLOAD, not
 *      assert an empty VERDICT — a reason reading "no issues found" reads as
 *      success to the agent, so it retries blind, and upstream #1057 saw a
 *      model loop ~15 times against that wording before probing the tool with
 *      `body: "test"`. that probe posted permanently to a contributor's PR.
 *   2. `approved` + `!prApproveEnabled` + empty body/comments: the runtime
 *      downgrades APPROVE to COMMENT when prApproveEnabled is off, and the
 *      resulting empty-COMMENT is exactly the shape GitHub 422s. skipping
 *      here surfaces the cause (downgrade + nothing to say) instead of an
 *      opaque 422 the agent can't recover from.
 *
 * legitimate bare approvals (`approved` + `prApproveEnabled`, no body/comments)
 * are never skipped — GitHub accepts empty APPROVE reviews and the approval
 * stamp itself is the review's content.
 *
 * a contentless `request_changes` is always skipped: a blocking verdict with no
 * body and no inline comments tells the author nothing about what must change,
 * and (when downgraded to COMMENT) is the empty-COMMENT shape GitHub 422s.
 */
export function reviewSkipDecision(params: {
  approved: boolean;
  requestChanges?: boolean;
  body: string | null | undefined;
  hasComments: boolean;
  /** the engine writes the review's verdict and summary itself (a customer-PR review with a scan delta) */
  hasEngineBody?: boolean;
  prApproveEnabled: boolean;
}): ReviewSkipDecision | null {
  if (params.body || params.hasComments || params.hasEngineBody) return null;
  if (params.requestChanges) {
    return {
      kind: "empty-request-changes",
      reason:
        "request_changes needs a body or inline comments describing what must change — nothing to post",
    };
  }
  if (!params.approved) {
    return {
      kind: "no-issues",
      reason:
        "this call carried neither `body` nor `comments`, so nothing was posted. " +
        "if you found no issues, you are done — do not call this tool again. " +
        "if you meant to submit a review, the `body` parameter was missing from your tool call: " +
        "resend it with `body` set to the full review text. " +
        "if a resend drops `body` again, do not keep retrying and do not probe with placeholder text — " +
        "write the review into `create_issue_comment` instead, which takes the same text under a " +
        "smaller schema and is editable after posting. " +
        "every successful call here posts a permanent, publicly visible review.",
    };
  }
  if (!params.prApproveEnabled) {
    return {
      kind: "empty-downgraded-approve",
      reason:
        "approve requested but prApproveEnabled is disabled; no feedback body or comments to post as a COMMENT review instead",
    };
  }
  return null;
}

/** the repository roles that are write access */
/**
 * May a binding review verdict (APPROVE, REQUEST_CHANGES) be submitted on this pull request?
 * Only when its head is in the repository it is opened against (not a fork, and not a head
 * repository that was deleted) and its author can write to it: the owner, or a member or
 * collaborator whose repository permission the API confirms. `MEMBER` and `COLLABORATOR` alone
 * are not write access (a read-only organisation member and a triage collaborator hold them),
 * the same rule `triggerTrust.ts` applies to who may start a privileged run. The facts come
 * from the pull request itself and the permission API; a pull request or permission that
 * cannot be read is refused.
 */
async function bindingVerdictAllowed(
  readPr: () => Promise<{
    head: { repo?: { full_name?: string } | null };
    base: { repo?: { full_name?: string } | null };
    author_association?: string;
    user?: { login?: string | null } | null;
  }>,
  repo: { owner: string; name: string },
  pullNumber: number,
  canWrite: (username: string) => Promise<boolean | undefined>,
): Promise<boolean> {
  try {
    const pr = await readPr();
    const head = pr.head?.repo?.full_name;
    const base = pr.base?.repo?.full_name ?? `${repo.owner}/${repo.name}`;
    if (!head || head.toLowerCase() !== base.toLowerCase()) {
      log.info(`#${pullNumber} comes from a fork: no binding verdict`);
      return false;
    }
    const association = pr.author_association ?? "";
    if (association !== "OWNER") {
      const login = pr.user?.login;
      if (!needsPermissionLookup(association) || !login) {
        log.info(
          `#${pullNumber} was opened by someone with no standing here (${association || "unknown"}): no binding verdict`,
        );
        return false;
      }
      const writes = await canWrite(login);
      if (writes !== true) {
        log.info(
          `#${pullNumber} was opened by a ${association.toLowerCase()} without confirmed write access (${writes === undefined ? "permission not readable" : "no write role"}): no binding verdict`,
        );
        return false;
      }
    }
    return true;
  } catch (err) {
    log.info(`could not read #${pullNumber} to judge a binding verdict (${errorMessage(err)})`);
    return false;
  }
}

/**
 * The note on the inline comments that could not be posted. A dropped comment missed the
 * diff, so it may be about anything in the tree: with `named` false (a run whose `details`
 * keeps the backlog counted) the note counts them and names no file, line or finding.
 */
export function formatDroppedCommentsNote(dropped: DroppedComment[], named = true): string {
  if (!named) {
    return (
      `\n\n---\n\n` +
      `**Note:** ${dropped.length} inline comment(s) dropped because they could not be posted as written. ` +
      COUNTS_ONLY_NOTE
    );
  }
  const renderEntry = (d: DroppedComment): string => {
    const range =
      d.startLine != null && d.startLine !== d.line ? `${d.startLine}-${d.line}` : `${d.line}`;
    const finding = d.findingKeys?.length
      ? `${d.gist ? `\n      finding: ${d.gist}` : ""} ${d.findingKeys
          .map((key) => renderCommentMarker({ kind: "finding", key, proven: false }))
          .join(" ")}`
      : "";
    return `- \`${d.path}:${range}\` (${d.side}) — ${d.reason}${finding}`;
  };
  const shown = dropped.slice(0, MAX_DROPPED_COMMENT_LINES).map(renderEntry);
  const remainder = dropped.length - shown.length;
  if (remainder > 0) shown.push(`- …and ${remainder} more dropped comment(s) not shown`);
  return (
    `\n\n---\n\n` +
    `**Note:** ${dropped.length} inline comment(s) dropped because they could not be posted as written:\n` +
    shown.join("\n")
  );
}

/**
 * The body of a review under `details: counts`, which names no finding, the ones the pull
 * request introduced included: how many inline comments the review held and how many claimed a
 * blocking severity, and with a base comparison its counts and gate. It replaces the agent's own
 * body, which may name anything, and the review posts no inline comment.
 */
function countedReviewBody(input: {
  comments: number;
  blocking: number;
  delta?: GateDelta | undefined;
  gatePasses?: boolean | undefined;
  notVerified?: boolean | undefined;
}): string {
  const lines = [
    `**${PRODUCT_NAME} review:** ${input.comments} inline comment(s) on lines this pull request ` +
      `changed, ${input.blocking} of them blocking.`,
  ];
  if (input.delta) {
    const { delta } = input;
    lines.push(
      "",
      "| Introduced | Resolved | Unchanged | Gate |",
      "| ---: | ---: | ---: | --- |",
      `| ${delta.introduced.length} | ${delta.resolved.length} | ${delta.unchanged.length} | ${input.gatePasses ? (input.notVerified ? "⚠️ Not verified" : "✅ pass") : "❌ fail"} |`,
    );
  }
  lines.push("", `> ${COUNTS_ONLY_NOTE}`);
  return lines.join("\n");
}

/**
 * The comments a review whose `details` keeps the backlog counted may not post: each cites a
 * `finding_id` that no base comparison shows this pull request introduced, so it names a finding
 * that was already there (or one nobody can place).
 */
function backlogComments<T extends { finding_id?: string | undefined }>(
  comments: readonly T[],
  delta: GateDelta | undefined,
): T[] {
  const introduced = new Set(delta?.introduced.map((f) => f.concern.id));
  return comments.filter((c) => c.finding_id !== undefined && !introduced.has(c.finding_id));
}

/**
 * A dismissal as both review tools take it: one finding or several sharing a
 * reason. Each tool accepts both forms, so a model that learnt one from the
 * other is not rejected for it.
 */
const DismissalInput = type({
  "finding_id?": type.string.describe("the `finding_id` from review_scan_delta"),
  "finding_ids?": type.string
    .array()
    .describe("several `finding_id`s from review_scan_delta that share this reason"),
  reason: type.string.describe(
    "why this introduced finding needs no comment — e.g. mitigated by a named sibling resource, or a false positive for a stated reason. Shown to the author in the review summary.",
  ),
});

/** One inline comment of a review, as `create_pull_request_review` and `stage_review` take it. */
const ReviewComment = type({
  path: type.string.describe(
    "The file path to comment on (relative to repo root). Must be a file that appears in the PR diff.",
  ),
  line: type.number.describe(
    "Line number to comment on. For multi-line ranges, this is the end line. Use NEW column from diff format. Must sit inside a `@@` hunk in the PR diff — anchors on context-only or untouched lines are dropped silently (the rest of the review still posts; dropped entries are reported under `droppedComments` in the response).",
  ),
  side: type
    .enumerated("LEFT", "RIGHT")
    .describe(
      "Side of the diff: LEFT (old code, lines starting with -) or RIGHT (new code, lines starting with + or unchanged). Defaults to RIGHT.",
    )
    .optional(),
  body: type.string
    .describe("Explanatory comment text (optional if suggestion is provided)")
    .optional(),
  suggestion: type.string
    .describe(
      "Full replacement code for the line range [start_line, line]. MUST preserve the exact indentation of the original code.",
    )
    .optional(),
  start_line: type.number
    .describe(
      "Start line for multi-line comment ranges. Omit for single-line comments. The range [start_line, line] defines which lines a suggestion replaces. Both `start_line` and `line` must sit inside the same `@@` hunk — a `start_line` outside the hunk causes the whole comment to be dropped even when `line` is valid. If you need to comment on context just above/below a hunk, shrink the range to a single line that is provably modified.",
    )
    .optional(),
  existing_code: type.string
    .describe(
      "The exact text of the lines [start_line, line], copied verbatim from the diff. ALWAYS pass this: it is the recovery path for a wrong line number. If the anchor misses the diff, the comment is re-anchored to where this text occurs, so the finding posts instead of being dropped. Recovery needs the text to be unique in that file's diff; a snippet matching several places is ambiguous and drops as before.",
    )
    .optional(),
  finding_id: type.string
    .describe(
      "Customer-PR reviews only: the `finding_id` of the introduced finding (from review_scan_delta) this comment explains. It makes the comment SCANNER-BACKED — the tool adds the scanner, rule and controls, and re-scans any `suggestion` before offering it as committable. Omit it for a finding the scanners did not raise; that comment is labelled a review judgement.",
    )
    .optional(),
  audit: FindingAudit.describe(
    "REQUIRED for any 🚨/⚠️ finding: the pre-post audit, filled from your verification pass. The tool computes the severity from these inputs and puts its marker (🚨 critical/high, ⚠️ medium, ℹ️ low) at the front of the comment — do not rely on the one you wrote. A finding that FAILS a coherence rule, or cites a resource the file does not declare, is withheld and listed in a collapsed block instead of posted. Omit for nits and ℹ️ notes.",
  ).optional(),
});
type SubmittedComment = typeof ReviewComment.infer;

// one-shot review tool
const CreatePullRequestReview = type({
  pull_number: type.number.describe("The pull request number to review"),
  // REQUIRED on purpose, not because an empty review is invalid — pass "" for
  // that. Models emitting tool calls under a broken constrained decoder drop
  // OPTIONAL parameters and keep required ones; in upstream #1057's incident
  // log every required parameter survived and this one, while optional,
  // vanished ~15 calls running. Required-ness is the only pressure that held.
  body: type.string.describe(
    "1-2 sentence high-level summary with urgency level, critical callouts, and feedback about code outside the diff. Specific feedback on diff lines goes in 'comments' array. ALWAYS pass this parameter — pass an empty string \"\" when approving with no commentary, never omit it.",
  ),
  approved: type.boolean
    .describe(
      `Set to true to submit as an approval. Use for \`> ✅ No new issues found.\` reviews where the PR is mergeable as-is and nothing in the body warrants code changes — approving also suppresses the Fix-button footer affordance so users don't dispatch a fix run on non-actionable feedback. Reserve approved: false for \`> ℹ️ ...\` (minor suggestions inline). Defaults to false (comment-only review). Mutually exclusive with request_changes. Approval is REJECTED while any unresolved ${PRODUCT_NAME} review thread remains open on the PR (not just the latest commit's diff): resolve the threads the current code addresses (reply + resolve_review_thread) first, or submit a non-approving review if a real issue remains.`,
    )
    .optional(),
  request_changes: type.boolean
    .describe(
      "Set to true to submit as a blocking REQUEST_CHANGES review — a binding verdict that a required-reviews branch-protection gate treats as 'changes requested'. Use for `> [!IMPORTANT]` (recommended changes) and `> [!CAUTION]` (critical, security/state-destroying) reviews where the PR must not merge as-is. Requires a body or inline comments explaining what must change. Mutually exclusive with approved. Like approved, it is governed by the run's approval capability — when disabled it downgrades to a COMMENT review so the feedback still posts.",
    )
    .optional(),
  commit_id: type.string
    .describe(
      "Optional SHA of the commit being reviewed. Defaults to latest. Must be the FULL 40-character SHA — abbreviated SHAs are rejected by GitHub with `422 Unprocessable Entity`. The PR-synchronize event payload's `head_sha` is already full-length.",
    )
    .optional(),
  comments: ReviewComment.array()
    .describe(
      "Inline comments on lines within diff hunks. Feedback about code outside the diff goes in 'body' instead.",
    )
    .optional(),
  dismissed: DismissalInput.array()
    .describe(
      "Customer-PR reviews only: introduced findings (from review_scan_delta) you decided need no comment, each with the reason. Every introduced finding must be either cited by a comment's `finding_id` or listed here; the review summary shows the reasons to the author.",
    )
    .optional(),
});

/** Comments and dismissals `stage_review` holds for the next submission on one PR. */
export interface StagedReview {
  pullNumber: number;
  comments: SubmittedComment[];
  dismissed: Dismissal[];
}

/** Refusals of one empty inline comment after which it is dropped instead of refused again. */
const MAX_EMPTY_COMMENT_REFUSALS = 8;

const hasContent = (c: SubmittedComment): boolean =>
  Boolean(c.body?.trim()) || c.suggestion !== undefined;

/**
 * Inline comments with neither text nor a suggestion say nothing: GitHub rejects
 * them, or posts a blank thread. They are REFUSED, with a message, so the agent
 * fixes the payload; the same comment sent again after 8
 * refusals is DROPPED instead (and named in the review's note), because a model that
 * resends one verbatim will not stop on its own, and each resend costs a turn.
 * Counted per comment position, across calls, in `toolState.emptyCommentRefusals`.
 */
function refuseEmptyComments(
  ctx: GitHubWriteToolContext,
  comments: SubmittedComment[],
): { kept: SubmittedComment[]; refused: SubmittedComment[]; dropped: DroppedComment[] } {
  const refusals = ctx.toolState.emptyCommentRefusals ?? new Map<string, number>();
  ctx.toolState.emptyCommentRefusals = refusals;
  const kept: SubmittedComment[] = [];
  const refused: SubmittedComment[] = [];
  const dropped: DroppedComment[] = [];
  for (const c of comments) {
    if (hasContent(c)) {
      kept.push(c);
      continue;
    }
    const key = JSON.stringify([c.path, c.start_line, c.line, c.side]);
    const count = (refusals.get(key) ?? 0) + 1;
    refusals.set(key, count);
    if (count <= MAX_EMPTY_COMMENT_REFUSALS) {
      refused.push(c);
      continue;
    }
    const entry: DroppedComment = {
      path: c.path,
      line: c.line,
      side: c.side === "LEFT" ? "LEFT" : "RIGHT",
      reason: `no text and no suggestion, refused ${MAX_EMPTY_COMMENT_REFUSALS} times`,
    };
    if (c.start_line != null) entry.startLine = c.start_line;
    dropped.push(entry);
  }
  return { kept, refused, dropped };
}

function emptyCommentRefusal(refused: SubmittedComment[]): Error {
  const where = refused
    .map(
      (c) =>
        `\`${c.path}:${c.start_line != null && c.start_line !== c.line ? `${c.start_line}-` : ""}${c.line}\``,
    )
    .join(", ");
  return new Error(
    `refusing ${refused.length} inline comment(s) with neither \`body\` nor \`suggestion\`: ${where}. ` +
      `an empty comment says nothing and would post a blank thread. send each with the text of the finding in \`body\`, ` +
      `or the replacement code in \`suggestion\`, or leave it out. nothing was submitted.`,
  );
}

/**
 * A `suggestion` goes inside the engine's own fence, so it may not carry a
 * fence of its own (the apply command would read the text up to it, short of
 * what the prover re-scanned) or an engine marker. Neither occurs in code.
 * A `~~~` in it is refused only when the body has one too: it could close the
 * body's fence and leave the rest of the suggestion outside any.
 */
function refuseSuggestionSyntax(comments: readonly SubmittedComment[]): void {
  const bad = comments.filter(
    (c) =>
      c.suggestion !== undefined &&
      (/```|<!--\s*arkwarden:/i.test(c.suggestion) ||
        (c.suggestion.includes("~~~") && fixDoubleEscapedString(c.body || "").includes("~~~"))),
  );
  if (bad.length === 0) return;
  const where = bad.map((c) => `\`${c.path}:${c.line}\``).join(", ");
  throw new Error(
    `refusing ${bad.length} inline comment(s) whose \`suggestion\` holds a code fence or an engine marker: ${where}. ` +
      "put only the replacement lines in `suggestion` and explain in `body`. nothing was submitted.",
  );
}

/**
 * An HTML block opened by one of these runs past blank lines, so an unclosed one
 * would take the suggestion's fence with it and render the suggestion as HTML.
 */
const LONG_HTML_BLOCK = /<(?=(?:pre|script|style|textarea)(?![\w-])|[!?])/gi;

/** Each comment once, in the order first sent. */
function uniqueComments(comments: SubmittedComment[]): SubmittedComment[] {
  const seen = new Set<string>();
  return comments.filter((c) => {
    const key = JSON.stringify([
      c.path,
      c.line,
      c.start_line,
      c.side,
      c.body,
      c.suggestion,
      c.finding_id,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * One dismissal per finding, a later reason replacing an earlier one; an entry
 * naming several findings stands for one dismissal of each.
 */
function uniqueDismissals(dismissed: (typeof DismissalInput.infer)[]): Dismissal[] {
  const each = dismissed.flatMap((d) =>
    [...(d.finding_id ? [d.finding_id] : []), ...(d.finding_ids ?? [])].map((id) => ({
      finding_id: id,
      reason: d.reason,
    })),
  );
  return [...new Map(each.map((d) => [d.finding_id, d])).values()];
}

const StageReview = type({
  pull_number: type.number.describe("The pull request number the review is for"),
  comments: ReviewComment.array()
    .describe("Inline comments to add, exactly as create_pull_request_review takes them.")
    .optional(),
  dismissed: DismissalInput.array()
    .describe(
      "Customer-PR reviews only: introduced findings that need no comment. One entry can dismiss several findings with the same reason.",
    )
    .optional(),
});

export function StageReviewTool(ctx: GitHubWriteToolContext) {
  return tool({
    name: "stage_review",
    description:
      "Stage inline comments and dismissals for the review, in batches, before submitting it with create_pull_request_review. " +
      "Use it whenever the review has more than about 10 comments or dismissals: send them in calls of up to 10, then call create_pull_request_review with the body — the staged items are submitted with it, so do not send them again. " +
      "A malformed or rejected call then costs one batch, not the whole review. Nothing is posted until create_pull_request_review. " +
      "Returns how many items are staged and, on a customer-PR review, the introduced findings still neither commented on nor dismissed.",
    parameters: StageReview,
    execute: execute(async ({ pull_number, comments = [], dismissed = [] }) => {
      assertTargetInScope(ctx, pull_number, "stage a review on");
      const current = ctx.toolState.stagedReview;
      const staged: StagedReview =
        current?.pullNumber === pull_number
          ? current
          : { pullNumber: pull_number, comments: [], dismissed: [] };
      const emptied = refuseEmptyComments(ctx, comments);
      if (emptied.refused.length > 0) throw emptyCommentRefusal(emptied.refused);
      refuseSuggestionSyntax(emptied.kept);
      staged.comments = uniqueComments([...staged.comments, ...emptied.kept]);
      staged.dismissed = uniqueDismissals([...staged.dismissed, ...dismissed]);
      ctx.toolState.stagedReview = staged;
      const delta = scanSessionOf(ctx.toolState).gateDelta;
      const cited = staged.comments.flatMap((c) => (c.finding_id ? [c.finding_id] : []));
      return {
        success: true,
        staged: { comments: staged.comments.length, dismissed: staged.dismissed.length },
        ...(emptied.dropped.length > 0
          ? {
              droppedEmptyComments: emptied.dropped.map((d) => `${d.path}:${d.line} — ${d.reason}`),
            }
          : {}),
        ...(delta
          ? {
              unaddressed_finding_ids: unaddressedFindings(delta, cited, staged.dismissed).map(
                (f) => f.concern.id,
              ),
            }
          : {}),
      };
    }),
  });
}

/** A review comment as submitted, with the kind a customer-PR review gives it. */
type KindedComment = SubmittedComment & {
  provenance?: CommentKind;
};

export function CreatePullRequestReviewTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    // exempt: the review is the output of a review mode on the pull request under review (bound by assertTargetInScope); those modes read outsider text by design. Once outsider text was read the review is still posted, but never as a binding verdict (see mayBind).
    reach: "github-exempt",
    name: "create_pull_request_review",
    description:
      "Submit a review for an existing pull request. " +
      'Example: `create_pull_request_review({ pull_number: 1234, body: "LGTM", approved: true, comments: [{ path: "src/api.ts", line: 42, body: "nit: rename" }] })`. ' +
      "Each call creates a permanent, visible review on the PR — NEVER submit test or diagnostic reviews. " +
      "Reviews with no body AND no comments are silently skipped (nothing to post). " +
      "IMPORTANT: 95%+ of feedback should be in 'comments' array with file paths and line numbers. " +
      "Only use 'body' for a 1-2 sentence summary with urgency and critical callouts. " +
      "Use 'suggestion' to propose replacement code - MUST preserve exact indentation of original code. " +
      "The first submission may error once with a one-time diff-coverage nudge listing unread TOC regions — retry with the same arguments and the pre-flight will not block again. " +
      "Example replacing lines 42-44 (3 lines) with 5 lines: " +
      `{ path: 'src/api.ts', start_line: 42, line: 44, suggestion: '    const result = await fetch(url);\\n    if (!result.ok) {\\n      log.error(result.status);\\n      throw new Error("request failed");\\n    }' }` +
      " CONSTRAINT: Inline comments can ONLY target files and lines that appear in the PR diff." +
      " Comments anchored outside a diff hunk are dropped automatically (with a note appended to the review body) — the rest of the review still posts." +
      " Never trim or merge comments to fit a comment limit: the tool applies the repo's `review_comment_limit` itself after you submit, keeping the most severe comments inline and listing the rest in the review body, so write every comment the review needs.",
    parameters: CreatePullRequestReview,
    execute: execute(async (reviewInput) => {
      const { pull_number, approved, request_changes, commit_id } = reviewInput;
      // what stage_review staged comes first; a comment or dismissal sent both
      // ways is submitted once
      const staged = ctx.toolState.stagedReview;
      const fromStage = staged?.pullNumber === pull_number ? staged : undefined;
      const sent = refuseEmptyComments(ctx, reviewInput.comments ?? []);
      if (sent.refused.length > 0) throw emptyCommentRefusal(sent.refused);
      refuseSuggestionSyntax(sent.kept);
      const comments = uniqueComments([...(fromStage?.comments ?? []), ...sent.kept]);
      const dismissed = uniqueDismissals([
        ...(fromStage?.dismissed ?? []),
        ...(reviewInput.dismissed ?? []),
      ]);
      // a customer-PR review: the engine scanned the PR's base and head before
      // the agent started. every comment is then scanner-backed or a judgement,
      // suggestions are re-scanned before they can be committed, and the body
      // closes with the delta. undefined on every other review.
      const delta = scanSessionOf(ctx.toolState).gateDelta;
      // body is reassigned below (fix-up + dropped-comments note), so bind it mutable
      let { body } = reviewInput;
      // SECURITY: a review (especially an APPROVE, which can satisfy a
      // required-reviews branch-protection gate) must target the PR this run is
      // scoped to or one it opened — never an arbitrary PR an injected agent
      // names. mirrors the cross-PR guard on push_branch (mcp/git.ts).
      assertTargetInScope(ctx, pull_number, "submit a review on");

      // approve and request_changes are opposite verdicts — a review can't be
      // both. reject the contradiction rather than silently picking one.
      if (approved && request_changes) {
        throw new Error(
          "`approved` and `request_changes` are mutually exclusive — a review is either an approval or a blocking change request, not both. Pick one (or omit both for a comment-only review).",
        );
      }

      // a binding verdict (APPROVE or REQUEST_CHANGES) goes only to the PR this run is bound to.
      // A PR the run opened during the run is in scope for comments, but never for a verdict.
      const bound = scopedTarget(ctx);
      if ((approved || request_changes) && ctx.prApproveEnabled && bound !== undefined) {
        if (pull_number !== bound) {
          throw new Error(
            `blocked: this run is bound to #${bound}; refusing to submit a binding review (approve or request changes) on #${pull_number}. Submit a comment-only review there, or trigger a run against #${pull_number}.`,
          );
        }
      }

      if (body) body = fixDoubleEscapedString(body);

      // a review posts permanently and cannot be retracted by any tool we
      // expose, so a placeholder probe is unrecoverable. THROWN, not skipped,
      // so the agent sees a failure it can act on rather than a success it can
      // repeat. see isDegenerateReviewBody.
      if (body && isDegenerateReviewBody(body)) {
        throw new Error(
          `refusing to submit a review whose body looks like placeholder text: ${JSON.stringify(body)}. ` +
            `every submitted review is permanent and publicly visible on the contributor's PR — never probe this tool with test content. ` +
            `if the tool has been rejecting your submissions, the cause is your payload, not the tool: re-send with \`body\` set to the full review text, ` +
            `opening with a verdict marker (${VERDICT_MARKERS.join(", ")}).`,
        );
      }

      // set issue context (PRs are issues)
      ctx.toolState.issueNumber = pull_number;

      // guard against duplicate review submissions in the same session.
      // see duplicateReviewDecision for the rationale — short version: the
      // agent occasionally submits twice (substantive review + canonical
      // "no issues found" follow-up) and the second is always redundant.
      // legit re-reviews after new commits are still allowed because
      // checkout_pr advances toolState.checkoutSha past the prior reviewedSha.
      const dup = duplicateReviewDecision({
        existing: ctx.toolState.review,
        currentCheckoutSha: ctx.toolState.checkoutSha,
      });
      if (dup) {
        log.info(`skipping duplicate review submission: ${dup.reason}`);
        return {
          success: true,
          skipped: true,
          reason: dup.reason,
          reviewId: dup.reviewId,
        };
      }

      // INVARIANT: never approve a PR while ANY outstanding, unaddressed
      // ArkWarden finding remains open — even on an incremental commit that
      // introduces no NEW issues. The approval verdict is otherwise just the
      // agent's `approved` boolean with zero verification, and the
      // incremental-review framing biases the agent toward the latest diff, so a
      // prior unresolved thread outside the delta could slip an approval through.
      // Enforce it mechanically against the FULL set of open ArkWarden-originated
      // review threads. Applies regardless of prApproveEnabled — a downgrade to
      // COMMENT would still leave a misleading "no issues" body on a PR that has
      // unresolved findings.
      // one fetch serves both the approval gate below and the duplicate gate
      // further down, so a non-approving review pays for it once and an
      // approving one costs no more than it did before.
      let openThreadsCache: OpenArkwardenThread[] | undefined;
      const openArkwardenThreads = async (): Promise<OpenArkwardenThread[]> => {
        openThreadsCache ??= await listOpenArkwardenThreads({
          octokit: ctx.octokit,
          owner: ctx.repo.owner,
          name: ctx.repo.name,
          pullNumber: pull_number,
        });
        return openThreadsCache;
      };

      if (approved) {
        const outstanding = (await openArkwardenThreads()).length;
        if (outstanding > 0) {
          const listRef = formatMcpToolRef(ctx.agentId, "get_review_comments");
          const resolveRef = formatMcpToolRef(ctx.agentId, "resolve_review_thread");
          throw new Error(
            `cannot approve: ${outstanding} unresolved ${PRODUCT_NAME} review thread(s) still open on this PR. ` +
              `approval requires every prior ${PRODUCT_NAME} finding to be resolved, not just the latest commits to be clean. ` +
              `inspect them with \`${listRef}\`; for each thread the current code genuinely addresses, reply then call \`${resolveRef}\`, and retry this approval. ` +
              `if any thread is a real outstanding issue, do NOT approve — submit a non-approving review (omit \`approved\`, or set \`request_changes\` for a blocking one) that covers it instead.`,
          );
        }
        // a comment the limit folded into an earlier review's body never became
        // a thread, so the count above cannot see it. A folded scanner finding
        // left its marker in that body: it holds an approval back the same way
        // while this head still introduces it. Fatal on a failed fetch, like
        // the thread check — this is the same invariant.
        if (delta) {
          const reviews = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listReviews, {
            owner: ctx.repo.owner,
            repo: ctx.repo.name,
            pull_number,
            per_page: 100,
          });
          const folded = foldedFindingsStillIntroduced({ reviews, delta });
          if (folded.length > 0) {
            throw new Error(
              `cannot approve: ${folded.length} introduced finding(s) an earlier ${PRODUCT_NAME} review listed in its body (past \`review_comment_limit\`, so with no thread to resolve) are still introduced by this head: ` +
                folded
                  .slice(0, 20)
                  .map(
                    (f) =>
                      `${f.concern.id} (${f.concern.rule_id} at ${f.concern.location.file}:${f.concern.location.line ?? "?"})`,
                  )
                  .join(", ") +
                `. approval requires every prior ${PRODUCT_NAME} finding to be addressed, and a dismissal does not lift this hold. do NOT approve — submit a non-approving review that covers it.`,
            );
          }
        }
      }

      // the PR as GitHub has it now, read once: the head for the anchors below and the
      // facts the binding-verdict gate judges. Never taken from the trigger payload.
      let prCache: Awaited<ReturnType<typeof ctx.octokit.rest.pulls.get>>["data"] | undefined;
      const readPr = async () => {
        prCache ??= (
          await ctx.octokit.rest.pulls.get({
            owner: ctx.repo.owner,
            repo: ctx.repo.name,
            pull_number,
          })
        ).data;
        return prCache;
      };
      // A binding verdict is a vote a branch-protection rule counts, and the agent has read
      // the PR's own text: a pull request from a fork, or from someone with no standing in
      // the repository, can steer it into approving itself. So the verdict stands only for a
      // pull request whose head is in this repository and whose author is the owner, a member
      // or a collaborator; anything else is posted as a comment. Read from the PR at
      // submission time. A PR that cannot be read is not trusted.
      //
      // A run that is bound to a pull request refused any other above. A run with none
      // (`pull_request_target`, a review event, a bare dispatch) gives no binding verdict at
      // all, and a pull request it opened itself is never one for any run: the token that
      // opened it can read as a collaborator, and the run would be voting on its own work.
      const wantsBinding = approved === true || request_changes === true;
      const openedByThisRun = ctx.toolState.createdTargets?.has(pull_number) === true;
      if (wantsBinding && ctx.prApproveEnabled && openedByThisRun) {
        log.info(
          `#${pull_number} was opened by this run: no binding verdict, the review is posted as a comment`,
        );
      }
      // An unbound run (a dispatch, a schedule, the CLI) has no pull request to hold it to, and
      // it reads pull request text through its tools like any other run, so it has no binding
      // verdict to give: the pull request must be the one the run is bound to.
      if (wantsBinding && ctx.prApproveEnabled && bound === undefined) {
        log.info(
          `this run is bound to no pull request: no binding verdict on #${pull_number}, the review is posted as a comment`,
        );
      }
      // A run that read text from someone without write access (an outsider's comment, a
      // description they wrote) gives no verdict either way: that text can talk the model into
      // approving or into blocking a merge. And an APPROVE needs the org's policy: when the
      // Cloud was configured but did not deliver it (`policyRules` is null), the required
      // controls are unknown, so the review is a comment and says so.
      let policyHeldBack = false;
      const untrustedText = ctx.toolState.untrustedTextReason;
      const policyUnknown = ctx.toolState.scanSession?.policyRules === null;
      if (wantsBinding && ctx.prApproveEnabled && untrustedText !== undefined) {
        log.info(`no binding verdict (${untrustedText}): the review is posted as a comment`);
      }
      if (approved && ctx.prApproveEnabled && policyUnknown) {
        log.info(
          `the org's  Cloud policy was not applied to this run: no approval, the review is posted as a comment`,
        );
        policyHeldBack = true;
      }
      // The scanners' own verdict on this head decides, not the model's `approved`: an
      // approval on a change the gate says blocks merge is a comment, however many of its
      // findings the model dismissed. A blocking verdict stays: it can only hold a merge back.
      const gateBlocks =
        delta !== undefined && !deltaVerdict(delta, ctx.payload.requiredControls ?? []).pass;
      let gateHeldBack = false;
      if (approved && ctx.prApproveEnabled && gateBlocks) {
        log.info(
          "the scanner gate fails on this head: no approval, the review is posted as a comment",
        );
        gateHeldBack = true;
        body = `${body ? `${body}\n\n` : ""}> ⚠️ Not approved: the scanner gate fails on this head, so this review is a comment only.`;
      }
      // A scan that crashed, or that did not cover every root or scanner, judged nothing for
      // what it missed: no failing delta is not a pass, so an approval waits for a full scan.
      const session = ctx.toolState.scanSession;
      const gateUnjudged = [
        ...(session?.gateInconclusive ?? []),
        ...(session?.gateCoverage?.gaps ?? []),
      ];
      if (approved && ctx.prApproveEnabled && !gateHeldBack && gateUnjudged.length > 0) {
        log.info(
          "the scanner gate is Not verified on this head: no approval, the review is posted as a comment",
        );
        gateHeldBack = true;
        body = `${body ? `${body}\n\n` : ""}> ⚠️ Not approved: the scan of this head failed or did not cover everything, so this review is a comment only.`;
      }
      // the org's and the repository's policy has its own verdict on this head
      const policyVerdict = session?.policyGate?.verdict;
      if (approved && ctx.prApproveEnabled && (policyVerdict ?? "pass") !== "pass") {
        const said = policyVerdict === "fail" ? "fails on" : "could not verify";
        log.info(
          `the policy gate ${said} this head: no approval, the review is posted as a comment`,
        );
        gateHeldBack = true;
        body = `${body ? `${body}\n\n` : ""}> ⚠️ Not approved: the policy gate ${said} this head, so this review is a comment only.`;
      }
      // both gates judged the head the run started on. A later push, or a checkout_pr of it, moves
      // the reviewed commit past what they saw, and their passes say nothing about it.
      const judged = [
        ...(delta ? [session?.gateHeadSha] : []),
        ...(session?.policyGate ? [session.policyGate.headSha] : []),
      ];
      if (approved && ctx.prApproveEnabled && !gateHeldBack && judged.length > 0) {
        const reviewing = commit_id ?? ctx.toolState.checkoutSha ?? (await readPr()).head.sha;
        if (judged.some((sha) => sha !== reviewing)) {
          log.info(
            "the gates judged another commit than this review covers: no approval, the review is posted as a comment",
          );
          gateHeldBack = true;
          body = `${body ? `${body}\n\n` : ""}> ⚠️ Not approved: the gates judged an earlier commit than ${reviewing.slice(0, 7)}, so this review is a comment only. A new run judges this one.`;
        }
      }
      if (policyHeldBack) {
        body = `${body ? `${body}\n\n` : ""}> ⚠️ Not approved: the org's ${PRODUCT_NAME} Cloud policy (required controls) was not available to this run, so this review is a comment only.`;
      }
      const mayBind =
        wantsBinding &&
        ctx.prApproveEnabled &&
        untrustedText === undefined &&
        !(approved && policyUnknown) &&
        !gateHeldBack &&
        !openedByThisRun &&
        bound === pull_number
          ? await bindingVerdictAllowed(readPr, ctx.repo, pull_number, async (username) => {
              try {
                const { data } = await ctx.octokit.rest.repos.getCollaboratorPermissionLevel({
                  owner: ctx.repo.owner,
                  repo: ctx.repo.name,
                  username,
                });
                return hasWriteRole(data);
              } catch (err) {
                log.info(`could not read ${username}'s permission (${errorMessage(err)})`);
                return undefined;
              }
            })
          : false;

      // skip empty COMMENT reviews before any GitHub call. see reviewSkipDecision
      // for the cases (no-issues vs empty-downgraded-approve) and why GitHub 422s
      // the shape we'd otherwise POST.
      const skip = reviewSkipDecision({
        approved: approved ?? false,
        requestChanges: request_changes ?? false,
        body,
        hasComments: comments.length > 0,
        // the verdict and the delta are appended to the body further down, so a call with no text of
        // its own still posts a review there
        hasEngineBody: delta !== undefined,
        prApproveEnabled: mayBind,
      });
      if (skip) {
        log.info(`skipping review submission: ${skip.reason}`);
        return { success: true, skipped: true, reason: skip.reason };
      }

      // enforce prApproveEnabled: downgrade a binding verdict (APPROVE or the
      // blocking REQUEST_CHANGES) to COMMENT when the run's approval capability
      // is disabled — both satisfy/block a required-reviews branch-protection
      // gate, so a blocking verdict must be at least as governed as an approval.
      // by this point we already returned if the downgrade would produce an
      // empty COMMENT (the skip above), so every downgrade that reaches here
      // carries either a body or inline comments.
      let event: "APPROVE" | "COMMENT" | "REQUEST_CHANGES" = approved
        ? "APPROVE"
        : request_changes
          ? "REQUEST_CHANGES"
          : "COMMENT";
      const requestedEvent = event;
      if ((event === "APPROVE" || event === "REQUEST_CHANGES") && !mayBind) {
        log.info(
          ctx.prApproveEnabled
            ? `this pull request may not receive a binding verdict (see pr_approve) — downgrading ${event} to COMMENT`
            : `prApproveEnabled is disabled — downgrading ${event} to COMMENT`,
        );
        event = "COMMENT";
      }

      const params: RestEndpointMethodTypes["pulls"]["createReview"]["parameters"] = {
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        pull_number,
        event,
      };
      let latestHeadSha: string | undefined;
      if (commit_id) {
        params.commit_id = commit_id;
        // Fetch the head anyway. It is not needed to anchor — the caller named
        // the commit — but both the mid-run-push detection below and the
        // duplicate gate's stand-down turn on knowing whether the PR has moved
        // past `checkoutSha`. Leaving it undefined on this branch meant an
        // agent that passes `commit_id` silently got neither.
        try {
          latestHeadSha = (await readPr()).head.sha;
        } catch (err) {
          // unknown head ⇒ we cannot prove the anchors are current, and the
          // duplicate gate below stands down rather than compare line numbers
          // it cannot vouch for.
          log.info(`could not read the PR head (${errorMessage(err)})`);
        }
      } else {
        latestHeadSha = (await readPr()).head.sha;
        // anchor to checkout sha so line numbers match the diff the agent analyzed
        params.commit_id = ctx.toolState.checkoutSha ?? latestHeadSha;
        if (ctx.toolState.checkoutSha && latestHeadSha !== ctx.toolState.checkoutSha) {
          log.info(
            `anchoring review to checkout ${ctx.toolState.checkoutSha.slice(0, 7)} ` +
              `(HEAD is now ${latestHeadSha.slice(0, 7)})`,
          );
        }
      }

      runDiffCoveragePreflight({ ctx });
      runFindingAuditPreflight({ ctx, comments, delta });
      if (delta) runDeltaCoveragePreflight({ ctx, delta, comments, dismissed });

      // the anchoring snapshot is needed twice — once to recover comments whose
      // line numbers miss the diff, once to validate what is left — so fetch it
      // before mapping to GitHub's comment shape (which has no room for
      // `existing_code`).
      const commentableMap =
        comments.length > 0 ? await buildCommentableMap(ctx, pull_number) : undefined;
      let inlineComments = comments;
      if (commentableMap) {
        const reanchored = reanchorComments(comments, commentableMap, readReviewedFile);
        inlineComments = reanchored.comments;
        if (reanchored.moved.length > 0) {
          // the log of a run that counts the backlog names no file or line (`details`)
          log.info(
            `re-anchored ${reanchored.moved.length}/${comments.length} inline comment(s) that missed the diff` +
              (findingDetailsShown(ctx.toolState)
                ? `:\n${formatReanchoredNote(reanchored.moved)}`
                : ""),
          );
        }
      }

      // a comment that cites a finding the change did not introduce names the backlog: under a
      // `details` that keeps the backlog counted it is not posted, and the body counts it
      const counted = findingDetailsShown(ctx.toolState)
        ? []
        : backlogComments(inlineComments, delta);
      if (counted.length > 0) {
        inlineComments = inlineComments.filter((c) => !counted.includes(c));
        log.info(
          `» review: ${counted.length} inline comment(s) cite a finding this pull request did not introduce — counted, not posted`,
        );
        const note =
          `\n\n---\n\n**Note:** ${counted.length} inline comment(s) about findings this pull request ` +
          `did not introduce are counted, not posted. ${COUNTS_ONLY_NOTE}`;
        body = body ? body + note : note.replace(/^\n\n/, "");
      }

      // after re-anchoring, so a finding is audited at the line it will post at.
      const claimedBlocking = inlineComments.some((c) => claimsBlockingSeverity(c.body));
      // each comment carries its kind through the audit (which spreads, so the
      // extra property survives) to the rendering below.
      let kindWithheld: WithheldFinding[] = [];
      let kinded: KindedComment[] = inlineComments;
      if (delta) {
        const classified = classifyComments(inlineComments, delta);
        kindWithheld = classified.withheld;
        kinded = classified.comments.map(({ comment, kind }) => ({ ...comment, provenance: kind }));
        for (const { kind } of classified.comments) {
          if (kind.kind === "judgement" && kind.unknownFindingId) {
            log.info(
              `» review: finding_id ${findingDetailsShown(ctx.toolState) ? `${kind.unknownFindingId} ` : ""}is not an introduced finding — posting that comment as a review judgement`,
            );
          }
        }
      }
      const audited = auditComments(kinded, readReviewedFile);
      const auditedComments = audited.comments;
      inlineComments = auditedComments;
      const findingAudit = audited.report;
      findingAudit.withheld.push(...kindWithheld);
      // the log of a public repository names no finding (`details`), only how many were audited
      if (!findingDetailsShown(ctx.toolState) && findingAudit.calibrated.length > 0) {
        log.info(`» finding audit: ${findingAudit.calibrated.length} comment(s) calibrated`);
      }
      for (const c of findingDetailsShown(ctx.toolState) ? findingAudit.calibrated : []) {
        log.info(
          `» finding audit: ${c.path}:${c.line} → ${c.severity} (hazard ${c.hazard})` +
            (c.claimed ? `, claimed ${c.claimed}` : "") +
            (c.caps_applied.length ? `, capped by ${c.caps_applied.join(", ")}` : "") +
            (c.incomplete.length ? `, incomplete: ${c.incomplete.join(", ")}` : ""),
        );
      }
      if (findingAudit.withheld.length > 0) {
        log.info(
          `withholding ${findingAudit.withheld.length} finding(s) that failed the pre-post audit`,
        );
        const note = formatWithheldFindingsNote(findingAudit.withheld);
        body = body ? body + note : note.replace(/^\n\n/, "");
      }
      // a blocking verdict whose every inline finding was withheld is a merge
      // gate held shut by findings nobody can see — the same shape the
      // all-duplicates path below refuses. So is one whose 🚨/⚠️ findings the
      // audit withheld or recalibrated down to ℹ️, leaving only notes behind
      // it. A verdict that never rested on a blocking inline finding (the body
      // carries it) is the reviewer's own, and the audit has not touched it.
      if (
        event === "REQUEST_CHANGES" &&
        ((findingAudit.withheld.length > 0 && inlineComments.length === 0) ||
          (claimedBlocking && !inlineComments.some((c) => claimsBlockingSeverity(c.body))))
      ) {
        log.info(
          "downgrading REQUEST_CHANGES to COMMENT — no blocking finding backing it survived the pre-post audit",
        );
        event = "COMMENT";
        params.event = event;
      }

      // a customer-PR review offers a suggestion as committable only once a
      // re-scan proves it; indexed by position in `auditedComments`.
      const proofs = delta
        ? await proveReviewSuggestions(ctx, auditedComments, commentableMap)
        : new Map<number, SuggestionProof>();

      type ReviewComment = NonNullable<typeof params.comments>[number];
      // the scanner severity of the finding a comment answers: what the comment
      // limit ranks it by, whatever marker the reviewer gave it
      const findingSeverity = new Map<ReviewComment, Severity>();
      const reviewComments = auditedComments.map((comment, index) => {
        // the engine's marker and suggestion block are appended below and are the
        // only ones the apply command may read: the model's own text carries none
        let commentBody = neutralizeEngineSyntax(
          defangRemoteImages(fixDoubleEscapedString(comment.body || "")),
        );
        if (comment.suggestion !== undefined) {
          const proof = proofs.get(index);
          const suggestionBlock = proof
            ? renderSuggestion(comment.suggestion, proof)
            : `\`\`\`suggestion\n${comment.suggestion}\n\`\`\``;
          commentBody = commentBody
            ? `${commentBody.replace(LONG_HTML_BLOCK, "&lt;")}\n\n${suggestionBlock}`
            : suggestionBlock;
        }
        if (comment.provenance) {
          const marker = renderCommentMarker(
            comment.provenance.kind === "scanner"
              ? {
                  kind: "finding",
                  key: findingKey(comment.provenance.finding),
                  proven: proofs.get(index)?.proven === true,
                }
              : { kind: "judgement" },
          );
          const provenance = provenanceLine(comment.provenance, {
            requiredControls: ctx.payload.requiredControls ?? [],
            reviewerMarker: leadingMarker(comment.body ?? ""),
          });
          commentBody = `${commentBody}\n\n${provenance}\n${marker}`;
        } else {
          // a review with no scan delta still marks its comments: the workflow-token bot's comments count as
          // the engine's only with a marker, and the approval hold, the duplicate check and the re-proof
          // all read the engine's threads that way
          commentBody = `${commentBody}\n\n${renderCommentMarker({ kind: "judgement" })}`;
        }
        const side = comment.side || "RIGHT";
        const reviewComment: ReviewComment = {
          path: comment.path,
          line: comment.line,
          // LLM02: redact secrets echoed from repo content before they land in a
          // durable review comment (covers both submitReview + createReview paths).
          body: redactSecrets(commentBody),
          side,
        };
        if (comment.start_line != null && comment.start_line !== comment.line) {
          reviewComment.start_line = comment.start_line;
          reviewComment.start_side = side;
        }
        if (comment.provenance?.kind === "scanner") {
          findingSeverity.set(reviewComment, comment.provenance.finding.concern.severity);
        }
        return reviewComment;
      });

      // pre-validate inline comments against the current PR diff. drop any
      // comment that does not anchor to a line inside a hunk, rather than
      // letting GitHub 422 and sink the whole review.
      let droppedComments: DroppedComment[] = [];
      let duplicateComments: DuplicateComment[] = [];
      let overflowComments: ReviewComment[] = [];
      // Fails SAFE: an open thread's lines are trusted only on a POSITIVE match.
      // An unknown head, or no `checkoutSha` to compare it against (a run that
      // never called `checkout_pr` and supplied its own `commit_id`), both mean
      // we cannot prove the two numberings agree. The comments are numbered
      // against the commit the review is SUBMITTED at, so a caller-supplied
      // `commit_id` other than the head (e.g. an older `head_sha` from the event
      // payload) is the same mismatch even when the checkout is current.
      const anchorsAreCurrent =
        latestHeadSha !== undefined &&
        ctx.toolState.checkoutSha !== undefined &&
        latestHeadSha === ctx.toolState.checkoutSha &&
        params.commit_id === latestHeadSha;
      if (reviewComments.length > 0 && commentableMap) {
        const validation = validateInlineComments(reviewComments, commentableMap);
        droppedComments = validation.dropped;
        if (droppedComments.length > 0) {
          log.info(
            `dropping ${droppedComments.length}/${reviewComments.length} inline comment(s) that do not anchor to PR diff lines`,
          );
        }
        // then withhold anything that restates a thread already open on this PR.
        // runs AFTER anchor validation so an unanchored comment is reported as
        // unanchored (the actionable reason) rather than as a duplicate.
        //
        // DEGRADES, never blocks. The approval gate treats a failure of this
        // same fetch as fatal, and must: approving past an unresolved finding is
        // the invariant it exists for. Deduplication is the opposite trade — the
        // cost of not running it is a repeated comment, and the cost of failing
        // here would be losing the whole review to a transient 502 on a call the
        // submission never used to make.
        //
        // AND ONLY WHILE THE TWO SIDES SHARE A SHA. An open thread's `line` is
        // numbered against the PR's CURRENT head; these comments are anchored at
        // `checkoutSha`. If the contributor pushed while the review was running,
        // the same number means a different line, and a genuinely new finding
        // could be withheld as a duplicate of an unrelated thread. Suppressing a
        // real finding is the one outcome worse than a repeated comment, so on a
        // mid-run push dedup stands down — withholding a real finding is worse
        // than repeating one.
        let spans: ThreadSpan[] = [];
        if (!anchorsAreCurrent) {
          log.info(
            "cannot confirm the reviewed diff matches the PR head — posting without duplicate suppression (open-thread line numbers may not line up with these comments)",
          );
        } else {
          try {
            spans = (await openArkwardenThreads()).flatMap((t) => (t.span ? [t.span] : []));
          } catch (err) {
            log.info(
              `could not read open review threads (${errorMessage(err)}) — posting without duplicate suppression`,
            );
          }
        }
        const deduped = partitionDuplicateComments(validation.valid, spans);
        duplicateComments = deduped.duplicates;
        if (duplicateComments.length > 0) {
          log.info(
            `withholding ${duplicateComments.length}/${reviewComments.length} inline comment(s) that duplicate open review threads`,
          );
        }
        // then the per-review limit: the most important comments stay inline,
        // the rest are listed in the body (see reviewCommentLimit.ts). After
        // dedup, so a withheld duplicate never takes a slot.
        const limited = limitInlineComments(deduped.kept, ctx.payload.reviewCommentLimit, (c) =>
          findingSeverity.get(c),
        );
        overflowComments = limited.overflow;
        if (overflowComments.length > 0) {
          log.info(
            `listing ${overflowComments.length} inline comment(s) in the review body — past review_comment_limit (${ctx.payload.reviewCommentLimit})`,
          );
        }
        // always reassign so all-dropped reviews leave params.comments empty
        // instead of carrying the original invalid set (which would 422).
        params.comments = limited.kept;
      }

      // if we dropped comments, surface them in the review body so the
      // author (and the agent, on retry) can see what was skipped. this is
      // deliberate: an all-dropped review still posts the note (see the
      // "posts the dropped-comments note as the review body" test) so the
      // drop is visible and the agent can re-anchor on retry.
      droppedComments = [...sent.dropped, ...droppedComments];
      if (droppedComments.length > 0) {
        const note = formatDroppedCommentsNote(droppedComments, findingDetailsShown(ctx.toolState));
        body = body ? body + note : note.replace(/^\n\n/, "");
      }
      // Unlike a DROPPED comment — which the agent must see in order to
      // re-anchor — a withheld duplicate is already on the PR, so a submission
      // whose every comment was withheld has nothing of its own left to say.
      //
      // It still SUBMITS, with a verdict body saying so. Skipping instead would
      // leave `toolState.review` unset, and the unsubmitted-review gate reads
      // that as "this Review mode produced nothing": it nudges the agent to
      // review again, the retry budget runs out, the run ends failed and the
      // progress comment is deleted — so the PR ends up with neither a review
      // nor an explanation. A short, true review is the honest outcome.
      const hasOwnContent = Boolean(body) || (params.comments?.length ?? 0) > 0;
      if (duplicateComments.length > 0) {
        if (!hasOwnContent) {
          log.info(
            `every inline comment restated an open thread (${duplicateComments.length} withheld) — submitting a no-new-findings review`,
          );
          // A blocking verdict cannot survive this. `request_changes` was
          // justified by comments that are all already on the PR, so leaving
          // the event set would post a REQUEST_CHANGES with no comments and a
          // body saying nothing new was found — a merge gate held shut by a
          // review that states it has nothing to say.
          if (event === "REQUEST_CHANGES") {
            log.info(
              "downgrading REQUEST_CHANGES to COMMENT — every comment backing it is already open",
            );
            event = "COMMENT";
            params.event = event;
          }
          // The same verdict marker the mode prompts use for a clean review, so
          // the body renders exactly like any other and passes the degenerate-
          // body guard. English: this is engine chrome, and review prose is
          // localised by the agent's own `language` directive, not from here.
          body =
            "> ✅ No new issues — every finding this run identified is already open on this PR.";
        }
        const note = formatDuplicateCommentsNote(duplicateComments);
        body = body ? body + note : note.replace(/^\n\n/, "");
      }
      if (overflowComments.length > 0) {
        const server = runnerEnv.GITHUB_SERVER_URL || "https://github.com";
        const commit = params.commit_id;
        const note = formatOverflowNote(
          overflowComments,
          ctx.payload.reviewCommentLimit,
          commit
            ? (c) =>
                `${server}/${ctx.repo.owner}/${ctx.repo.name}/blob/${commit}/${c.path.split("/").map(encodeURIComponent).join("/")}${c.line && c.side !== "LEFT" ? `#L${c.line}` : ""}`
            : undefined,
          (c) => findingSeverity.get(c),
        );
        body = body ? body + note : note.replace(/^\n\n/, "");
      }

      // a customer-PR review closes with the engine's own account of the delta:
      // the counts, the gate, the controls, and what the reviewer dismissed or
      // left unaddressed. written here, not by the agent, so it cannot drift
      // from what was scanned.
      // proven suggestions a push made stale are re-proved at their threads'
      // current lines, so the apply command can still take them — only when
      // those lines are known to be this head's, for the same reason dedup
      // needs that. Never fatal: the review goes out either way.
      let reproved = 0;
      if (delta && anchorsAreCurrent && params.commit_id) {
        try {
          reproved = await reproveStaleSuggestions({
            threads: await openArkwardenThreads(),
            delta,
            headSha: params.commit_id,
            prove: (candidates) =>
              proveSuggestions(
                { repoCwd: process.cwd(), tmpdir: ctx.tmpdir, candidates },
                { scan: (cwd, files) => scanForProof(gateScanContext(ctx), cwd, files) },
              ),
            reply: async (commentId, replyBody) => {
              await ctx.octokit.rest.pulls.createReplyForReviewComment({
                owner: ctx.repo.owner,
                repo: ctx.repo.name,
                pull_number,
                comment_id: commentId,
                body: replyBody,
              });
            },
          });
        } catch (err) {
          log.info(`could not re-prove earlier suggestions (${errorMessage(err)})`);
        }
      }

      // a proof counts only for a comment that is posted: one withheld as a
      // duplicate of an open thread, or dropped off the diff, offers nothing on
      // this head for the apply command to commit.
      const posted = new Set<unknown>(params.comments ?? []);
      const postedProofs = [...proofs]
        .filter(([index]) => !commentableMap || posted.has(reviewComments[index]))
        .map(([, proof]) => proof);
      const suggestionCounts = {
        proven: postedProofs.filter((p) => p.proven).length,
        unproven: postedProofs.filter((p) => !p.proven).length,
      };
      if (delta) {
        const cited = auditedComments.flatMap((c) =>
          c.provenance?.kind === "scanner" ? [c.provenance.finding.concern.id] : [],
        );
        const verdict = deltaVerdict(delta, ctx.payload.requiredControls ?? []);
        body =
          renderReviewVerdict({
            delta,
            verdict,
            concerns: auditedComments.filter(
              (c) => c.provenance?.kind === "judgement" && claimsBlockingSeverity(c.body),
            ).length,
            proven: suggestionCounts.proven + reproved,
            applyCommand: APPLY_COMMAND,
            fixedThreads: ctx.toolState.fixedThreads,
            requiredControls: ctx.payload.requiredControls ?? [],
            notVerified: gateNotVerified(ctx.toolState.scanSession),
          }) + body;
        body += renderReviewSummarySection({
          delta,
          verdict,
          dismissed,
          unaddressed: unaddressedFindings(delta, cited, dismissed),
          suggestions: suggestionCounts,
          notVerified: gateNotVerified(ctx.toolState.scanSession),
        });
        // opt-in: the changed resources as a diagram, the introduced findings marked on it.
        // never throws, and adds nothing when the checkout has no graph.
        if (ctx.payload.diagram) {
          body += await renderReviewDiagram({
            cwd: process.cwd(),
            baseSha: delta.baseSha,
            headSha: delta.headSha,
            introduced: delta.introduced,
            bodyLength: body.length,
          });
        }
      }

      // after dropping, an empty non-approve review has nothing left to post.
      if (!approved && !body && !params.comments?.length) {
        log.info("review has no body and all inline comments were dropped — skipping submission");
        return {
          success: true,
          skipped: true,
          reason: "all inline comments were invalid — nothing to post",
          droppedComments,
        };
      }

      // `details: counts` names no finding, the ones this pull request introduced included: the
      // review counts its comments in a body of the engine's own and posts none of them. The
      // verdict stands; only what a person reads changes.
      if (disclosureOf(ctx.toolState) === "none" && (body || params.comments?.length)) {
        const posted = params.comments ?? [];
        body = countedReviewBody({
          comments: posted.length,
          blocking: posted.filter((c) => claimsBlockingSeverity(c.body)).length,
          delta,
          notVerified: gateNotVerified(ctx.toolState.scanSession),
          gatePasses: delta
            ? deltaVerdict(delta, ctx.payload.requiredControls ?? []).pass
            : undefined,
        });
        log.info(
          `» review: ${posted.length} inline comment(s) counted, not posted (\`details: counts\`)`,
        );
        params.comments = [];
      }

      // How much of the diff was actually read before this submission. Recorded
      // rather than discarded — see summariseDiffCoverage.
      const diffCoverage = summariseDiffCoverage(ctx);
      if (diffCoverage) {
        log.info(
          `» review diff coverage: ${diffCoverage.percent}% (${diffCoverage.readLines}/${diffCoverage.totalLines} lines)` +
            (diffCoverage.unreadFiles.length > 0
              ? `, unread in ${diffCoverage.unreadFiles.map((f) => `${f.path} (${f.unreadLines})`).join(", ")}`
              : ""),
        );
      }

      // an approval vouches for one commit. The head was read before the slow
      // scans and proofs above, so a contributor who pushes after checkout_pr would
      // otherwise get the bot's approval on commits nobody reviewed (and unless the
      // repository dismisses stale approvals, it would stand). Read the head again
      // immediately before submitting, and refuse when it moved. A head that cannot
      // be re-read falls back to the earlier read; with neither, nothing is known
      // to have moved and the approval stands, as before.
      if (event === "APPROVE") {
        let currentHead: string | undefined;
        try {
          const fresh = await ctx.octokit.rest.pulls.get({
            owner: ctx.repo.owner,
            repo: ctx.repo.name,
            pull_number,
          });
          currentHead = fresh.data.head.sha;
        } catch (err) {
          log.info(`could not re-read the PR head before approving (${errorMessage(err)})`);
        }
        const knownHead = currentHead ?? latestHeadSha;
        if (knownHead !== undefined && knownHead !== params.commit_id) {
          const reviewed = (params.commit_id ?? "unknown").slice(0, 7);
          throw new Error(
            `cannot approve: the PR head is now ${knownHead.slice(0, 7)}, not ${reviewed}, the commit this review covers — commits pushed since were not reviewed. Call \`${formatMcpToolRef(ctx.agentId, "checkout_pr")}\` to fetch them, review the new changes, then approve; or submit a non-approving review for ${reviewed}.`,
          );
        }
      }

      // no body → single-step createReview (no footer needed)
      // has body → pending + submit so we can build footer with Fix links using review ID
      //
      // wrap the submission in `retry` so GitHub's transient 422 "internal
      // error" body (distinct from anchor / body-length / suggestion 422s,
      // which all cite the specific cause) clears on its own instead of
      // surfacing through the generic 422 handler — that framing sent the
      // agent dropping valid inline comments chasing a non-issue.
      // `shouldRetry` scopes retries to the transient body only, so real
      // validation 422s still fail fast.
      let result: Awaited<ReturnType<typeof ctx.octokit.rest.pulls.createReview>>;
      // names this submission in the review it posts, so a review that landed although the call
      // failed can be recognised as this one and no other
      const nonce = randomBytes(12).toString("hex");
      if (!body) params.body = `${ARKWARDEN_DIVIDER}\n${submissionMarker(nonce)}`;
      try {
        result = await retry(
          () =>
            body
              ? createAndSubmitWithFooter(ctx, params, {
                  body,
                  approved: approved ?? false,
                  hasComments: (params.comments?.length ?? 0) > 0,
                  nonce,
                })
              : createReviewWithStrandedRecovery(ctx, params),
          {
            delaysMs: TRANSIENT_REVIEW_RETRY_DELAYS_MS,
            shouldRetry: isTransientReviewError,
            label: "review submission",
          },
        );
      } catch (err: unknown) {
        if (isAmbiguousSubmitFailure(err)) {
          ctx.toolState.reviewSubmitFailure = {
            pullNumber: pull_number,
            commitId: params.commit_id,
            nonce,
            commentCount: params.comments?.length ?? 0,
          };
        }
        // GitHub's transient 422 "internal error" is distinct from anchor /
        // body-length / suggestion validation failures — framing it with the
        // generic "likely causes (1)(2)(3)" prompt sends the agent dropping
        // comments that were never the problem. after bounded in-tool retry
        // we surface a dedicated message that tells the agent to wait-and-
        // retry or fall back to a body-only review.
        if (isTransientReviewError(err)) {
          const rawMsg = errorMessage(err);
          throw new Error(
            `GitHub returned a transient 422 "internal error" on the reviews endpoint after ${TRANSIENT_REVIEW_RETRY_DELAYS_MS.length + 1} attempts. ` +
              `This is a GitHub-side issue, not a problem with your review content. ` +
              `Do NOT modify or drop inline comments — their content is not the cause. ` +
              `Wait ~30 seconds and call this tool once more with the SAME arguments. ` +
              `If it still fails, submit a body-only review (move all inline feedback into \`body\` as text) so nothing is lost. ` +
              `GitHub said: ${rawMsg}`,
            { cause: err },
          );
        }
        if (getHttpStatus(err) !== 422 || !params.comments?.length) throw err;

        const details = params.comments.map((c) => {
          const line = c.line ?? 0;
          const startLine = c.start_line ?? line;
          const range = startLine !== line ? `${startLine}-${line}` : `${line}`;
          return `${c.path}:${range} (${c.side ?? "RIGHT"})`;
        });
        // a 422 on createReview-with-comments is USUALLY about comment
        // anchors, but could also be about body length, invalid suggestion
        // blocks, etc. include the verbatim GitHub error so the agent can
        // diagnose non-anchor 422s without us having to enumerate every
        // possible GitHub validation rule.
        const rawMsg = errorMessage(err);
        const checkoutRef = formatMcpToolRef(ctx.agentId, "checkout_pr");
        throw new Error(
          `GitHub rejected the review with 422 even after pre-validation. ` +
            `Likely causes (check "GitHub said" below to narrow down): ` +
            `(1) new commits pushed after pre-validation — call \`${checkoutRef}\` again to refresh the diff snapshot, then resubmit; ` +
            `(2) the review body exceeded GitHub's ~65KB limit — shorten it and retry; ` +
            `(3) a \`suggestion\` block is malformed (missing backticks, extra backticks, or wrong indentation) — inspect the affected comments below. ` +
            `If none apply, move the failing comments into the review body as text so the rest still posts. ` +
            `Affected comments: ${details.join(", ")}. ` +
            `GitHub said: ${rawMsg}`,
          { cause: err },
        );
      }
      log.debug(`createReview response: ${JSON.stringify(result.data)}`);
      if (!result.data.id) {
        throw new Error(`createReview returned invalid data: ${JSON.stringify(result.data)}`);
      }
      const reviewId = result.data.id;
      const reviewNodeId = result.data.node_id;
      log.info(`» created review ${reviewId} on pull request #${pull_number}`);
      ctx.toolState.reviewSubmitFailure = undefined;

      // reviewedSha = what the agent actually reviewed (checkout SHA), not the
      // submission anchor (current HEAD). this ensures postReviewCleanup dispatches
      // a follow-up if the agent doesn't handle new commits inline.
      const actuallyReviewedSha = ctx.toolState.checkoutSha ?? params.commit_id;
      ctx.toolState.review = {
        id: reviewId,
        nodeId: reviewNodeId,
        reviewedSha: actuallyReviewedSha,
      };
      ctx.toolState.stagedReview = undefined;
      if (delta) {
        ctx.toolState.reviewOutcome = {
          commentsPosted: params.comments?.length ?? 0,
          commentsWithheld: findingAudit.withheld.length,
          suggestionsProven: suggestionCounts.proven,
          suggestionsUnproven: suggestionCounts.unproven,
          reviewUrl: result.data.html_url,
        };
      }

      ctx.toolState.wasUpdated = true;

      // a submitted review obsoletes the progress comment — the review IS the
      // durable artifact. owned here (not in main.ts) so cleanup is atomic with
      // submission and survives any path out of the run (success, timeout,
      // crash). deleteProgressComment sets progressComment = null, so a later
      // report_progress call short-circuits to a no-op.
      // best-effort: a cleanup failure must not turn a successful review into
      // a tool-call failure visible to the agent.
      await deleteProgressComment(ctx).catch((err) => {
        log.debug(`progress comment cleanup after review failed: ${err}`);
      });
      // also when there was none to delete: a later report_progress would
      // otherwise post a fresh comment beside the review
      ctx.toolState.progressComment = null;

      // detect commits pushed since checkout and guide the agent to review them
      // inline instead of dispatching a separate workflow run
      if (
        ctx.toolState.checkoutSha &&
        latestHeadSha &&
        latestHeadSha !== ctx.toolState.checkoutSha
      ) {
        const fromSha = ctx.toolState.checkoutSha;
        const toSha = latestHeadSha;
        // store the just-reviewed sha as beforeSha so the next checkout_pr computes
        // an incremental diff (fromSha..newHEAD).
        ctx.toolState.beforeSha = fromSha;
        // deliberately do NOT advance checkoutSha here. checkoutSha means "the sha
        // we actually checked out and analyzed", and the agent has not re-checked
        // out the new commits yet. leaving it at fromSha keeps reviewedSha ===
        // checkoutSha, so an immediate re-submit that skips the checkout_pr below is
        // caught by the duplicate guard instead of posting a second review against
        // an un-refetched diff. a real checkout_pr advances checkoutSha to the new
        // sha and unblocks the legitimate follow-up review.

        log.info(
          `new commits detected during review: ${fromSha.slice(0, 7)}..${toSha.slice(0, 7)}`,
        );

        return {
          success: true,
          reviewId,
          html_url: result.data.html_url,
          state: result.data.state,
          user: result.data.user?.login,
          submitted_at: result.data.submitted_at,
          posted_as: event,
          downgraded_from: event === requestedEvent ? undefined : requestedEvent,
          droppedComments: droppedComments.length > 0 ? droppedComments : undefined,
          duplicateComments: duplicateComments.length > 0 ? duplicateComments : undefined,
          diffCoverage,
          findingAudit: auditReportOrUndefined(findingAudit),
          newCommits: {
            from: fromSha,
            to: toSha,
            instructions:
              `new commits were pushed while you were reviewing. ` +
              `call \`${formatMcpToolRef(ctx.agentId, "checkout_pr")}\` again to fetch the latest version — it will compute the incremental diff automatically. ` +
              `submit another review covering only the new changes. do not repeat feedback from your previous review.`,
          },
        };
      }

      return {
        success: true,
        reviewId,
        html_url: result.data.html_url,
        state: result.data.state,
        user: result.data.user?.login,
        submitted_at: result.data.submitted_at,
        // what GitHub records, which a summary must report: a blocking verdict
        // the run may not cast is posted as a plain comment.
        posted_as: event,
        downgraded_from: event === requestedEvent ? undefined : requestedEvent,
        droppedComments: droppedComments.length > 0 ? droppedComments : undefined,
        duplicateComments: duplicateComments.length > 0 ? duplicateComments : undefined,
        diffCoverage,
        findingAudit: auditReportOrUndefined(findingAudit),
      };
    }),
  });
}

/**
 * What proportion of the PR diff the agent actually read before submitting.
 *
 * The pre-flight above nudges ONCE and then stands down, deliberately — it is a
 * prompt for attention, not a gate, and a gate that blocks every submission
 * would hold a good review hostage to a line the agent had no reason to open.
 * The cost of standing down is that a review which read 40% of the diff and one
 * that read all of it come out indistinguishable, and the low-coverage one is
 * the one a reader would want to weigh differently.
 *
 * So the number is recorded on the submission rather than discarded. Not in the
 * review body — a contributor is owed findings, not our telemetry — but in the
 * tool result and the job log, where the agent can see what it skipped and an
 * operator can see it in CI. Same discipline as the scan's coverage gaps: what
 * was not looked at is part of the result, not an absence in it.
 */
type ReviewDiffCoverage = {
  readLines: number;
  totalLines: number;
  percent: number;
  /** files with at least one unread region, most-unread first, capped */
  unreadFiles: { path: string; unreadLines: number }[];
};

/** how many unread files the summary names before it stops listing them */
const MAX_UNREAD_FILES_REPORTED = 10;

function summariseDiffCoverage(ctx: GitHubWriteToolContext): ReviewDiffCoverage | undefined {
  const state = ctx.toolState.diffCoverage;
  if (!state || state.totalLines === 0) return undefined;
  const breakdown = getDiffCoverageBreakdown({ state });
  const unreadFiles = breakdown.files
    .filter((f) => f.unreadRanges.length > 0)
    .map((f) => ({
      path: f.filename,
      unreadLines: countLinesInRanges({ ranges: f.unreadRanges }),
    }))
    .sort((a, b) => b.unreadLines - a.unreadLines)
    .slice(0, MAX_UNREAD_FILES_REPORTED);
  return {
    readLines: breakdown.coveredLines,
    totalLines: breakdown.totalLines,
    percent: Math.round(breakdown.coveragePercent),
    unreadFiles,
  };
}

function runDiffCoveragePreflight(params: { ctx: GitHubWriteToolContext }): void {
  const coverageState = params.ctx.toolState.diffCoverage;
  if (!coverageState) {
    log.debug("diff coverage pre-flight skipped: no diffCoverage state present in toolState");
    return;
  }
  if (coverageState.coveragePreflightRan) {
    log.debug("diff coverage pre-flight skipped: already ran in this session");
    return;
  }

  coverageState.coveragePreflightRan = true;
  log.debug(
    `diff coverage pre-flight start: diffPath=${coverageState.diffPath}, totalLines=${coverageState.totalLines}, tocEntries=${coverageState.tocEntries.length}, coveredRanges=${coverageState.coveredRanges.length}`,
  );
  const breakdown = getDiffCoverageBreakdown({ state: coverageState });
  const unread: Array<{ path: string; ranges: string; unreadLines: number }> = [];
  let unreadLines = 0;
  for (const file of breakdown.files) {
    if (file.unreadRanges.length === 0) continue;
    const rangesText = file.unreadRanges
      .map((range) => `${range.startLine}-${range.endLine}`)
      .join(", ");
    const fileUnreadLines = countLinesInRanges({ ranges: file.unreadRanges });
    unread.push({
      path: file.filename,
      ranges: rangesText,
      unreadLines: fileUnreadLines,
    });
    unreadLines += fileUnreadLines;
  }
  coverageState.lastBreakdown = renderDiffCoverageBreakdown({
    diffPath: coverageState.diffPath,
    breakdown,
  });
  log.debug(
    `diff coverage pre-flight breakdown: coveredLines=${breakdown.coveredLines}, unreadLines=${unreadLines}`,
  );

  if (unreadLines === 0) {
    log.debug("diff coverage pre-flight passed: no unread regions");
    return;
  }

  log.info(
    `diff coverage pre-flight nudge: unread lines=${unreadLines}, unread files=${unread.length}`,
  );
  const unreadText = unread
    .map((entry) => `- ${entry.path} (${entry.unreadLines} lines, ${entry.ranges})`)
    .join("\n");
  throw new Error(
    `diff coverage pre-flight: some TOC regions were not read before review submission. ` +
      `this is a one-time nudge — read the ranges below from ${coverageState.diffPath} on a best-effort basis, then call create_pull_request_review again. ` +
      `you are NOT obligated to read generated artifacts (lockfiles like pnpm-lock.yaml / package-lock.json / yarn.lock / Cargo.lock; codegen output like *.gen.*, *.pb.go, *.generated.*; snapshot/fixture dirs like __snapshots__/; migration metadata like drizzle/meta/, prisma migration SQL). ` +
      `if every unread region is generated, retry immediately without reading. ` +
      `this pre-flight will not block again in this review session.\n\n` +
      `unread TOC regions:\n${unreadText}\n\n` +
      `${coverageState.lastBreakdown}`,
  );
}

/**
 * A file at the reviewed commit, for the audit's citation check. Confined to
 * the repo root: the path is agent-supplied, and one that escapes it cannot be
 * a valid citation, so it reads as absent and the finding is withheld.
 */
function readReviewedFile(path: string): string | null {
  try {
    return readFileSync(resolveWithinCwd(resolveRepoRoot(), path), "utf-8");
  } catch {
    return null;
  }
}

/**
 * One-time nudge for 🚨/⚠️ comments submitted without an `audit`. Like the
 * diff-coverage pre-flight it blocks once and then stands down: a review that
 * still omits the audit posts as written, rather than being held hostage to a
 * field a broken tool-call decoder may be dropping.
 */
function runFindingAuditPreflight(params: {
  ctx: GitHubWriteToolContext;
  comments: {
    path: string;
    line: number;
    body?: string;
    audit?: unknown;
    finding_id?: string | undefined;
  }[];
  delta?: GateDelta | undefined;
}): void {
  if (params.ctx.toolState.findingAuditNudged) return;
  // a scanner-backed comment is withheld without an audit whatever its
  // severity, so it gets the same one chance to be fixed as a 🚨/⚠️ one.
  const introduced = new Set(params.delta?.introduced.map((f) => f.concern.id));
  const unaudited = params.comments.filter(
    (c) =>
      !c.audit &&
      (claimsBlockingSeverity(c.body) ||
        (c.finding_id !== undefined && introduced.has(c.finding_id))),
  );
  if (unaudited.length === 0) return;
  params.ctx.toolState.findingAuditNudged = true;
  log.info(`finding audit pre-flight nudge: ${unaudited.length} unaudited comment(s)`);
  throw new Error(
    `finding audit pre-flight: ${unaudited.length} 🚨/⚠️ or scanner-backed comment(s) carry no \`audit\`: ` +
      unaudited.map((c) => `${c.path}:${c.line}`).join(", ") +
      `. add \`audit\` to each, filled from your verification pass: \`resource_address\`, a verdict per \`coherence\` rule, \`exposure_path\`, \`impact\`, \`likelihood\`, \`exposure\`, and a verdict per \`caps\` rule — the parameter description lists every rule. ` +
      `the tool computes the severity from those inputs; you do not. then call create_pull_request_review again with the same review. ` +
      `this is a one-time nudge — it will not block again in this review session.`,
  );
}

/**
 * One-time nudge: every introduced finding of a customer-PR review must be
 * commented on (a comment citing its `finding_id`) or dismissed with a reason.
 * Like the audit nudge, it never blocks twice — a finding still unaddressed on
 * the retry is named in the review summary instead, where the author sees it.
 */
function runDeltaCoveragePreflight(params: {
  ctx: GitHubWriteToolContext;
  delta: GateDelta;
  comments: { finding_id?: string | undefined }[];
  dismissed: Dismissal[];
}): void {
  if (params.ctx.toolState.deltaCoverageNudged) return;
  const cited = params.comments.flatMap((c) => (c.finding_id ? [c.finding_id] : []));
  const missing = unaddressedFindings(params.delta, cited, params.dismissed);
  if (missing.length === 0) return;
  params.ctx.toolState.deltaCoverageNudged = true;
  log.info(`scan delta pre-flight nudge: ${missing.length} introduced finding(s) unaddressed`);
  throw new Error(
    `scan delta pre-flight: ${missing.length} introduced finding(s) are neither commented on nor dismissed: ` +
      missing
        .slice(0, 20)
        .map(
          (f) =>
            `${f.concern.id} (${f.concern.rule_id} at ${f.concern.location.file}:${f.concern.location.line ?? "?"})`,
        )
        .join(", ") +
      `. for each, either add an inline comment with that \`finding_id\` (and its \`audit\`), or list it in \`dismissed\` with the reason it needs no comment — stage them with stage_review, without resending what is already staged. ` +
      `then call create_pull_request_review again. this is a one-time nudge — it will not block again in this review session.`,
  );
}

/**
 * Prove the suggestions of scanner-backed comments by re-scan. A judgement's
 * suggestion has no rule to re-check, so it is unproven without a scan.
 * Keyed by the comment's index in `comments`.
 */
async function proveReviewSuggestions(
  ctx: GitHubWriteToolContext,
  comments: KindedComment[],
  changedFiles: ReadonlyMap<string, unknown> | undefined,
): Promise<Map<number, SuggestionProof>> {
  const proofs = new Map<number, SuggestionProof>();
  const candidates: SuggestionCandidate[] = [];
  comments.forEach((c, index) => {
    if (c.suggestion === undefined) return;
    if (c.provenance?.kind !== "scanner") {
      proofs.set(index, {
        index,
        proven: false,
        reason: "a review judgement has no scanner rule to re-check it against.",
      });
      return;
    }
    // the path is model text: only a file the pull request changes is ever rewritten
    if (!changedFiles?.has(c.path)) {
      proofs.set(index, {
        index,
        proven: false,
        reason: "its file is not one this pull request changes.",
      });
      return;
    }
    candidates.push({
      index,
      path: c.path,
      startLine: c.start_line ?? c.line,
      line: c.line,
      side: c.side === "LEFT" ? "LEFT" : "RIGHT",
      suggestion: c.suggestion,
      finding: c.provenance.finding,
    });
  });
  if (candidates.length === 0) return proofs;
  const results = await proveSuggestions(
    { repoCwd: process.cwd(), tmpdir: ctx.tmpdir, candidates },
    { scan: (cwd, files) => scanForProof(gateScanContext(ctx), cwd, files) },
  );
  for (const r of results) {
    proofs.set(r.index, r);
    log.info(
      `» suggestion prover: comment ${r.index} ${r.proven ? "proven" : "unproven"} — ${r.reason}`,
    );
  }
  return proofs;
}

type FooterOpts = { body: string; approved: boolean; hasComments: boolean; nonce: string };

/** The hidden marker that ties a posted review to the one submission that carried it. */
function submissionMarker(nonce: string): string {
  return `<!-- ARKWARDEN_REVIEW_SUBMISSION:${nonce} -->`;
}

/**
 * Whether a failed submission may still have posted the review: no HTTP status (the network
 * dropped, the request timed out), a 408, or a 5xx. Any other 4xx (a 422 validation failure, a
 * 403, a 404) was refused, so there is nothing on the PR to look for.
 */
export function isAmbiguousSubmitFailure(err: unknown): boolean {
  const status = getHttpStatus(err);
  return status === undefined || status === 408 || status >= 500;
}

/**
 * clear a pending review draft stranded on the PR by a prior hard-killed run
 * (workflow timeout, OOM) so the next createReview can succeed.
 *
 * GitHub enforces one-pending-review-per-user-per-PR. if the previous process
 * died between createReview(PENDING) and submitReview, the draft remains and
 * the next run's createReview 422s with "already has a pending review".
 * listReviews only exposes PENDING reviews to their author, but under the job token that
 * author is shared by every workflow, so only a draft carrying the engine's own divider
 * (stamped on the draft when it is staged) is deleted.
 *
 * if `originalErr` is not a pending-review 422, or no leftover is found, this
 * function rethrows `originalErr` so the caller surfaces the original failure.
 * delete failures with 404 (draft already gone) or 422 (draft submitted by a
 * concurrent caller) are swallowed — the caller's retry will succeed in both
 * cases. any other delete error is rethrown unchanged.
 *
 * known limitation: if two runs of this engine on the SAME PR share the authed token and
 * overlap in time, the loser's createReview 422s on the winner's still-active
 * draft. recovery would then delete the winner's active draft and the
 * winner's submitReview would 404. this is not distinguishable from a
 * genuinely-stranded draft via the review object alone (PENDING reviews
 * expose no created_at timestamp, and both reviews are authored by the same
 * bot user). rely on workflow-level concurrency controls (e.g. a concurrency
 * key keyed to the PR number) to prevent overlap.
 */
export async function clearStrandedPendingReview(
  ctx: GitHubWriteToolContext,
  params: {
    owner: string;
    repo: string;
    pull_number: number;
    originalErr: unknown;
  },
): Promise<void> {
  const originalErr = params.originalErr;
  const msg = originalErr instanceof Error ? originalErr.message.toLowerCase() : "";
  if (getHttpStatus(originalErr) !== 422 || !msg.includes("pending review")) throw originalErr;
  // if listReviews itself fails (5xx, rate limit, etc), surface the ORIGINAL
  // 422 rather than the listing failure — "pending review conflict" is the
  // real blocker the caller needs to see. hiding it behind a transient 502
  // sent agents chasing phantom server errors instead of retrying the
  // conflict. log the listing failure for diagnosis but do not mask.
  const reviews = await ctx.octokit
    .paginate(ctx.octokit.rest.pulls.listReviews, {
      owner: params.owner,
      repo: params.repo,
      pull_number: params.pull_number,
      per_page: 100,
    })
    .catch((listErr: unknown) => {
      // surface at info so operators not running at debug still see that
      // recovery was attempted (and why) before the original 422 bubbles up.
      log.info(
        `» listReviews failed during pending-review cleanup, surfacing original 422: ${errorMessage(listErr)}`,
      );
      throw originalErr;
    });
  // only a draft the engine staged (see createAndSubmitWithFooter): under the job token every
  // workflow shares one bot identity, and another workflow's pending review is not ours
  const leftover = reviews.find(
    (r) => r.state === "PENDING" && (r.body ?? "").includes(ARKWARDEN_DIVIDER),
  );
  if (!leftover?.id) throw originalErr;
  log.info(
    `» clearing leftover pending review ${leftover.id} (likely stranded by a killed prior run)`,
  );
  try {
    await ctx.octokit.rest.pulls.deletePendingReview({
      owner: params.owner,
      repo: params.repo,
      pull_number: params.pull_number,
      review_id: leftover.id,
    });
  } catch (cleanupErr) {
    const cleanupStatus = getHttpStatus(cleanupErr);
    if (cleanupStatus !== 404 && cleanupStatus !== 422) throw cleanupErr;
    log.debug(`» delete of leftover pending ${leftover.id} no-op (status ${cleanupStatus})`);
  }
}

/**
 * single-step createReview (event != PENDING) with stranded-draft recovery.
 * the body path goes through createAndSubmitWithFooter which already recovers
 * from a stranded PENDING draft at its own createReview call. the no-body path
 * used to call createReview directly with no recovery — so a PR whose previous
 * body-path run crashed between createReview(PENDING) and submitReview would
 * permanently 422 any subsequent no-body review (approve-with-no-feedback or
 * comments-only) until a body-path run happened to clear the draft.
 */
export async function createReviewWithStrandedRecovery(
  ctx: GitHubWriteToolContext,
  params: RestEndpointMethodTypes["pulls"]["createReview"]["parameters"],
): Promise<Awaited<ReturnType<typeof ctx.octokit.rest.pulls.createReview>>> {
  try {
    return await ctx.octokit.rest.pulls.createReview(params);
  } catch (err) {
    await clearStrandedPendingReview(ctx, {
      owner: params.owner,
      repo: params.repo,
      pull_number: params.pull_number,
      originalErr: err,
    });
    return await ctx.octokit.rest.pulls.createReview(params);
  }
}

async function createAndSubmitWithFooter(
  ctx: GitHubWriteToolContext,
  params: RestEndpointMethodTypes["pulls"]["createReview"]["parameters"],
  opts: FooterOpts,
) {
  // create as PENDING (strip event) so we get the review ID before publishing
  const { event: _, ...stagedParams } = params;
  // the draft is stamped as the engine's, so a later run can tell a draft it stranded from one
  // another workflow staged under the same bot identity
  const pendingParams = {
    ...stagedParams,
    body: `${ARKWARDEN_DIVIDER}\n${submissionMarker(opts.nonce)}`,
  };
  let pending: Awaited<ReturnType<typeof ctx.octokit.rest.pulls.createReview>>;
  try {
    pending = await ctx.octokit.rest.pulls.createReview(pendingParams);
  } catch (err) {
    await clearStrandedPendingReview(ctx, {
      owner: params.owner,
      repo: params.repo,
      pull_number: params.pull_number,
      originalErr: err,
    });
    pending = await ctx.octokit.rest.pulls.createReview(pendingParams);
  }
  if (!pending.data.id) {
    throw new Error(`createReview returned invalid data: ${JSON.stringify(pending.data)}`);
  }

  // once the pending draft exists, GitHub only allows one pending review per
  // user per PR — so ANY failure between here and successful submit must
  // clean up, not just a submitReview throw. getApiUrl() can throw if
  // API_URL is misconfigured, and future footer-building changes could
  // introduce new throw paths. keep the whole body wrapped.
  try {
    // Fix buttons are suppressed on approving reviews — those are mergeable
    // by definition (the `> ✅ No new issues found.` tier, with no inline
    // comments), so dispatching a fix run would be a UX trap. A standalone run
    // has no backend to dispatch one, and `getApiUrl` would point the button
    // at a host that serves no trigger route.
    const customParts: string[] = [];
    if (!opts.approved && isBackendConfigured()) {
      const apiUrl = getApiUrl();
      const labels = scaffoldingStrings(ctx.payload.language);
      if (opts.hasComments) {
        const fixAllUrl = `${apiUrl}/trigger/${ctx.repo.owner}/${ctx.repo.name}/${params.pull_number}?action=fix&review_id=${pending.data.id}`;
        const fixApprovedUrl = `${apiUrl}/trigger/${ctx.repo.owner}/${ctx.repo.name}/${params.pull_number}?action=fix-approved&review_id=${pending.data.id}`;
        customParts.push(
          `[${labels.fixAll} ➔](${fixAllUrl})`,
          `[${labels.fixApproved} ➔](${fixApprovedUrl})`,
        );
      } else {
        const fixUrl = `${apiUrl}/trigger/${ctx.repo.owner}/${ctx.repo.name}/${params.pull_number}?action=fix&review_id=${pending.data.id}`;
        customParts.push(`[${labels.fixIt} ➔](${fixUrl})`);
      }
    }

    const footer = buildArkwardenFooter({
      customParts,
      model: ctx.toolState.model,
      fallbackFrom: ctx.toolState.modelFallback?.from,
      language: ctx.payload.language,
    });

    return await ctx.octokit.rest.pulls.submitReview({
      owner: params.owner,
      repo: params.repo,
      pull_number: params.pull_number,
      review_id: pending.data.id,
      event: params.event!,
      body: redactSecrets(defangRemoteImages(opts.body)) + footer + submissionMarker(opts.nonce), // LLM02: scrub the review summary body
    });
  } catch (err) {
    // anything failed after the pending draft was created. leaving the draft
    // on the PR would cause the agent's retry to fail with "already has a
    // pending review" (GitHub's one-pending-per-user-per-PR limit). best-effort
    // cleanup so retries start from a clean slate. the cleanup itself may
    // 404/422 (review already submitted by a concurrent caller, or the PR
    // was closed mid-flight) — log and swallow those so the original error
    // isn't masked.
    try {
      await ctx.octokit.rest.pulls.deletePendingReview({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pull_number,
        review_id: pending.data.id,
      });
      log.debug(`» deleted leftover pending review ${pending.data.id} after failure`);
    } catch (cleanupErr) {
      log.debug(
        `» failed to delete pending review ${pending.data.id}: ${errorMessage(cleanupErr)}`,
      );
    }
    throw err;
  }
}

/**
 * Count a review that reached the PR although its submission failed without saying whether it
 * had posted (see `isAmbiguousSubmitFailure`). GitHub can post the review and then fail the
 * response, and the stop gate reads `toolState.review`, so a run that did review would be
 * nudged to review again and, with its retries spent, failed.
 *
 * Adopts only the review that submission posted: one the engine's own account wrote (the
 * ArkWarden footer, as `isOwnComment` requires) whose body carries the nonce that submission
 * put there, on the commit it named, with as many inline comments as it sent. Another review by
 * the same bot, or a run's earlier one, carries a different nonce. A failed listing leaves the
 * gate as it was.
 */
export async function adoptLandedReview(ctx: GitHubWriteToolContext): Promise<void> {
  const failure = ctx.toolState.reviewSubmitFailure;
  if (!failure || ctx.toolState.review) return;
  try {
    const reviews = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listReviews, {
      owner: ctx.repo.owner,
      repo: ctx.repo.name,
      pull_number: failure.pullNumber,
      per_page: 100,
    });
    const marker = submissionMarker(failure.nonce);
    const landed = reviews.find(
      (r) =>
        r.state !== "PENDING" &&
        r.user?.type === "Bot" &&
        (isArkwarden(r.user.login) || r.user.login.replace("[bot]", "") === "github-actions") &&
        (r.body ?? "").includes(ARKWARDEN_DIVIDER) &&
        (r.body ?? "").includes(marker) &&
        (failure.commitId === undefined || r.commit_id === failure.commitId),
    );
    if (!landed) return;
    if (failure.commentCount > 0) {
      const comments = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listCommentsForReview, {
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        pull_number: failure.pullNumber,
        review_id: landed.id,
        per_page: 100,
      });
      if (comments.length !== failure.commentCount) return;
    }
    ctx.toolState.review = {
      id: landed.id,
      nodeId: landed.node_id,
      reviewedSha: ctx.toolState.checkoutSha ?? landed.commit_id ?? failure.commitId,
    };
    ctx.toolState.reviewSubmitFailure = undefined;
    log.info(
      `» review ${landed.id} reached pull request #${failure.pullNumber} although its submission failed without a response — counting it`,
    );
  } catch (err) {
    log.debug(`» could not re-list reviews after a failed submission: ${errorMessage(err)}`);
  }
}

/**
 * report the review node ID so the WorkflowRun is marked as "review submitted".
 * exported for use in main.ts post-agent cleanup.
 */
export async function reportReviewNodeId(
  ctx: GitHubWriteToolContext,
  params: { nodeId: string },
): Promise<void> {
  await patchWorkflowRunFields(ctx, { reviewNodeId: params.nodeId });
}
