import { createHash } from "node:crypto";
import { errorMessage } from "@arkwarden/core/errors";
import { type } from "arktype";
import { PRODUCT_NAME, PRODUCT_SLUG } from "#app/brand";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { addFooter } from "#app/mcp/comment";
import { runMode } from "#app/mcp/guardrails/paths";
import { noteReadFrom } from "#app/mcp/outsiderText";
import { assertTargetInScope } from "#app/mcp/scope";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";
import { assertWritableMode } from "#app/mcp/writableMode";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { mapWithConcurrency } from "#app/utils/concurrency";
import type { OctokitWithPlugins } from "#app/utils/github/github";

/**
 * Stale-fix self-healing. An ArkWarden remediation PR is "base + a minimal,
 * proven fix". When the base branch advances after the PR is opened, the PR goes
 * stale: its diff is computed against an old base, the concern may already be
 * resolved upstream (a human fixed it, or the base changed the file), or the
 * branch simply needs re-deriving on the new base. A scheduled `RefreshRemediation`
 * run sweeps the open remediation PRs and, per PR, either re-derives the fix on
 * the current base and force-updates it, closes it as already-resolved, or leaves
 * it for a human when someone has added their own commits.
 *
 * This file is the GitHub-orchestration seam: a pure classifier (`assessStaleFix`)
 * that decides what to do from git facts, the read tool that surfaces the open
 * remediation PRs with their staleness, and the focused write tool that closes a
 * now-redundant PR. The actual re-derive/validate/verify loop is driven by the
 * mode prompt using the existing scan/validate/verify/push tools — no git merge
 * is performed (re-deriving on the fresh base avoids conflict resolution entirely
 * and keeps the PR diff to exactly the fix).
 */

// the branch-name conventions ArkWarden opens PRs under: `remediate/<group-id>`
// (incl. `remediate/batch-<hash>`) for a fix and `arkwarden/generate-<slug>` for
// a generation. The naming is the primary "this is ArkWarden's PR" signal.
const REMEDIATION_BRANCH = /^(?:remediate\/|arkwarden\/generate-)/;

/** the head branches this engine opens its own PRs from. */
export const ENGINE_PR_BRANCH = /^(?:remediate\/|remediate-refactor\/|arkwarden\/)/;

/** whether a remote branch name is one this engine opens PRs from. A guarded
 *  mode may only push to such a name: any other existing branch is a person's
 *  (a release or feature branch) and no guardrail here is entitled to move it. */
export function isEngineBranch(name: string): boolean {
  return ENGINE_PR_BRANCH.test(name);
}

/** true when `branch` is an ArkWarden remediation/generation branch. */
export function isRemediationBranch(branch: string): boolean {
  return REMEDIATION_BRANCH.test(branch);
}

/** the `<group-id>` of a `remediate/<group-id>` branch (the scan group id that
 * keys the fix), or null for a generation branch / non-remediation branch. A
 * `--<base>` suffix (see [[remediationBranchSuffix]]) is not part of the id. */
export function groupIdFromBranch(branch: string): string | null {
  return branch.match(/^remediate\/(.+?)(?:--.+)?$/)?.[1] ?? null;
}

/** the longest base name a remediation branch carries whole. */
const MAX_BASE_SLUG = 64;

/**
 * What a remediation branch name carries after its group id: nothing when the
 * PR targets the repository default branch, `--<base>` otherwise — slugged for
 * a ref, with a hash of the raw name when the slug changed it.
 *
 * The group id is a hash of the file (or rule) alone, so the same fix aimed at
 * two base branches — or at two repos whose roots are both `main.tf` — named
 * the same branch, and a run that found it taken improvised another name the
 * refresh and concurrency tools could not see. A default-branch fix keeps the
 * plain name, so the PRs already open under it are still found and refreshed.
 */
export function remediationBranchSuffix(
  base: string | undefined,
  defaultBranch: string | undefined,
): string {
  if (!base || !defaultBranch || base === defaultBranch) return "";
  // the slug folds the base's `/` into one ref component, and a filesystem
  // holds a component of at most 255 bytes: a long base is cut, and hashed
  const slug = base.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, MAX_BASE_SLUG);
  if (slug === base) return `--${slug}`;
  // a lossy slug is shared — `release/1.0` and `release-1.0` — so a fix built
  // on one base would be force-pushed into the PR targeting the other
  return `--${slug}-${createHash("sha1").update(base).digest("hex").slice(0, 8)}`;
}

/** an open remediation PR, as far as naming a group's branch needs it. */
export interface OpenRemediationPr {
  head: string;
  base: string;
}

