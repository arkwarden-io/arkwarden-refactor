import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { assertTargetInScope } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import { log } from "#app/utils/cli";

const AddLabelsParams = type({
  issue_number: type.number.describe("the issue or PR number to add labels to"),
  labels: type.string.array().atLeastLength(1).describe("array of label names to add"),
});

export function AddLabelsTool(ctx: GitHubToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "add_labels",
    description:
      "Add labels to a GitHub issue or pull request. Only use labels that already exist in the repository.",
    parameters: AddLabelsParams,
    execute: execute(async ({ issue_number, labels }) => {
      assertTargetInScope(ctx, issue_number, "add labels to");
      const result = await ctx.octokit.rest.issues.addLabels({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        issue_number,
        labels,
      });
      log.info(`» added labels [${labels.join(", ")}] to issue #${issue_number}`);

      return {
        success: true,
        labels: result.data.map((label) => label.name),
      };
    }),
  });
}
