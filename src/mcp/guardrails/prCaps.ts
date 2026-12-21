import { errorMessage } from "@arkwarden/core/errors";
import { PRODUCT_NAME } from "#app/brand";
import {
  COST_OPTIMIZATION_MODE,
  type GuardrailContext,
  isGuardedMode,
  MODERNIZE_DEPRECATED_MODE,
  type OpenPrCapContext,
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  REMEDIATE_MODE,
  runMode,
  UPDATE_DEPENDENCIES_MODE,
} from "#app/mcp/guardrails/paths";
import { recordPrRefusal } from "#app/mcp/guardrails/prRefusal";
import { isEngineBranch } from "#app/mcp/staleFix";
import { ARKWARDEN_DIVIDER } from "#app/utils/github/buildArkwardenFooter";

export { isEngineBranch };

/** the `arkwarden/<kind>-<name>` branches the modes name for their PRs (see each mode's prompt) */
const ENGINE_KIND_BRANCH = /^arkwarden\/(?:refactor|update-deps|modernize|cost|generate)-/;

/**
 * Whether a listed PR is one this engine opened, for the caps and the overlap check.
 *
 * `isEngineBranch` says where the engine MAY push, so it admits any `arkwarden/…` name. Counting by
 * it made a person's `arkwarden/anything` PR fill the caps and block another run's change. A PR is
 * the engine's when its branch is in the `remediate/` or `remediate-refactor/` namespace, or an
 * `arkwarden/` branch of one of the modes' own kinds, or an `arkwarden/` branch whose body carries the
 * footer the engine adds to every PR it opens.
 */
export function isEnginePr(pr: { head: { ref: string }; body?: string | null }): boolean {
  const ref = pr.head.ref;
  if (!isEngineBranch(ref)) return false;
  if (!ref.startsWith("arkwarden/")) return true;
  return ENGINE_KIND_BRANCH.test(ref) || (pr.body ?? "").includes(ARKWARDEN_DIVIDER);
}

import { pushedHeadKey } from "#app/toolState";

/** maximum remediation PRs a single run may open (default 1). */
function resolveMaxPrs(ctx: GuardrailContext): number {
  return ctx.payload.maxPrs ?? 1;
}

/**
 * Whether a listed PR was opened from a branch of this repository. A fork's branch is named
 * by whoever owns the fork, so a PR from one on `remediate/x` is not this engine's PR: it
 * must neither fill the caps nor stand in for a duplicate (the same test `staleFix` applies
 * to the same population). A PR whose head repository is gone (a deleted fork) has no
 * `head.repo` and is not this repository's either.
 */
function isFromThisRepo(pr: {
  head: { repo: { id: number } | null };
  base: { repo: { id: number } };
}) {
  return pr.head.repo?.id === pr.base.repo.id;
}

/**
 * Enforce the per-run PR cap before opening a remediation PR. Throws when the
 * cap is already reached so the agent stops at the configured number of scoped
 * PRs instead of fanning out.
 */
export function assertUnderPrCap(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const cap = resolveMaxPrs(ctx);
  const opened = ctx.toolState.remediationPrsOpened ?? 0;
  if (opened >= cap) {
    throw new Error(
      `PR limit reached (Terraform-only guardrail): this run is configured to open at most ${cap} PR(s) and has already opened ${opened}. ` +
        `Stop here and report the remaining work for a future run.`,
    );
  }
}

/**
 * Refuse a guarded-mode PR whose head is not a commit this run pushed.
 *
 * Every content guardrail — the path allow-list, the secret scan, the rename
 * and equivalence gates — runs in `push_branch`, so a PR is only as safe as the
 * push behind it. A head this run never pushed went through none of them: a
 * branch another run (or a person) left on the remote, adopted after this
 * run's own push was rejected, opens a PR whose content nothing here checked,
 * under a body describing work it does not contain.
 */
export function assertHeadPushedThisRun(
  ctx: GuardrailContext,
  branch: string,
  headSha: string,
): void {
  if (!isGuardedMode(ctx)) return;
  const pushed = ctx.toolState.pushedHeads?.get(pushedHeadKey(branch));
  if (pushed === headSha) return;
  throw new Error(
    `PR blocked (pushed-head guardrail): '${branch}' at ${headSha.slice(0, 12)} is not a commit this run pushed ` +
      (pushed
        ? `(it pushed ${pushed.slice(0, 12)} there) — commit and push_branch what you want proposed first.`
        : "— a PR may only present a commit that went through push_branch, where every guardrail runs. " +
          "If that branch belongs to another change, do not reuse it: put this run's change on a NEW branch name and push that."),
  );
}

/** record that a guarded-mode PR was opened (after create_pull_request succeeds). */
export function recordRemediationPrOpened(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  ctx.toolState.remediationPrsOpened = (ctx.toolState.remediationPrsOpened ?? 0) + 1;
}

/** max simultaneously-open remediation PRs before new ones are held back
 * (default 10; 0 disables the cap). Action-input only (see payload.ts). */