/**
 * The branch a remediation group's fix is pushed to: the head of the PR already
 * open for this group into this exact base, when there is one, else
 * `remediate/<id>` plus [[remediationBranchSuffix]].
 *
 * The open PR wins because its name may predate the current naming — opened
 * before the base suffix existed, or under an unhashed suffix — and Remediate
 * keys idempotency on the name, so a newly computed one opened a duplicate PR.
 * A head that another open PR also proposes into a different base is never
 * reused: pushing to it would rewrite that PR too.
 */
export function remediationBranchFor(
  id: string,
  base: string | undefined,
  defaultBranch: string | undefined,
  open: readonly OpenRemediationPr[] | undefined,
): string {
  const computed = `remediate/${id}${remediationBranchSuffix(base, defaultBranch)}`;
  const heads = (open ?? [])
    .filter((pr) => pr.base === base && groupIdFromBranch(pr.head) === id)
    .map((pr) => pr.head)
    .filter((head) => !(open ?? []).some((pr) => pr.head === head && pr.base !== base));
  return heads.includes(computed) ? computed : (heads[0] ?? computed);
}

/** one listing per run, keyed by the run's tool state */
const openPrsByRun = new WeakMap<object, Promise<OpenRemediationPr[]>>();

/**
 * This repository's open `remediate/*` PRs, for [[remediationBranchFor]]. Empty
 * without a GitHub client (a local session) or when the API call fails: the
 * group then gets the computed name, as it did before open PRs were consulted.
 * Only Remediate pushes to a group's branch, so no other mode pays for the call.
 *
 * Listed once per run, since every scan-family tool call asks. A PR this run
 * opens later is pushed under the computed name, which is what naming falls
 * back to anyway. A failed listing is not kept, so the next call tries again.
 * The open-PR cap in guardrails lists for itself: it must count those PRs.
 */
export function listOpenRemediationPrs(ctx: {
  octokit?: OctokitWithPlugins | undefined;
  repo?: { owner?: string; name?: string } | undefined;
  toolState?: Pick<ToolState, "selectedMode"> | undefined;
  // the pinned mode counts as chosen: a pinned Remediate run that never called
  // select_mode still gets the duplicate-PR check
  payload?: { mode?: string | undefined } | undefined;
}): Promise<OpenRemediationPr[]> {
  const { octokit, repo, toolState } = ctx;
  if (!toolState || runMode({ toolState, payload: ctx.payload }) !== "Remediate") {
    return Promise.resolve([]);
  }
  if (!octokit || !repo?.owner || !repo.name) return Promise.resolve([]);
  const cached = openPrsByRun.get(toolState);
  if (cached) return cached;
  const listing = octokit
    .paginate(octokit.rest.pulls.list, {
      owner: repo.owner,
      repo: repo.name,
      state: "open",
      per_page: 100,
    })
    .then((open) =>
      open
        // a fork's branch of the same name is not one this run can push to
        .filter((pr) => pr.head.repo?.id === pr.base.repo.id && groupIdFromBranch(pr.head.ref))
        .map((pr) => ({ head: pr.head.ref, base: pr.base.ref })),
    )
    .catch((e: unknown) => {
      openPrsByRun.delete(toolState);
      log.warning(`» could not list open remediation PRs: ${errorMessage(e)}`);
      return [];
    });
  openPrsByRun.set(toolState, listing);
  return listing;
}

/** core matcher: a NON-EMPTY identity string (a GitHub login or a git author
 * name) that belongs to a bot — ArkWarden's own, or any `[bot]` account. */
function matchesBotIdentity(identity: string): boolean {
  const normalized = identity.replace(/\[bot\]$/i, "").toLowerCase();
  return (
    normalized === PRODUCT_SLUG || normalized === `${PRODUCT_SLUG}dev` || /\[bot\]$/i.test(identity)
  );
}

/** a git author email belonging to a bot noreply account, e.g.
 * `arkwarden[bot]@users.noreply.github.com`. */
function isBotEmail(email: string): boolean {
  return /\[bot\]@/i.test(email);
}

/** true when a commit-author LOGIN is ArkWarden's bot (so a commit by it is NOT
 * a human edit). A null/absent login is treated as non-human here for backward
 * compatibility of this login-only helper — but prefer {@link isBotCommit}, which
 * resolves an absent login via the commit's git identity rather than assuming
 * bot (the assumption that caused a human commit with an unlinked email to be
 * force-overwritten). */
export function isBotActor(login: string | null | undefined): boolean {
  if (!login) return true;
  return matchesBotIdentity(login);
}

/** the authorship slice of a compareCommits entry that {@link isBotCommit} reads. */
export interface CommitAuthorship {
  /** the GitHub user GitHub resolved from the commit's author email, or null when
   * the email isn't linked to any account — true for ArkWarden's own `[bot]`
   * noreply email AND for a human committing under an unverified email. */
  author?: { login?: string | null } | null;
  /** the raw git author identity from the commit object, present even when the
   * GitHub `author` account above is null. */
  commit?: {
    author?: { name?: string | null; email?: string | null } | null;
  } | null;
}

