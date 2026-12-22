import { errorMessage } from "@arkwarden/core/errors";
import { writerOf } from "#app/host/writer";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { type GuardrailContext, isGuardedMode } from "#app/mcp/guardrails/paths";
import { PROPOSED_UNPROVEN_LABEL } from "#app/mcp/terraform/refactor/equivalence";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { log } from "#app/utils/cli";

/** the label a pull request carries when the run's own evidence says a person must look at it */
export const NEEDS_HUMAN_LABEL = "needs-human";

/**
 * The labels a pull request opened by this run MUST carry, derived from what the engine
 * recorded and never from what the model says it did. The modes' prompts tell the model to add
 * `needs-human` (a plan that crossed an escalation line, a regression the fix introduced) and
 * `proposed-unproven` (a third-party adoption shipped with no proof), and a prompt is followed
 * until the model has an off day: a label checked only where the model added one lets the PR
 * that most needs a reviewer's eye read as an ordinary one. Empty outside a guarded mode.
 */
export function requiredPrLabels(ctx: GuardrailContext): string[] {
  if (!isGuardedMode(ctx)) return [];
  const session = scanSessionOf(ctx.toolState);
  const labels: string[] = [];
  const escalation = session.escalation;
  // a plan that covered only some of the roots says nothing about the rest
  const roots = session.lastPlanRoots;
  const partlyPlanned = roots !== undefined && roots.planned.length < roots.all.length;
  if (
    (escalation?.plan?.length ?? 0) > 0 ||
    (escalation?.guards?.length ?? 0) > 0 ||
    (escalation?.regressions ?? 0) > 0 ||
    escalation?.regressionsUnknown === true ||
    partlyPlanned
  ) {
    labels.push(NEEDS_HUMAN_LABEL);
  }
  // a proof takes precedence over the marker (see `refactorProposedUnproven`)
  if (session.refactorProposedUnproven && !session.refactorEquivalence?.equivalent) {
    labels.push(PROPOSED_UNPROVEN_LABEL);
  }
  return labels;
}

/**
 * Put the labels the evidence NOW requires on every pull request this run opened. The labels
 * are first applied when a PR is created, and an escalation can come after that (a later plan,
 * a verify, another push), so this runs again at the end of the run (see `persistRunArtifacts`).
 * Adding a label that is already there changes nothing.
 */
export async function reapplyRequiredPrLabels(ctx: GitHubWriteToolContext): Promise<void> {
  // each PR on its own: one that cannot be labelled (and is closed) must not leave the rest unlabelled
  const failures: string[] = [];
  for (const number of ctx.toolState.createdPullRequests ?? []) {
    try {
      await enforceRequiredPrLabels(ctx, number);
    } catch (error) {
      failures.push(errorMessage(error));
    }
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
}

/**
 * Put the required labels on the pull request this run just opened. Fails closed: when they
 * cannot be applied the pull request is closed again and the call fails, so a PR that needs a
 * human never stands open without saying so. Nothing to do (and no API call) when none is required.
 */
export async function enforceRequiredPrLabels(
  ctx: GitHubWriteToolContext,
  pullNumber: number,
): Promise<string[]> {
  const required = requiredPrLabels(ctx);
  if (required.length === 0) return [];
  const writer = writerOf(ctx);
  try {
    // a host without labels cannot carry them: that is the failure below, the PR is closed again
    if (!writer.capabilities.labels) {
      throw new Error(`${writer.host} pull requests carry no labels`);
    }
    await writer.addLabels(pullNumber, required);
    log.info(`» labelled #${pullNumber} [${required.join(", ")}] from the run's own evidence`);
    return required;
  } catch (error) {
    try {
      await writer.updatePullRequest(pullNumber, { state: "closed" });
    } catch (closeError) {
      // neither the label nor the close landed: say so, instead of claiming a close that did not happen
      throw new Error(
        `pull request #${pullNumber} is still open and unlabelled: it needs the label(s) ${required.join(", ")} ` +
          `(the run's evidence requires them), they could not be applied (${errorMessage(error)}) and it ` +
          `could not be closed either (${errorMessage(closeError)}). Close it by hand, or label it, before it is reviewed.`,
      );
    }
    throw new Error(
      `pull request #${pullNumber} was closed again: it needs the label(s) ${required.join(", ")} ` +
        `(the run's evidence requires them) and they could not be applied (${errorMessage(error)}). ` +
        "Fix the token's permission to label pull requests, or the repository's labels, and open it again.",
    );
  }
}

const CONVERT_TO_DRAFT =
  "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { id } } }";

/**
 * Keep a pull request this run opened ready only while its head is exactly the commit the
 * run's plan covered; take every other one back to a draft. A pull request opens ready only when
 * a plan of the tree matched at that moment, and a push after that, or an edit the plan never saw,
 * would leave a ready pull request on a tree nobody planned. Runs at the end of the run (see
 * `persistRunArtifacts`).
 *
 * Each pull request is judged on its own, by the head GitHub reports for it now: it stays ready
 * only when that head equals BOTH the head recorded when this run opened it (nothing was pushed
 * to it since) AND the commit the last plan covered (`lastPlanCommit`). A head that moved, that
 * differs, or that cannot be verified (nothing recorded, no plan commit, no answer from the
 * host) is converted: fail closed. A pull request that is already a draft, or no longer open, is
 * left alone; each is converted on its own and the failures are reported together. A mode the
 * guardrails do not bind is not touched.
 */
export async function draftUnplannedPullRequests(ctx: GitHubWriteToolContext): Promise<void> {
  const numbers = [...(ctx.toolState.createdPullRequests ?? [])];
  if (numbers.length === 0 || !isGuardedMode(ctx)) return;
  const planned = scanSessionOf(ctx.toolState).lastPlanCommit;
  const coords = { owner: ctx.repo.owner, repo: ctx.repo.name };
  const failures: string[] = [];
  for (const number of numbers) {
    const opened = ctx.toolState.createdPullRequestHeads?.get(number);
    try {
      let current: { draft?: boolean; state?: string; head?: { sha?: string }; node_id?: string };
      try {
        current = (await ctx.octokit.rest.pulls.get({ ...coords, pull_number: number })).data;
      } catch (error) {
        // the head cannot be verified: convert on the node id recorded at opening, if there is one
        if (!opened?.nodeId) throw error;
        current = { node_id: opened.nodeId };
      }
      if (current.draft === true || (current.state !== undefined && current.state !== "open")) {
        continue;
      }
      const head = current.head?.sha;
      if (head && planned && head === opened?.headSha && head === planned) continue;
      await ctx.octokit.graphql(CONVERT_TO_DRAFT, { id: current.node_id });
      log.info(`» #${number} converted to a draft: its head is not the commit a plan covered`);
    } catch (error) {
      failures.push(`#${number}: ${errorMessage(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `could not convert to a draft a pull request whose head has no plan (${failures.join("; ")}); review it as unplanned`,
    );
  }
}
