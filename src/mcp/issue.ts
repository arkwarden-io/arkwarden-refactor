import { type } from "arktype";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { assertLabelsAllowed } from "#app/mcp/labels";
import { defangRemoteImages } from "#app/mcp/remoteImages";
import { recordCreatedTarget } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import { assertWritableMode } from "#app/mcp/writableMode";
import { log } from "#app/utils/cli";
import { fixDoubleEscapedString } from "#app/utils/fixDoubleEscapedString";
import { patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";
import { redactSecrets } from "#app/utils/redact";

const Issue = type({
  title: type.string.describe("the title of the issue"),
  body: type.string.describe("the body content of the issue"),
  labels: type.string
    .array()
    .describe(
      "optional array of label names to apply to the issue: only the labels this engine sets (`needs-human`, `proposed-unproven`, `arkwarden-self-heal-attempt-<N>`) and those the workflow's `allowed_labels` input names",
    )
    .optional(),
});

export function IssueTool(ctx: GitHubWriteToolContext) {
  return tool({
    mutates: true,
    reach: "github",
    name: "create_issue",
    description: "Create a new GitHub issue",
    parameters: Issue,
    execute: execute(async (params) => {
      // permission gate: creating an issue is a repo write. `push: disabled`
      // means read-only access, so block it (matches create_pull_request /
      // push_branch) — an injected or read-only-intended agent must not be able
      // to file issues.
      if (ctx.payload.push === "disabled") {
        throw new Error(
          "Creating an issue is disabled. This repository is configured for read-only access (push: disabled).",
        );
      }

      // a review or plan run files nothing: the issue tracker is a repo write like a push is
      assertWritableMode(ctx, "create_issue");

      // a label can trigger a repository's automation: the same list add_labels holds the model to
      const labels = params.labels ?? [];
      assertLabelsAllowed(labels, ctx.payload.allowedLabels);

      // text the run read may carry a credential; an issue is public to everyone who can read the
      // repository, so redact it the way the pull request body is
      const result = await ctx.octokit.rest.issues.create({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        title: redactSecrets(params.title),
        body: redactSecrets(defangRemoteImages(fixDoubleEscapedString(params.body))),
        labels,
      });

      log.info(`» created issue #${result.data.number} (id ${result.data.id})`);

      // record so a later comment on / label of THIS issue passes the scope guard.
      recordCreatedTarget(ctx, result.data.number);

      const nodeId = result.data.node_id;
      if (typeof nodeId === "string" && nodeId.length > 0) {
        await patchWorkflowRunFields(ctx, {
          issueNodeId: nodeId,
        });
      }

      return {
        success: true,
        issueId: result.data.id,
        number: result.data.number,
        url: result.data.html_url,
        title: result.data.title,
        state: result.data.state,
        labels: result.data.labels?.map((label) =>
          typeof label === "string" ? label : label.name,
        ),
        assignees: result.data.assignees?.map((assignee) => assignee.login),
      };
    }),
  });
}