/**
 * Decide whether a remediation-branch commit is ArkWarden's own (a bot commit,
 * safe to force-overwrite on refresh) or a human/third-party edit (must be
 * preserved — escalate instead of refresh).
 *
 * A resolved GitHub `author.login` is authoritative: a positive bot match is a
 * bot, a real login is a human. When the login is ABSENT — which happens both for
 * ArkWarden's own commits (its `arkwarden[bot]` noreply email doesn't map to a
 * GitHub account) and for a human committing under an unverified email — fall
 * back to the commit's git identity: only a recognised bot name/email
 * (`arkwarden[bot]`, any `[bot]`) counts as a bot; ANY other identity is treated
 * as a human edit. This is the conservative direction on purpose — a missed bot
 * commit costs one skipped auto-refresh, whereas a missed human commit is a
 * force-push that destroys their work.
 */
export function isBotCommit(commit: CommitAuthorship): boolean {
  const login = commit.author?.login;
  if (login) return isBotActor(login);
  const name = commit.commit?.author?.name ?? "";
  const email = commit.commit?.author?.email ?? "";
  return matchesBotIdentity(name) || isBotEmail(email);
}

type StaleFixStatus = "current" | "stale" | "human_touched" | "checks_failing";
type StaleFixAction = "skip" | "refresh" | "escalate";

/** the latest CI conclusion on a remediation PR's head, used to self-heal a PR
 * whose own checks are red (a failed `terraform plan`, a failing module test, a
 * policy gate) even when its base hasn't moved. `unknown` = no checks reported or
 * the read failed (treated as "no signal" — never manufactures a refresh). */
type ChecksState = "passing" | "failing" | "pending" | "unknown";

/** check-run conclusions that count as a hard CI failure for self-heal purposes.
 * `neutral`/`skipped`/`stale`/`cancelled`/`success` are NOT failures. */
const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);

export interface StaleFixAssessment {
  status: StaleFixStatus;
  action: StaleFixAction;
  reason: string;
  /** a likely zombie: stale (base advanced), untouched by humans, and open past
   * the staleness age threshold — surface it so the sweep prioritizes closing it
   * once the concern is confirmed resolved. Advisory; the action stays `refresh`. */
  zombie: boolean;
}

/** age (in days, PR open duration) past which a stale, untouched remediation PR
 * is flagged as a likely zombie for prioritized cleanup. */
const DEFAULT_STALE_AFTER_DAYS = 30;

/**
 * How many times the sweep will auto re-derive a remediation PR to clear a FAILING
 * CI check before it gives up and escalates to a human. Self-heal is on by default,
 * but a fix the engine proves green locally yet that keeps failing the consumer's
 * CI (a cloud-credentialled `terraform plan`, a flaky integration test) must not
 * loop forever — past the cap the PR is labelled needs-human and left alone. Only
 * the checks-failing path is capped; a genuine base move is always a fresh refresh.
 */
export const DEFAULT_SELF_HEAL_MAX_ATTEMPTS = 3;

/** the per-attempt label the sweep stamps on a PR each time it self-heals a red
 * CI, so the retry budget survives across stateless runs. Accumulating (add-only):
 * the attempt count is how many are present. */
const SELF_HEAL_ATTEMPT_LABEL = /^arkwarden-self-heal-attempt-\d+$/;

/** count of self-heal attempts already recorded on a PR, from its accumulated
 * `arkwarden-self-heal-attempt-N` labels. */
export function selfHealAttempts(labels: string[]): number {
  return labels.filter((l) => SELF_HEAL_ATTEMPT_LABEL.test(l)).length;
}

/** the label to stamp when recording the next self-heal attempt (1-based). */
export function nextSelfHealLabel(attempts: number): string {
  return `arkwarden-self-heal-attempt-${attempts + 1}`;
}

/**
 * Decide what a refresh sweep should do with one open remediation PR, from git +
 * CI facts alone. Pure.
 *  - a branch carrying NON-bot commits is `human_touched` → `escalate` (never
 *    force-overwrite a human's work; leave it for review).
 *  - a branch whose base has NOT advanced AND whose checks are not failing is
 *    `current` → `skip` (the fix is still derived against the live base).
 *  - a branch whose own CI is red (and base unchanged) is `checks_failing` →
 *    `refresh`: re-derive the fix on the current base and re-prove it (the
 *    self-heal case — a failed plan/test/policy on ArkWarden's own PR). Two guards
 *    stop this looping forever: (1) if it is ALREADY labelled needs-human and the
 *    base hasn't moved, re-deriving would only reproduce the same failing fix, so
 *    `skip`; (2) once `selfHealAttempts` reaches `maxSelfHealAttempts` (default 3)
 *    the sweep gives up and `escalate`s instead of re-deriving again.
 *  - otherwise the base moved → `stale` → `refresh`: re-derive the fix on the
 *    current base, then close it if the concern is already resolved or update it.
 *
 * `ageDays` (PR open duration) is advisory: a stale, untouched PR open past
 * `staleAfterDays` is additionally flagged `zombie` so the sweep can prioritize
 * clearing the long-rotting ones. It never changes the action — a fix is only
 * ever closed once a re-scan confirms its concern is actually resolved.
 */
