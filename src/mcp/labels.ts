import { type } from "arktype";
import { writerOf } from "#app/host/writer";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { NEEDS_HUMAN_LABEL } from "#app/mcp/guardrails/requiredLabels";
import { assertTargetInScope } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import { PROPOSED_UNPROVEN_LABEL } from "#app/mcp/terraform/refactor/equivalence";
import { log } from "#app/utils/cli";

/**
 * The labels this tool may add: the ones the engine's own modes set. A label is a
 * trigger a repository's automation can act on (a merge bot, a workflow on `labeled`),
 * so the model does not get to name one: text it read (a module README, a comment in
 * the Terraform) could steer it to `automerge`. GitHub also creates a label that does
 * not exist, so an open list would let it invent one. The operator may extend the set
 * with the `allowed_labels` input.
 */
const SELF_HEAL_ATTEMPT_LABEL = /^arkwarden-self-heal-attempt-\d{1,3}$/;

/** the engine's own labels, plus any the operator named in the `allowed_labels` input (exact names) */
function isAllowedLabel(label: string, operatorLabels: readonly string[] | undefined): boolean {
  return (
    label === NEEDS_HUMAN_LABEL ||
    label === PROPOSED_UNPROVEN_LABEL ||
    SELF_HEAL_ATTEMPT_LABEL.test(label) ||
    (operatorLabels?.includes(label) ?? false)
  );
}

/**
 * Refuse any of `labels` this engine may not apply, naming them. Shared by every tool that puts a
 * label on something (`add_labels`, `create_issue`): a label is a trigger for repository automation.
 */
export function assertLabelsAllowed(
  labels: readonly string[],
  operatorLabels: readonly string[] | undefined,
): void {
  const refused = labels.filter((label) => !isAllowedLabel(label, operatorLabels));
  if (refused.length === 0) return;
  throw new Error(
    `blocked: refusing to add label(s) ${refused.map((l) => JSON.stringify(l)).join(", ")}. ` +
      "A label can trigger a repository's own automation, so only the labels this engine sets " +
      `(${NEEDS_HUMAN_LABEL}, ${PROPOSED_UNPROVEN_LABEL}, arkwarden-self-heal-attempt-<N>) and those the workflow's allowed_labels input names may be added.`,
  );
}

const AddLabelsParams = type({
  issue_number: type.number.describe("the issue or PR number to add labels to"),
  labels: type.string
    .array()
    .atLeastLength(1)
    .describe(
      "array of label names to add: `needs-human`, `proposed-unproven`, `arkwarden-self-heal-attempt-<N>` or a label the workflow's `allowed_labels` names",
    ),
});

export function AddLabelsTool(ctx: GitHubToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "add_labels",
    description:
      "Add labels to a GitHub issue or pull request. Only the labels this engine sets are accepted: " +
      "`needs-human`, `proposed-unproven` and `arkwarden-self-heal-attempt-<N>`, plus any label the workflow's `allowed_labels` input names; any other name is refused.",
    parameters: AddLabelsParams,
    execute: execute(async ({ issue_number, labels }) => {
      assertTargetInScope(ctx, issue_number, "add labels to");
      assertLabelsAllowed(labels, ctx.payload.allowedLabels);
      const writer = writerOf(ctx);
      if (!writer.capabilities.labels) {
        throw new Error(`Labels are not supported on ${writer.host}.`);
      }
      const applied = await writer.addLabels(issue_number, labels);
      log.info(`» added labels [${labels.join(", ")}] to issue #${issue_number}`);

      return {
        success: true,
        labels: applied,
      };
    }),
  });
}
