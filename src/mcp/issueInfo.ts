import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { fenceThirdParty, noteReadRoot } from "#app/mcp/outsiderText";
import { execute, tool } from "#app/mcp/shared";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";
import { resolveBodyAssets } from "#app/utils/github/body";

const IssueInfo = type({
  issue_number: type.number.describe("The issue number to fetch"),
});

export function IssueInfoTool(ctx: GitHubToolContext) {
  return tool({
    name: "get_issue",
    description:
      "Retrieve GitHub issue information by issue number. " +
      "Example: `get_issue({ issue_number: 1234 })`.",
    parameters: IssueInfo,
    execute: execute(async ({ issue_number }) => {
      const issue = await ctx.octokit.rest.issues.get({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        issue_number,
        headers: { accept: "application/vnd.github.full+json" },
      });

      const data = issue.data;

      const body = await resolveBodyAssets({
        body: data.body,
        bodyHtml: data.body_html,
        tmpdir: ctx.tmpdir,
        githubToken: ctx.githubInstallationToken,
      });

      await noteReadRoot(
        ctx,
        { login: data.user?.login, association: data.author_association, type: data.user?.type },
        `issue #${issue_number}`,
        { number: issue_number, body: data.body },
      );

      // set issue context
      ctx.toolState.issueNumber = issue_number;

      const hints: string[] = [];
      if (data.comments > 0) {
        hints.push("use get_issue_comments to retrieve all comments for this issue");
      }
      hints.push(
        "use get_issue_events to retrieve cross-references and commit references (relationships not reflected in current state)",
      );

      return {
        number: data.number,
        url: data.html_url,
        title: neutralizeMarkup(data.title),
        body: fenceThirdParty("issue body", data.user?.login, body),
        state: data.state,
        locked: data.locked,
        labels: data.labels?.map((label) => (typeof label === "string" ? label : label.name)),
        assignees: data.assignees?.map((assignee) => assignee.login),
        user: data.user?.login,
        created_at: data.created_at,
        updated_at: data.updated_at,
        closed_at: data.closed_at,
        comments: data.comments,
        milestone: data.milestone?.title,
        pull_request: data.pull_request
          ? {
              url: data.pull_request.url,
              html_url: data.pull_request.html_url,
              diff_url: data.pull_request.diff_url,
              patch_url: data.pull_request.patch_url,
            }
          : null,
        hints,
      };
    }),
  });
}