export function assessStaleFix(input: {
  baseBehindBy: number;
  hasNonBotCommits: boolean;
  /** the PR's CI is red (a failed plan/test/policy) — triggers a self-heal. */
  checksFailing?: boolean;
  /** the PR already carries `needs-human` — used as the self-heal loop guard. */
  alreadyEscalated?: boolean;
  /** self-heal attempts already recorded on this PR (from its attempt labels). */
  selfHealAttempts?: number;
  /** the retry ceiling for self-heal (default {@link DEFAULT_SELF_HEAL_MAX_ATTEMPTS}). */
  maxSelfHealAttempts?: number;
  ageDays?: number;
  staleAfterDays?: number;
}): StaleFixAssessment {
  if (input.hasNonBotCommits) {
    return {
      status: "human_touched",
      action: "escalate",
      reason: `the PR branch has commit(s) not authored by ${PRODUCT_SLUG} — auto-refresh would overwrite a human's work; label it needs-human and leave it for review`,
      zombie: false,
    };
  }
  const baseMoved = input.baseBehindBy > 0;
  const checksFailing = input.checksFailing === true;

  if (!baseMoved && !checksFailing) {
    return {
      status: "current",
      action: "skip",
      reason: "the base has not advanced since the PR was opened — the fix is still current",
      zombie: false,
    };
  }

  // self-heal loop guard: a still-failing PR we already escalated, with an
  // unchanged base, would only re-derive the same failing fix — leave it.
  if (!baseMoved && checksFailing && input.alreadyEscalated) {
    return {
      status: "checks_failing",
      action: "skip",
      reason:
        "the PR's checks are failing but it is already labelled needs-human and the base has not moved — left for a human to avoid a refresh loop",
      zombie: false,
    };
  }

  // checks-failing only (base unchanged): self-heal — re-derive + re-prove. Bounded
  // by the retry cap so a fix the engine proves green locally but that keeps failing
  // the consumer's CI can't loop forever.
  if (!baseMoved && checksFailing) {
    const attempts = input.selfHealAttempts ?? 0;
    const max = input.maxSelfHealAttempts ?? DEFAULT_SELF_HEAL_MAX_ATTEMPTS;
    if (attempts >= max) {
      return {
        status: "checks_failing",
        action: "escalate",
        reason: `self-heal exhausted its retry budget (${attempts}/${max} attempts) without clearing CI — escalate to needs-human and STOP; no further auto-retry on this PR`,
        zombie: false,
      };
    }
    return {
      status: "checks_failing",
      action: "refresh",
      reason:
        `the PR's checks are failing while the base is unchanged — self-heal attempt ${attempts + 1} of ${max}: ` +
        "re-derive the fix on the current base and re-prove it (✗→✓), then stamp the attempt label. " +
        "If the re-derived fix still can't be proven green, escalate to needs-human instead of force-pushing a known-failing fix.",
      zombie: false,
    };
  }

  // base moved (the original staleness case; checks may also be red).
  const threshold = input.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS;
  const ageDays = input.ageDays;
  const zombie = ageDays !== undefined && ageDays >= threshold;
  const ageNote =
    zombie && ageDays !== undefined
      ? ` It has been open ${Math.floor(ageDays)} day(s) (≥ ${threshold}) with no human commits — a likely zombie; prioritize closing it once the concern is confirmed resolved.`
      : "";
  return {
    status: "stale",
    action: "refresh",
    reason:
      `the base advanced ${input.baseBehindBy} commit(s) since the PR was opened — re-scan on the current base, ` +
      "then close the PR if the concern is already resolved or re-derive + force-update the fix otherwise." +
      (checksFailing
        ? " Its checks are also failing — re-prove the fix is green before force-updating."
        : "") +
      ageNote,
    zombie,
  };
}

/** Minimal shape of `octokit.rest.checks.listForRef` — typed as optional so a
 * mock/older client without the Checks API degrades to `unknown` rather than
 * throwing. */