function resolvePrConcurrentLimit(ctx: GuardrailContext): number {
  return ctx.payload.prConcurrentLimit ?? 10;
}

/** max remediation PRs opened per rolling hour (default 0 = no hourly cap). */
function resolvePrHourlyLimit(ctx: GuardrailContext): number {
  return ctx.payload.prHourlyLimit ?? 0;
}

/**
 * Cross-run flood guard: cap how many remediation PRs may be simultaneously OPEN
 * (`prConcurrentLimit`) and how many may be CREATED per rolling hour
 * (`prHourlyLimit`). Unlike {@link assertUnderPrCap} — which counts only this
 * run's PRs from in-memory tool state — this queries GitHub for PRs across runs,
 * so a first scan on a messy repo (or a burst of push-triggered runs) can't bury
 * the maintainer under remediation PRs. Engages only in a guarded mode; a 0 limit
 * disables that check. Throws with an agent-actionable message, before creation.
 */
export async function assertUnderOpenPrCaps(ctx: OpenPrCapContext): Promise<void> {
  if (!isGuardedMode(ctx)) return;
  const concurrentLimit = resolvePrConcurrentLimit(ctx);
  const hourlyLimit = resolvePrHourlyLimit(ctx);
  if (concurrentLimit <= 0 && hourlyLimit <= 0) return;

  const owner = ctx.repo.owner;
  const repo = ctx.repo.name;

  // Concurrency: count currently-open engine PRs (every branch prefix the engine uses:
  // `remediate/`, `remediate-refactor/`, `arkwarden/`), not only `remediate/`.
  if (concurrentLimit > 0) {
    const open = await ctx.octokit.paginate(ctx.octokit.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      per_page: 100,
    });
    const openRemediation = open.filter((pr) => isFromThisRepo(pr) && isEnginePr(pr));
    if (openRemediation.length >= concurrentLimit) {
      recordPrRefusal(ctx, {
        what: "Open pull request cap reached",
        detail: `${openRemediation.length} ${PRODUCT_NAME} pull requests are already open and \`pr_concurrent_limit\` is ${concurrentLimit}.`,
        fix: "Merge or close some of them, or raise `pr_concurrent_limit` (0 turns the cap off).",
      });
      throw new Error(
        `Open remediation PR cap reached (Terraform-only guardrail): ${openRemediation.length} ${PRODUCT_NAME} ` +
          `remediation PR(s) are already open and the cap is ${concurrentLimit}. Don't open another — stop here ` +
          `and report the remaining work so it lands once existing PRs are merged or closed (or raise ` +
          `\`pr_concurrent_limit\`).`,
      );
    }
  }

  // Hourly: count remediation PRs CREATED in the last rolling hour (any state — a
  // PR merged or closed within the hour still counts toward creation velocity).
  // The 100 most-recently-created PRs cover an hour in any realistic repo.
  if (hourlyLimit > 0) {
    const cutoffMs = Date.now() - 60 * 60 * 1000;
    const recent = await ctx.octokit.rest.pulls.list({
      owner,
      repo,
      state: "all",
      sort: "created",
      direction: "desc",
      per_page: 100,
    });
    const recentRemediation = recent.data.filter(
      (pr) => isFromThisRepo(pr) && isEnginePr(pr) && new Date(pr.created_at).getTime() >= cutoffMs,
    );
    if (recentRemediation.length >= hourlyLimit) {
      recordPrRefusal(ctx, {
        what: "Hourly pull request cap reached",
        detail: `${recentRemediation.length} ${PRODUCT_NAME} pull requests were opened in the last hour and \`pr_hourly_limit\` is ${hourlyLimit}.`,
        fix: "The next run after the hour opens one, or raise `pr_hourly_limit`.",
      });
      throw new Error(
        `Hourly remediation PR cap reached (Terraform-only guardrail): ${recentRemediation.length} remediation ` +
          `PR(s) were opened in the last hour and the cap is ${hourlyLimit}. Stop here and report the remaining ` +
          `work for a later run (or raise \`pr_hourly_limit\`).`,
      );
    }
  }
}

/** the modes that cut a fresh branch, and so a fresh PR, for each change.
 *  Remediate is not one: its branch is named by the concern group, so a re-run
 *  for the same group updates the same PR. */
const BRANCH_PER_CHANGE_MODES: ReadonlySet<string> = new Set([
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  UPDATE_DEPENDENCIES_MODE,
  MODERNIZE_DEPRECATED_MODE,
  COST_OPTIMIZATION_MODE,
]);

/** the modes whose new PR must not touch files another open engine PR already changes: the
 *  branch-per-change modes, and Remediate, whose concerns each get their own PR (one per
 *  concern, so the Cloud closes each row) but must not conflict: a second concern in a file waits
 *  until the first PR is merged or closed. A re-run of the same concern is not held back, it
 *  names the same branch and is left out of the comparison. */
const OVERLAP_GUARDED_MODES: ReadonlySet<string> = new Set([
  ...BRANCH_PER_CHANGE_MODES,
  REMEDIATE_MODE,
]);

