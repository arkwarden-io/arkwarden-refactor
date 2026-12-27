import type { DiffCoverageState } from "@arkwarden/ci/diffCoverage";
import {
  type ProgressComment,
  type ProgressCommentType,
  parseProgressComment,
} from "@arkwarden/ci/progressComment";
import type { AgentUsage } from "@arkwarden/models/usage";
import type { ModelSource } from "@arkwarden/report-contract/enums";
import { DispatchRecorder } from "#app/agents/dispatchMetrics";
import type { AgentId } from "#app/external";
import type { FindingDisclosure } from "#app/host/visibility";
import type { ModuleContract } from "#app/mcp/moduleContracts";
import type { PushConfirmation } from "#app/mcp/pushConfirmation";
import type { StagedReview } from "#app/mcp/review";
import { createScanSession, type ScanSession } from "#app/mcp/terraform/scanSession";
import type { PrepResult } from "#app/prep/types";
import type { AgentDiagnostic } from "#app/utils/agent/agentHangReport";
import type { FreeModelPolicy } from "#app/utils/agent/freeModelPolicy";
import { log } from "#app/utils/cli";
import type { UserFacingLanguage } from "#app/utils/config/payload";
import type { TodoTracker } from "#app/utils/prompt/todoTracking";

type BackgroundProcess = {
  pid: number;
  outputPath: string;
  pidPath: string;
};

export type StoredPushDest = {
  remoteName: string;
  remoteBranch: string;
  localBranch: string;
};

/**
 * Valid inline-comment anchor lines per side at a particular checkout SHA.
 * Lives here (not in `mcp/review.ts`) so `ToolState` — which caches
 * `Map<path, CommentableLines>` per checkout — does not pull the MCP server
 * graph into every consumer of run state (the action's main loop, agent
 * harnesses, cf-worker indexing).
 *
 * `patch` is the raw unified diff the two sets were derived from, carried on the
 * same snapshot so snippet-based re-anchoring (mcp/reviewAnchor.ts) reads the
 * text pinned to the SAME sha as the anchors. A second listFiles at re-anchor
 * time would return the LATEST PR state, which is exactly the drift the
 * anchors-by-sha cache exists to prevent. Absent for a file with no textual
 * patch (binary, pure rename, mode-only change).
 */
export type CommentableLines = {
  RIGHT: Set<number>;
  LEFT: Set<number>;
  patch?: string | undefined;
};

/**
 * mutable per-run record of facts that occurred during execution. shared
 * between the action process and the MCP server (one process — toolState is
 * just a JS object passed by reference into both surfaces).
 *
 * design rule: ToolState is LITERAL. each field records a thing that
 * happened — `review` is set when `create_pull_request_review` succeeded,
 * `finalSummaryWritten` flips when `report_progress` wrote a non-plan body,
 * `selectedMode` is set when `select_mode` was called. fields should never
 * encode the absence of an event ("unsubmittedReview", "missingArtifact"),
 * speculative state, or values derived from other fields.
 *
 * any predicate the rest of the code needs ("the agent picked review mode but
 * never produced a review or progress write") is computed inline at the call
 * site, not stored. derived state in this struct invariably drifts from the
 * literal fields under refactors and is the wrong layer for the check.
 *
 * write narrowly: prefer adding state inside the tool that mutates it (e.g.
 * `create_pull_request_review` populates `toolState.review`) and reading
 * narrowly elsewhere. don't introduce flags from main.ts that mirror what an
 * MCP tool already records.
 */
/** What a customer-PR review posted: the counts the Cloud records per run. */
interface ReviewOutcome {
  commentsPosted: number;
  commentsWithheld: number;
  suggestionsProven: number;
  suggestionsUnproven: number;
  reviewUrl?: string | undefined;
}

/** What the re-review did with the threads of findings the PR no longer introduces. */
export interface FixedThreads {
  resolved: number;
  /** fixed, but the token may not resolve threads (`contents: write`) */
  unresolved: number;
}