type ChecksListForRef = (args: {
  owner: string;
  repo: string;
  ref: string;
  per_page?: number;
}) => Promise<{
  data: {
    check_runs?: Array<{
      status?: string;
      conclusion?: string | null;
      /** the suite this run belongs to — the handle `get_check_suite_logs`
       *  needs in order to fetch WHY the run went red. */
      check_suite?: { id?: number | null } | null;
    }>;
  };
}>;

/** Minimal shape of `octokit.rest.repos.getCombinedStatusForRef`: the commit statuses
 * that Terraform Cloud, Atlantis, Spacelift, Azure Pipelines and other external CI post
 * instead of check runs. Optional for the same reason as {@link ChecksListForRef}. */
type CombinedStatusForRef = (args: {
  owner: string;
  repo: string;
  ref: string;
  per_page?: number;
}) => Promise<{
  data: {
    total_count?: number;
    statuses?: Array<{ state?: string; context?: string }>;
  };
}>;

/** What one checks read yields: the state, plus the failing suite's id when
 *  there is one to fetch logs from. */
interface ChecksRead {
  state: ChecksState;
  failingCheckSuiteId: number | null;
  /** contexts of the commit statuses that are red (`failure`/`error`), for the ones with no suite to read logs from. */
  failingStatusContexts: string[];
  /** why part of the read is missing (an app without `statuses: read`), so the agent says so rather than reads green. */
  note: string | null;
}

/** A read that told us nothing. Shared so every degrade path returns the same
 *  shape — an unknown state never carries a suite id. */
const UNKNOWN_CHECKS: ChecksRead = {
  state: "unknown",
  failingCheckSuiteId: null,
  failingStatusContexts: [],
  note: null,
};

const MAX_FAILING_STATUS_CONTEXTS = 5;

/** the missing permission is the same for every PR of the sweep: say it once in the log. */
let warnedStatusesForbidden = false;

const STATUSES_FORBIDDEN_NOTE =
  "commit statuses were not read: the token lacks `statuses: read` (add it to the workflow's `permissions:` block, or to the GitHub App), so a red status from external CI (Terraform Cloud, Atlantis, Spacelift, Azure Pipelines) is not reflected in checks_state.";

/** HTTP status of an Octokit failure, when it carries one. */
function httpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Best-effort read of the latest CI conclusion on a PR head SHA, for self-healing a
 * remediation PR whose own checks are red. It reads both places CI reports to: check runs
 * (GitHub Actions and other Checks API apps) and the combined commit status (external CI that
 * only posts statuses, which `checks: read` does not show). Either one red makes the state
 * failing; either one still running makes it pending; green needs one source to have
 * reported and none to disagree. A missing `sha`, an absent API, or any read error returns
 * `unknown` for that source — a failed read must never manufacture a refresh. A 403 on the
 * statuses read (token without `statuses: read`) is reported in `note` instead of
 * silently ignored.
 */
async function readChecksState(
  ctx: GitHubToolContext,
  owner: string,
  repo: string,
  sha: string | undefined,
): Promise<ChecksRead> {
  if (!sha) return UNKNOWN_CHECKS;
  const runs = await readCheckRuns(ctx, owner, repo, sha);
  const statuses = await readCommitStatuses(ctx, owner, repo, sha);

  const states = [runs.state, statuses.state];
  const state: ChecksState = states.includes("failing")
    ? "failing"
    : states.includes("pending")
      ? "pending"
      : states.includes("passing")
        ? "passing"
        : "unknown";
  return {
    state,
    failingCheckSuiteId: state === "failing" ? runs.failingCheckSuiteId : null,
    failingStatusContexts: state === "failing" ? statuses.failingStatusContexts : [],
    note: statuses.note,
  };
}

async function readCheckRuns(
  ctx: GitHubToolContext,
  owner: string,
  repo: string,
  sha: string,
): Promise<ChecksRead> {
  const listForRef = (ctx.octokit.rest.checks as { listForRef?: ChecksListForRef } | undefined)
    ?.listForRef;
  if (!listForRef) return UNKNOWN_CHECKS;
  try {
    const res = await listForRef({ owner, repo, ref: sha, per_page: 100 });
    const runs = res.data?.check_runs ?? [];
    if (runs.length === 0) return UNKNOWN_CHECKS;
    if (runs.some((c) => c.status !== "completed")) {
      return { ...UNKNOWN_CHECKS, state: "pending" };
    }
    const failing = runs.filter((c) => FAILING_CONCLUSIONS.has(c.conclusion ?? ""));
    if (failing.length > 0) {
      // The FIRST failing run's suite. One suite covers every run of a workflow,
      // and `get_check_suite_logs` reports every failed job inside it, so one id
      // is enough — and picking the first failing run keeps it deterministic.
      const suiteId = failing.find((c) => typeof c.check_suite?.id === "number")?.check_suite?.id;
      return { ...UNKNOWN_CHECKS, state: "failing", failingCheckSuiteId: suiteId ?? null };
    }
    return { ...UNKNOWN_CHECKS, state: "passing" };
  } catch (e) {
    log.info(`» checks read skipped for ${sha.slice(0, 7)}: ${errorMessage(e)}`);
    return UNKNOWN_CHECKS;
  }
}