/** whether a mode names a fresh branch for every change, so that a remote
 *  branch of the same name which this run did not push is another change. */
export function isBranchPerChangeMode(mode: string | undefined): boolean {
  return mode !== undefined && BRANCH_PER_CHANGE_MODES.has(mode);
}

/** how many open PRs a new one is compared with — bounds the API calls. More open than this
 *  and the check cannot say the change is not already proposed, so it refuses. */
const MAX_OPEN_PRS_COMPARED = 30;

/**
 * Refuse to open a PR for a change to files an open PR of this engine already
 * changes against the same base.
 *
 * Checked when the PR is opened, because that is where a duplicate comes into
 * being and where the GitHub API is reachable — the push tools deliberately
 * shell out without it. The pushed branch is left for the agent to delete.
 *
 * Every run of a branch-per-change mode (and every Remediate concern) names its own branch, so nothing else
 * notices that a scheduled run is re-proposing what last week's run proposed
 * and nobody has reviewed yet: each run opened another PR over the same code,
 * duplicating the review and conflicting with the first on merge. Overlapping
 * FILES is the test rather than an identical diff: two open PRs editing one
 * file from one base conflict whatever they say, and a run that finds its
 * files taken can still pick work elsewhere.
 *
 * Fails CLOSED on an API error: when the open PRs cannot be listed (or one's files cannot be
 * read) the check cannot say the change is not already proposed, and opening the PR anyway is
 * exactly the duplicate this guard exists to stop. The error is surfaced, naming the API
 * failure; the pushed branch is kept, so a re-run after the API recovers opens the PR.
 */
export async function assertNotAlreadyProposed(
  ctx: OpenPrCapContext,
  opts: { branch: string; base: string; changed: readonly string[] },
): Promise<void> {
  const mode = runMode(ctx);
  if (mode === undefined || !OVERLAP_GUARDED_MODES.has(mode)) return;
  const changed = new Set(opts.changed);
  if (changed.size === 0) return;
  const owner = ctx.repo.owner;
  const repo = ctx.repo.name;
  try {
    const open = await ctx.octokit.paginate(ctx.octokit.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      base: opts.base,
      per_page: 100,
    });
    const engine = open.filter(
      (pr) => isFromThisRepo(pr) && isEnginePr(pr) && pr.head.ref !== opts.branch,
    );
    const ours = engine.slice(0, MAX_OPEN_PRS_COMPARED);
    for (const pr of ours) {
      const files = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listFiles, {
        owner,
        repo,
        pull_number: pr.number,
        per_page: 100,
      });
      const shared = files.map((f) => f.filename).filter((f) => changed.has(f));
      if (shared.length === 0) continue;
      recordPrRefusal(ctx, {
        what: "Change already proposed in an open pull request",
        detail: `#${pr.number} (\`${pr.head.ref}\`) is open against \`${opts.base}\` and changes ${shared.join(", ")}.`,
        fix: `Merge or close #${pr.number}; the next run picks this work up again.`,
      });
      throw new OpenPrOverlapError(
        `PR blocked (open PR guardrail): #${pr.number} (\`${pr.head.ref}\`) is already open against ` +
          `\`${opts.base}\` and changes ${shared.join(", ")}. A second PR over the same code duplicates ` +
          `that review and conflicts with it on merge. Do not retry under another branch name: delete the ` +
          `branch you pushed (\`delete_branch\`), stop, and report that #${pr.number} is waiting for ` +
          "review — a run after it is merged or closed picks the work up again.",
      );
    }
    if (engine.length > MAX_OPEN_PRS_COMPARED) {
      // the PRs past the window were never read: an overlap there is exactly the duplicate this
      // guard exists to stop, so a run that cannot look at them does not open another
      recordPrRefusal(ctx, {
        what: "Too many open pull requests to check for overlap",
        detail: `${engine.length} open ${PRODUCT_NAME} pull requests target \`${opts.base}\`, more than the ${MAX_OPEN_PRS_COMPARED} a run can compare against its change, so every new pull request is refused until fewer are open.`,
        fix: `Merge or close at least ${engine.length - MAX_OPEN_PRS_COMPARED} of them (the ones on \`remediate/\`, \`remediate-refactor/\` or \`arkwarden/\` branches).`,
      });
      throw new OpenPrOverlapError(
        `PR blocked (open PR guardrail): ${engine.length} open ${PRODUCT_NAME} PRs against \`${opts.base}\` ` +
          `are waiting for review, more than the ${MAX_OPEN_PRS_COMPARED} that can be checked for overlapping ` +
          "files, so too many open PRs to say this change is not already proposed. Delete the branch " +
          "you pushed (`delete_branch`), stop, and report that the open PRs need review or closing first.",
      );
    }
  } catch (err) {
    if (err instanceof OpenPrOverlapError) throw err;
    throw new Error(
      `PR blocked (open PR guardrail): could not check whether an open PR already changes these files (${errorMessage(err)}), so no PR was opened. ` +
        "Keep the pushed branch and stop; a re-run once the GitHub API answers opens it.",
    );
  }
}

class OpenPrOverlapError extends Error {}
