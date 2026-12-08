import { PRODUCT_SLUG } from "#app/brand";
import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/config/payload";

/**
 * The slice of the run these scope guards read: the triggering event (for the
 * scoped issue/PR) and the created-target set. Both `GitHubToolContext` and the
 * combined GitHub write context satisfy it — the guards need no octokit of their
 * own.
 */
export interface ScopeContext {
  payload: ResolvedPayload;
  toolState: ToolState;
}

/**
 * Bind the GitHub REST write tools to the issue/PR the run is scoped to.
 *
 * ArkWarden's threat model treats the agent as semi-trusted: attacker-controlled
 * PR/issue content can prompt-inject it. The git tools already refuse to act on a
 * PR the run was not triggered against (the cross-PR clobber guard in
 * `mcp/git.ts`). These helpers extend the same scoping to the REST write tools
 * (comment, review, labels, PR-body update, review reply, thread resolve) so an
 * injected agent cannot comment on / approve / label an UNRELATED issue or PR in
 * the same repo. The installation token already prevents cross-REPO writes; this
 * closes the remaining cross-issue/PR-within-the-repo gap.
 *
 * In scope = the triggering issue/PR (`event.issue_number`) OR a PR/issue THIS
 * run created (`create_pull_request` / `create_issue`, recorded via
 * `recordCreatedTarget`). A merely checked-out PR is NOT in scope: `checkout_pr`
 * is agent-controlled, so letting it widen write scope would defeat the guard.
 *
 * Standalone runs (workflow_dispatch / CLI: `event.trigger === "unknown"`) carry
 * no triggering issue/PR and therefore no injection surface — there is nothing to
 * bind to, so the guard is a no-op and the operator-supplied target is honored.
 * A workflow triggered directly by `pull_request` is NOT such a run: its event
 * file supplies the PR number (see `utils/github/pullRequestEvent.ts`), so the
 * guard binds to that PR even though no dispatch payload named it. The same goes
 * for one triggered by a comment on a PR (`issue_comment`): the comment's author
 * may be anyone, so the run writes only to the PR the comment is on.
 */

/** the PR/issue this run was triggered against, or undefined for standalone runs. */
export function scopedTarget(ctx: ScopeContext): number | undefined {
  // optional chain: production always sets `payload.event` (resolvePayload
  // defaults event to {trigger:"unknown"}), but degrade to "no scope" if it's
  // somehow absent rather than throwing from a guard.
  //
  // a run started by a pull-request comment carries no dispatch payload (its event
  // is "unknown"), but the comment is text the agent reads, so the PR it was written
  // on is the thread the run is bound to.
  //
  // an Import hand-off arrives on a dispatch, so its event names nothing, yet the run reads the
  // imported cloud data (names, tags, descriptions) a stranger may have written. It is bound to
  // the import PR it stacks on: that is where its no-op report and its link go.
  return (
    ctx.payload?.event?.issue_number ??
    ctx.payload?.prComment?.number ??
    ctx.payload?.importHandoff?.pr
  );
}

/**
 * Record a PR/issue this run created so later body edits / comments / reviews on
 * it pass {@link assertTargetInScope}. Call after a successful
 * `create_pull_request` / `create_issue`.
 */
export function recordCreatedTarget(ctx: ScopeContext, target: number): void {
  ctx.toolState.createdTargets ??= new Set();
  ctx.toolState.createdTargets.add(target);
}

/**
 * Whether writes are bound to a PR/issue at all: the run was triggered against one,
 * or it has read outsider text (see `mcp/outsiderText.ts`). A standalone run that
 * has not read any is the only unbound one.
 */
export function isRunBound(ctx: ScopeContext): boolean {
  return scopedTarget(ctx) !== undefined || ctx.toolState.untrustedTextReason !== undefined;
}

/**
 * The PR/issue a bound run writes to: the triggering one, or, on a run whose event named
 * no number, the pull request the event is about (see {@link bindTriggeringPull}) or else
 * the first pull request it checked out (`checkout_pr` is where such a run reads that PR's
 * text; a later checkout does not move it). undefined = nothing to write to.
 */
function boundTarget(ctx: ScopeContext): number | undefined {
  return scopedTarget(ctx) ?? ctx.toolState.boundPullNumber;
}

/**
 * Note a pull request the run checked out. Only the first is kept, and none when the
 * triggering event already bound the run: a later `checkout_pr` is still allowed but
 * cannot move the pull request a marked run may write to.
 */
export function recordCheckedOutPull(ctx: ScopeContext, pullNumber: number): void {
  ctx.toolState.boundPullNumber ??= pullNumber;
}

/**
 * Bind the run, up front, to the pull request its triggering event is about when the
 * event names one but carries no scoped number (a review, a review comment or a review
 * thread; a comment on a pull request's conversation that was edited or deleted). The first
 * pull request wins for good: without this, the first `checkout_pr` would, and the model
 * would pick the pull request a run that already holds outsider text may write to.
 */
export function bindTriggeringPull(ctx: ScopeContext): void {
  const pullNumber = ctx.payload?.trigger?.pullNumber;
  if (pullNumber !== undefined) ctx.toolState.boundPullNumber ??= pullNumber;
}

/** true when `target` is the run's triggering issue/PR (or, once marked, its checked-out PR) or one it created. */
export function isTargetInScope(ctx: ScopeContext, target: number): boolean {
  // standalone run that read no outsider text — no triggering issue/PR to bind to (no injection surface).
  if (!isRunBound(ctx)) return true;
  if (target === boundTarget(ctx)) return true;
  return ctx.toolState.createdTargets?.has(target) ?? false;
}

/**
 * Throw if `target` is neither the run's triggering issue/PR nor one it created.
 * `action` is a short verb phrase used in the error (e.g. "comment on",
 * "submit a review on", "add labels to").
 */
export function assertTargetInScope(ctx: ScopeContext, target: number, action: string): void {
  if (isTargetInScope(ctx, target)) return;
  const scoped = boundTarget(ctx);
  throw new Error(
    `blocked: this run is scoped to ${scoped === undefined ? "no pull request or issue" : `#${scoped}`}; refusing to ${action} #${target}. ` +
      `${PRODUCT_SLUG} only writes to the issue/PR that triggered the run (or one it opened during the run). ` +
      `if acting on #${target} is intended, trigger a run against #${target}.`,
  );
}