async function readCommitStatuses(
  ctx: GitHubToolContext,
  owner: string,
  repo: string,
  sha: string,
): Promise<ChecksRead> {
  const combined = (ctx.octokit.rest.repos as { getCombinedStatusForRef?: CombinedStatusForRef })
    ?.getCombinedStatusForRef;
  if (!combined) return UNKNOWN_CHECKS;
  try {
    const res = await combined({ owner, repo, ref: sha, per_page: 100 });
    const statuses = res.data?.statuses ?? [];
    // GitHub reports `pending` for a commit nothing has posted a status on: no statuses is no signal
    if (statuses.length === 0) return UNKNOWN_CHECKS;
    const failing = statuses.filter((c) => c.state === "failure" || c.state === "error");
    if (failing.length > 0) {
      return {
        ...UNKNOWN_CHECKS,
        state: "failing",
        failingStatusContexts: failing
          .map((c) => neutralizeMarkup(c.context ?? "").slice(0, 100))
          .filter(Boolean)
          .slice(0, MAX_FAILING_STATUS_CONTEXTS),
      };
    }
    if (statuses.some((c) => c.state === "pending")) return { ...UNKNOWN_CHECKS, state: "pending" };
    return { ...UNKNOWN_CHECKS, state: "passing" };
  } catch (e) {
    if (httpStatus(e) === 403) {
      if (!warnedStatusesForbidden) {
        warnedStatusesForbidden = true;
        log.warning(`» commit statuses not readable: ${STATUSES_FORBIDDEN_NOTE}`);
      }
      return { ...UNKNOWN_CHECKS, note: STATUSES_FORBIDDEN_NOTE };
    }
    log.info(`» commit statuses read skipped for ${sha.slice(0, 7)}: ${errorMessage(e)}`);
    return UNKNOWN_CHECKS;
  }
}

interface AssessedRemediationPr {
  number: number;
  url: string;
  title: string;
  branch: string;
  base: string;
  group_id: string | null;
  base_behind_by: number;
  head_ahead_by: number;
  has_non_bot_commits: boolean;
  commit_authors: string[];
  labels: string[];
  checks_state: ChecksState;
  /** the failing CI suite's id, when `checks_state` is `failing` and GitHub
   * reported one. Feeds `get_check_suite_logs` so a self-heal retry can read
   * WHY the PR is red instead of blindly re-deriving the same fix. Null when
   * the checks read degraded or nothing is failing. */
  failing_check_suite_id: number | null;
  /** contexts of the red commit statuses (external CI that posts statuses, not check runs;
   * there are no logs to fetch for them — open the status's own link). Empty unless a status is red. */
  failing_status_contexts: string[];
  /** set when part of the CI read is missing (the token lacks `statuses: read`); null otherwise. */
  checks_note: string | null;
  /** self-heal attempts already recorded (from the accumulated attempt labels). The
   * sweep stops auto-retrying a red PR once this hits the cap (default 3). */
  self_heal_attempts: number;
  age_days: number;
  status: StaleFixStatus;
  recommended_action: StaleFixAction;
  zombie: boolean;
  reason: string;
}

const ListRemediationPrsParams = type({
  "limit?": type.number.describe(
    "max open remediation PRs to assess (default 30). Each is one compare-commits API call.",
  ),
});