export interface ToolState {
  // where we're allowed to push - base repo initially, fork URL for fork PRs
  // set by setupGit, updated by checkout_pr. always set before push validation.
  pushUrl?: string;
  // what setupGit pointed `origin` at. git_fetch authenticates to whatever
  // origin names, so it refuses once origin no longer matches this.
  originUrl?: string;
  // push destination set by checkout_pr - used as primary source in push_branch
  // because git config reads can fail in certain environments
  pushDest?: StoredPushDest;
  // HEAD identity captured by setupGit at run start. load-bearing for the
  // checkout_pr initial-branch invariant: the only sanctioned HEAD positions
  // when calling checkout_pr are the run-entry HEAD or the target `pr-N`.
  // blocks the zed-style cross-PR clobber where a subagent left HEAD on
  // someone else's `pr-X` and the orchestrator's next checkout_pr inherited
  // that position.
  //
  // discriminated by `kind` because `git rev-parse --abbrev-ref HEAD` returns
  // the literal sentinel string `"HEAD"` on detached entry, which is the
  // default state from `actions/checkout` on `pull_request` events (it
  // checks out the merge commit as a detached SHA). without the kind tag,
  // detached-entry runs would trivially accept any future detached state.
  initialHead?: { kind: "branch"; name: string } | { kind: "detached"; sha: string };
  // the commit HEAD pointed at when the run started, for either kind of
  // initialHead. A branch name is not a baseline: the agent can commit on it,
  // branch off, or move it, and every "what did this run change" gate that
  // resolved the name afterwards would see an empty diff.
  initialSha?: string | undefined;
  // issue or PR number (same number space in GitHub)
  issueNumber?: number;
  // PR/issue numbers this run CREATED (create_pull_request / create_issue).
  // read by the REST-write scope guard (mcp/scope.ts) so the agent may edit the
  // body of / comment on a PR or issue it opened this run, even though that
  // number differs from the run's triggering issue_number. a merely checked-out
  // PR is intentionally NOT recorded here — checkout_pr is agent-controlled, so
  // letting it widen write scope would defeat the guard.
  createdTargets?: Set<number>;
  // the pull requests (not issues) this run opened: the ones the end-of-run relabel covers
  createdPullRequests?: Set<number>;
  // where each of those pull requests stood when it opened (head branch, head commit): the
  // `pull-requests` output, which a verdict job reads to find the exact commit to judge
  createdPullRequestHeads?: Map<
    number,
    { headRef: string; headSha: string | undefined; nodeId?: string | undefined }
  >;
  // PR HEAD sha at checkout time — used to detect new commits pushed during a review
  checkoutSha?: string;
  // commentable lines per file at checkoutSha — captured during checkout_pr so
  // review-time inline-comment validation matches the diff GitHub will anchor
  // to (commit_id=checkoutSha). without this, a PR update between checkout and
  // review would make listFiles (latest HEAD) disagree with the anchor,
  // silently dropping valid comments or letting invalid ones through.
  //
  // commentableLinesPullNumber records WHICH PR this snapshot belongs to. if
  // the agent checks out PR B and then reviews PR A in the same session, the
  // cached snapshot for B would silently mis-validate A's comments — keying
  // by PR number forces a re-fetch when the target changes.
  //
  // commentableLinesCheckoutSha pins the snapshot to the SHA it was built
  // against. if a second checkout_pr for the SAME PR bumps checkoutSha but
  // fails before repopulating the cache (e.g., listFiles rate-limits), the
  // stale snapshot would silently mis-validate comments against the new SHA.
  // comparing both fields forces a re-fetch when either moves.
  commentableLinesByFile?: Map<string, CommentableLines>;
  commentableLinesPullNumber?: number;
  // the pull request a run with no scoped number is bound to, written once: the one its
  // triggering event is about (see `bindTriggeringPull`), else the first it checked out (see
  // `recordCheckedOutPull`). once the run holds outsider text, the review tools are bound to it,
  // whatever is checked out later
  boundPullNumber?: number;
  commentableLinesCheckoutSha?: string | undefined;
  // SHA to diff incrementally against — set from event payload on first checkout,
  // then from checkoutSha when review.ts detects new commits mid-review
  beforeSha?: string;
  selectedMode?: string;
  // number of remediation PRs opened this run. set only in Remediate mode by
  // create_pull_request; read by the max_prs guardrail (mcp/guardrails.ts).
  remediationPrsOpened?: number;
  // the guardrail refusals that stopped a pull request from opening this run (open-PR caps and
  // the overlap check), written by recordPrRefusal and rendered in the job summary at the end.
  prRefusals?: { what: string; detail: string; fix: string }[];
  // (destination repository, branch) → the commit push_branch pushed there this run,
  // keyed by `pushedHeadKey`. read by the pushed-head guardrail: a write mode's PR may
  // only present a commit this run pushed, because the push is where every content
  // guardrail runs.
  pushedHeads?: Map<string, string>;
  // the keys (as in `pushedHeads`) of the remote branches this run CREATED: git reported
  // "[new branch]" for the first push. Read by the end-of-run orphan cleanup, which deletes only
  // a branch that did not exist before the run (a branch it merely updated may be a person's).
  createdRemoteBranches?: Set<string>;
  // what each remediation push was confirmed with, in order: the answer to the
  // elicitation `push_branch` asked, or that the client could not be asked (see
  // mcp/pushConfirmation.ts). Written into the signed evidence bundle at the end of the run.
  pushConfirmations?: PushConfirmation[];
  // the terraform tool-to-tool session: the baseline/scan/plan/cost/refactor
  // signals the terraform MCP tools hand to one another and to end-of-run
  // reporting. Extracted from this god-bag into its own typed, documented
  // channel (mcp/terraform/scanSession.ts) so the coupling and its load-bearing
  // ordering are visible and testable instead of being loose fields here. Reach
  // it through `scanSessionOf(toolState)`.
  scanSession?: ScanSession;
  // the `.tf` text of every git module on the catalogue (what an `org:` entry
  // expanded to, and those named one by one), read at the ref each entry pins,
  // keyed by the entry's verbatim source. set once at run start
  // (utils/github/orgModules.ts); read by module_extraction_candidates to match
  // those modules by real signature, and by mcp/moduleContracts.ts.
  // The catalogue string cannot carry it. Absent on a local session, which has
  // no GitHub client to expand `org:` with.
  orgModuleHcl?: Map<string, string>;
  // the interfaces of the catalogue's registry modules read so far this run, by source and
  // constraint, so `list_modules` does not ask the registry again for what the prompt already
  // shows (see mcp/moduleContracts.ts)
  moduleContracts?: Map<string, ModuleContract>;
  // number of prepush hook failures this run. push_branch runs the hook
  // while this is 0 and skips it once non-zero; never decremented within
  // a run.
  prepushFailureCount: number;
  // open memo scope for `changedFilesSinceRunStart` — see
  // `withChangedFilesMemo` in mcp/guardrails.ts. Present only while a push's
  // gate sequence is running; `files` is null until the first gate asks. NOT a
  // run-lifetime cache: it exists so ~7 gates that run back-to-back with no
  // commit between them share one `git diff` (and one `rev-parse` of the run-start
  // commit, `base`) instead of spawning their own.
  changedFilesMemo?: { files: string[] | null; base?: string } | undefined;
  backgroundProcesses: Map<string, BackgroundProcess>;
  review?: {
    id: number;
    nodeId: string;
    reviewedSha: string | undefined;
  };
  // set when a `create_pull_request_review` submission failed in a way that leaves it unknown
  // whether GitHub posted the review (no response, a timeout, a 5xx), cleared when one succeeds.
  // A 4xx did not post, so it is never recorded. The stop gate looks for the review before it
  // calls the run review-less (`adoptLandedReview`): `nonce` is the marker that submission put in
  // its body, so only that very review can be adopted, and `commentCount` the inline comments it
  // carried.
  reviewSubmitFailure?:
    | { pullNumber: number; commitId: string | undefined; nonce: string; commentCount: number }
    | undefined;
  // calls to tools that write to GitHub which have not come back yet. An agent can die while its
  // review is still being posted, so the stop gate waits for these before it reads `review`.
  writesInFlight?: Set<Promise<unknown>>;
  // comments and dismissals stage_review holds for the next review submission
  stagedReview?: StagedReview | undefined;
  // refusals per inline-comment position of comments that carried neither text
  // nor a suggestion; a comment refused too often is dropped (mcp/review.ts)
  emptyCommentRefusals?: Map<string, number>;
  // dedupe key: parent review comment_id → most-recent reply written this
  // session by reply_to_review_comment. used by duplicateReplyDecision to
  // skip identical-body re-emissions of the same call (PR #610 root cause).
  // body-keyed (not just id-keyed) so legitimate follow-up replies with
  // different content still go through.
  reviewReplies?: Map<
    number,
    { commentId: number; url: string | undefined; bodyWithFooter: string }
  >;
  dependencyInstallation?: {
    status: "not_started" | "in_progress" | "completed" | "failed";
    promise: Promise<PrepResult[]> | undefined;
    results: PrepResult[] | undefined;
  };
  // undefined = no comment yet, object = active comment, null = deliberately deleted
  progressComment: ProgressComment | null | undefined;
  // immutable snapshot: true if a progress comment was pre-created at init time.
  // survives deleteProgressComment so handleAgentResult can still detect "expected but never reported".
  hadProgressComment: boolean;
  lastProgressBody?: string;
  wasUpdated?: boolean;
  // set after a non-plan report_progress successfully writes the final summary.
  // decoupled from todoTracker.enabled so cleanup detection survives API failures.
  finalSummaryWritten?: boolean;
  // set when create_issue_comment posted a standalone comment on the run's OWN
  // target issue/PR. signals the progress comment is now redundant chrome so
  // run-end cleanup deletes it even though report_progress finalized.
  answerCommentPosted?: boolean;
  // why this run holds text from somebody with no write access (an outsider's issue
  // comment, PR body or review thread read mid-run, or the trigger itself), when it does:
  // it then persists no PR summary and writes nothing to GitHub
  untrustedTextReason?: string;
  // why this run read text a third party wrote that is not a GitHub user (a registry module's
  // description, a provider's schema): it persists no PR summary, but pushes
  thirdPartyTextReason?: string;
  // ids of the comments create_issue_comment posted this session: the run's own,
  // so edit_issue_comment may change them whatever account the token posts as
  ownCommentIds?: Set<number>;
  // set by select_mode when Plan + issue_number and plan-comment API returns existing plan (for report_progress target_plan_comment)
  existingPlanCommentId?: number;
  previousPlanBody?: string;
  // absolute path to the PR summary markdown file the agent edits in place.
  // seeded by main.ts before the agent starts when payload.generateSummary is set;
  // read back at end-of-run to persist to DB.
  summaryFilePath?: string;
  // exact bytes of the seeded snapshot file at run start. compared against
  // the file content at end-of-run to detect "agent never touched it" — in
  // that case persistSummary skips the DB write (saving the seed verbatim
  // would either re-write what the DB already has, on incremental runs, or
  // serialize the placeholder scaffold, on first runs).
  summarySeed?: string;
  // set to true after persistSummary completes once. prevents the error-path
  // call (which exists so a successful agent edit before a crash still gets
  // persisted) from redundantly re-running the DB PATCH on the
  // success-then-late-throw path.
  summaryPersistAttempted?: boolean;
  // true when the workflow passed `output_schema`: the run owes a `set_output`
  // call. set by main.ts once the schema resolves; the post-run gates nudge for
  // it once, and main.ts fails the run if a successful agent still never called it.
  outputRequired?: boolean;
  output?: string | undefined;
  usageEntries: AgentUsage[];
  // specialist-routing watch (see agents/dispatchMetrics.ts). accumulates
  // across agent invocations for the same reason `usageEntries` does — a
  // post-run resume or a transient-provider retry is the same run's cost.
  dispatchMetrics: DispatchRecorder;
  model?: string | undefined;
  // which agent harness ran the run, recorded where the model is routed. Unset on a run that
  // never reached the model (a model-free review), which the report leaves out.
  harness?: AgentId | undefined;
  // whose credential served the model, recorded where the model is routed: a managed proxy token
  // (`managed`), the user's own provider key (`own_key`), or the free model the managed or BYOK
  // route fell back to (`free_fallback`). Unset when the run named no model or chose the free
  // model itself, which the report leaves out rather than guess.
  modelSource?: ModelSource | undefined;
  // set by main.ts when the BYOK fallback engaged (configured model needed
  // a provider key the runner didn't have). carried into PR-comment footers
  // so users can see "Using <free model> (credentials for <configured> not
  // configured)" rather than just being silently downgraded. literal record
  // of an event that happened — matches the ToolState design rule.
  modelFallback?: { from: string } | undefined;
  // whether this run may be served by the free hosted model, decided once at the start from
  // `allow_free_model`, the repository's visibility and whether the run is Cloud-connected
  // (`utils/agent/freeModelPolicy`). Unset counts as refused: a run that never decided cannot
  // know it is on a public, unconnected repository.
  freeModelPolicy?: FreeModelPolicy | undefined;
  // user-facing language for fixed comment/footer chrome (mirrors payload.language,
  // seeded in main.ts). "en"/undefined → the default English labels.
  language?: UserFacingLanguage | undefined;
  todoTracker?: TodoTracker | undefined;
  diffCoverage?: DiffCoverageState | undefined;
  // set once create_pull_request_review has asked for a finding audit on
  // unaudited 🚨/⚠️ comments; the nudge never blocks a second time.
  findingAuditNudged?: boolean | undefined;
  // set once create_pull_request_review has asked the agent to comment on or
  // dismiss every introduced finding of the scan delta; never blocks twice.
  deltaCoverageNudged?: boolean | undefined;
  // what a customer-PR review posted, for the Cloud report. Set when the review
  // is submitted; undefined on every other run.
  reviewOutcome?: ReviewOutcome | undefined;
  fixedThreads?: FixedThreads | undefined;
  // mutable handle the agent harness writes to as a run progresses (recent
  // stderr ring buffer reference, last provider-error label, event count).
  // read by main.ts's outer catch so a watchdog-fired activity timeout still
  // surfaces the same agent-side context the harness's own catch path returns
  // via `result.error`. see `utils/agentHangReport.ts`.
  agentDiagnostic?: AgentDiagnostic | undefined;
  // when GitHub cancels the job (`utils/run/jobDeadline`), unset when it is not known. The
  // optional finalisation steps read it to stay inside what is left of the job.
  jobEndsAtMs?: number | undefined;
  // which findings the run's annotations, job summary, log and review may name (rule, file,
  // resource): all, only those the change introduced, or none. Decided once from the
  // repository's visibility and the `details` input (`utils/run/findingDetails`). Unset counts as
  // none: a public repository's checks are public, and a run that never decided cannot know it is
  // not one.
  findingDetails?: FindingDisclosure | undefined;
}

interface InitToolStateParams {
  progressComment: { id: string; type: ProgressCommentType } | undefined;
}

/**
 * The key of a branch this run pushed in `ToolState.pushedHeads`. The destination
 * repository is part of it: a branch pushed to a fork is not the branch of that
 * name on origin, so only a push to origin (no `remoteUrl`) counts as having pushed
 * origin's branch (a PR's head, a branch `delete_branch` may remove). A space
 * cannot appear in a branch name, so the two parts cannot run together.
 */
export function pushedHeadKey(branch: string, remoteUrl?: string): string {
  return `${remoteUrl ?? "origin"} ${branch}`;
}

export function initToolState(params: InitToolStateParams): ToolState {
  const resolved = parseProgressComment(params.progressComment);

  if (resolved) {
    log.info(`» using pre-created progress comment: ${resolved.id} (${resolved.type})`);
  }

  return {
    progressComment: resolved,
    hadProgressComment: !!resolved,
    prepushFailureCount: 0,
    backgroundProcesses: new Map(),
    createdTargets: new Set(),
    usageEntries: [],
    dispatchMetrics: new DispatchRecorder(),
    scanSession: createScanSession(),
  };
}
