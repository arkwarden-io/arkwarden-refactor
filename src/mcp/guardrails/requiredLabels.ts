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