export function ListRemediationPrsTool(ctx: GitHubToolContext) {
  return tool({
    name: "list_remediation_prs",
    description:
      `List the repo's OPEN ${PRODUCT_NAME} remediation/generation PRs (branches \`remediate/<id>\` or ` +
      "`arkwarden/generate-<slug>`) with their staleness, so a refresh sweep knows which to act on. For each " +
      "PR it compares the head branch against its base and returns `base_behind_by` (how many commits the " +
      "base advanced since the PR was opened), `head_ahead_by`, `has_non_bot_commits` (a human pushed to the " +
      "branch), the `group_id`, labels, and a `recommended_action`: `skip` (still current), `refresh` (base " +
      "moved — re-derive the fix on the current base, then close-if-resolved or force-update), or `escalate` " +
      "(human-touched — label needs-human, don't overwrite). It also returns `age_days` and a `zombie` flag " +
      "(stale + no human commits + open ≥ 30 days) so you can prioritize clearing long-rotting PRs. It also " +
      "reports each PR's `checks_state` (passing/failing/pending/unknown): a PR whose OWN CI is failing (a red " +
      "`terraform plan`, a failing module test, a policy gate) is recommended for `refresh` even when its base " +
      "hasn't moved — self-heal — unless it's already labelled needs-human (then it's left for a human to avoid " +
      "a loop). Self-heal is bounded: each PR carries `self_heal_attempts` (counted from its " +
      "`arkwarden-self-heal-attempt-N` labels) and after the cap (3) a still-red PR is recommended for `escalate`, " +
      "not `refresh`, so it can't loop forever. Read-only. Use it as the first step of RefreshRemediation.",
    parameters: ListRemediationPrsParams,
    execute: execute(async ({ limit }) => {
      const cap = limit ?? 30;
      const owner = ctx.repo.owner;
      const repo = ctx.repo.name;

      const open = await ctx.octokit.paginate(ctx.octokit.rest.pulls.list, {
        owner,
        repo,
        state: "open",
        per_page: 100,
      });
      // A fork PR can reuse the name of a remediation branch, and compareCommits would
      // then resolve that name against this repository's own branch. Only branches
      // pushed here are the engine's.
      const remediation = open
        .filter((pr) => isRemediationBranch(pr.head.ref) && pr.head.repo?.id === pr.base.repo.id)
        .slice(0, cap);

      // Bounded parallelism: each PR costs a compareCommits + a checks read, and
      // running the (up to 30) PRs serially cost the SUM of those round trips.
      // Per-item failure isolation lives in the try/catch, so a worker never
      // rejects; results come back in input order.
      const assessed = await mapWithConcurrency(remediation, 5, async (pr) => {
        try {
          // base..head: ahead_by = the PR's own commits, behind_by = commits on
          // the base the PR lacks (how far the base moved since the fork point).
          const cmp = await ctx.octokit.rest.repos.compareCommits({
            owner,
            repo,
            base: pr.base.ref,
            head: pr.head.ref,
          });
          const commitAuthors = [
            ...new Set(
              (cmp.data.commits ?? [])
                .map((c) => c.author?.login ?? c.commit.author?.name ?? null)
                .filter((a): a is string => a !== null),
            ),
          ];
          // resolve each commit via login when present, else its git identity —
          // a human commit whose email isn't linked to a GitHub account (null
          // login) must NOT be mistaken for ArkWarden's bot and force-overwritten.
          const hasNonBotCommits = (cmp.data.commits ?? []).some((c) => !isBotCommit(c));
          // the author names above are free text of whoever wrote a commit that is not the engine's:
          // as with get_commit_info, only a signature GitHub verified ties a commit to an account
          // A commit's author is only an email anyone can claim, the engine's included, and the
          // engine's own commits are unsigned. So a commit that claims the bot is vouched for by
          // a verified signature, else by the bot that opened this pull request, whose in-repo
          // branch only somebody with write access can push to; otherwise it counts as outsider text.
          const openedByBot = pr.user?.type === "Bot" ? pr.user : null;
          for (const c of cmp.data.commits ?? []) {
            const signer =
              c.commit?.verification?.verified === true && c.committer?.login !== "web-flow"
                ? c.committer
                : null;
            const voucher = signer ?? (isBotCommit(c) ? openedByBot : null);
            await noteReadFrom(
              ctx,
              { login: voucher?.login, type: voucher?.type },
              `the commits of pull request #${pr.number}`,
            );
          }
          const labels = pr.labels.map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
          const checks = await readChecksState(ctx, owner, repo, pr.head.sha);
          const checksState = checks.state;
          const attempts = selfHealAttempts(labels);
          const createdMs = new Date(pr.created_at).getTime();
          const ageDays = Number.isFinite(createdMs) ? (Date.now() - createdMs) / 86_400_000 : 0;
          const assessment = assessStaleFix({
            baseBehindBy: cmp.data.behind_by,
            hasNonBotCommits,
            checksFailing: checksState === "failing",
            alreadyEscalated: labels.includes("needs-human"),
            selfHealAttempts: attempts,
            ageDays,
          });
          return {
            ok: true as const,
            pr: {
              number: pr.number,
              url: pr.html_url,
              title: neutralizeMarkup(pr.title),
              branch: pr.head.ref,
              base: pr.base.ref,
              group_id: groupIdFromBranch(pr.head.ref),
              base_behind_by: cmp.data.behind_by,
              head_ahead_by: cmp.data.ahead_by,
              has_non_bot_commits: hasNonBotCommits,
              commit_authors: commitAuthors,
              labels,
              checks_state: checksState,
              failing_check_suite_id: checks.failingCheckSuiteId,
              failing_status_contexts: checks.failingStatusContexts,
              checks_note: checks.note,
              self_heal_attempts: attempts,
              age_days: Math.round(ageDays),
              status: assessment.status,
              recommended_action: assessment.action,
              zombie: assessment.zombie,
              reason: assessment.reason,
            } satisfies AssessedRemediationPr,
          };
        } catch (e) {
          return {
            ok: false as const,
            error: { number: pr.number, error: errorMessage(e) },
          };
        }
      });
      const prs = assessed.filter((r) => r.ok).map((r) => r.pr);
      const errors = assessed.filter((r) => !r.ok).map((r) => r.error);

      const counts = {
        refresh: prs.filter((p) => p.recommended_action === "refresh").length,
        skip: prs.filter((p) => p.recommended_action === "skip").length,
        escalate: prs.filter((p) => p.recommended_action === "escalate").length,
        checks_failing: prs.filter((p) => p.checks_state === "failing").length,
        zombie: prs.filter((p) => p.zombie).length,
      };
      log.info(
        `» list_remediation_prs: ${prs.length} open remediation PR(s) — ` +
          `${counts.refresh} refresh, ${counts.skip} skip, ${counts.escalate} escalate` +
          (counts.checks_failing ? `, ${counts.checks_failing} checks-failing` : "") +
          (counts.zombie ? `, ${counts.zombie} zombie` : "") +
          (errors.length ? ` (${errors.length} errored)` : ""),
      );
      return toolOk({
        count: prs.length,
        action_counts: counts,
        pull_requests: prs,
        ...(errors.length ? { errors } : {}),
        note:
          prs.length === 0
            ? `No open ${PRODUCT_NAME} remediation PRs to refresh.`
            : "Act on the `refresh` PRs (re-derive on the current base, then close-if-resolved or force-update — a `checks_failing` PR is refreshed to self-heal its red CI: re-prove the fix is green, else escalate to needs-human); `escalate` PRs get a needs-human label and are left for a human; `skip` PRs are already current.",
      });
    }),
  });
}

const ClosePullRequest = type({
  pull_number: type.number.describe("the pull request number to close (not merge)."),
  "comment?": type.string.describe(
    "an optional comment explaining why it's being closed — posted before closing (e.g. 'concern already resolved on the base; this fix is now redundant').",
  ),
});

export function ClosePullRequestTool(ctx: GitHubToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "close_pull_request",
    description:
      `Close (NOT merge) a pull request. Use: a ${PRODUCT_NAME} remediation PR whose concern is already ` +
      "resolved on the current base — the fix is redundant, so close it (optionally with an explanatory " +
      "comment) instead of leaving a stale PR open. Blocked under `push: disabled`, and bound to the run's " +
      "scope (a comment-triggered run can only close the PR it was triggered on or one it opened). Only a PR " +
      "this engine opened can be closed — a same-repo branch named `remediate/…`, `remediate-refactor/…` or " +
      "`arkwarden/…` — never a person's or a release PR, and not from a review or plan mode. " +
      "Never merges — closing is reversible.",
    parameters: ClosePullRequest,
    execute: execute(async ({ pull_number, comment }) => {
      // permission gate: closing a PR is a repo write — block it under read-only.
      if (ctx.payload.push === "disabled") {
        throw new Error(
          "Closing a pull request is disabled. This repository is configured for read-only access (push: disabled).",
        );
      }
      // a closing write needs a chosen, committing mode, like every other write to the repo
      assertWritableMode(ctx, "close_pull_request");
      // scope gate: same binding as comment/label/PR-body writes (mcp/scope.ts).
      assertTargetInScope(ctx, pull_number, "close");

      const owner = ctx.repo.owner;
      const repo = ctx.repo.name;

      // only the engine's own PRs: a branch of its naming, in this repository. A scheduled
      // sweep has no scope binding, so without this it could close anyone's PR.
      const { data: target } = await ctx.octokit.rest.pulls.get({ owner, repo, pull_number });
      if (!isEngineBranch(target.head.ref) || target.head.repo?.id !== target.base.repo.id) {
        throw new Error(
          `close_pull_request blocked: #${pull_number} (\`${target.head.ref}\`) is not a pull request this engine opened — it only closes a same-repository \`remediate/…\`, \`remediate-refactor/…\` or \`arkwarden/…\` PR.`,
        );
      }

      if (comment) {
        await ctx.octokit.rest.issues.createComment({
          owner,
          repo,
          issue_number: pull_number,
          body: addFooter(ctx, comment),
        });
        log.info(`» commented before closing PR #${pull_number}`);
      }

      const result = await ctx.octokit.rest.pulls.update({
        owner,
        repo,
        pull_number,
        state: "closed",
      });
      ctx.toolState.wasUpdated = true;
      log.info(`» closed pull request #${result.data.number}`);

      return {
        success: true,
        number: result.data.number,
        state: result.data.state,
        url: result.data.html_url,
      };
    }),
  });
}
