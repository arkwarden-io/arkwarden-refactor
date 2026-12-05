import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { fenceThirdParty, noteReadFrom, onceThreadAuthor } from "#app/mcp/outsiderText";
import { execute, tool } from "#app/mcp/shared";
import { resolveBodyAssets } from "#app/utils/github/body";

const GetIssueComments = type({
  issue_number: type.number.describe("The issue number to get comments for"),
});

export function GetIssueCommentsTool(ctx: GitHubToolContext) {
  return tool({
    name: "get_issue_comments",
    description:
      "Get all comments for a GitHub issue. Returns all comments including the issue body and all subsequent discussion comments. " +
      "Example: `get_issue_comments({ issue_number: 1234 })`.",
    parameters: GetIssueComments,
    execute: execute(async ({ issue_number }) => {
      // set issue context
      ctx.toolState.issueNumber = issue_number;

      const comments = await ctx.octokit.paginate(ctx.octokit.rest.issues.listComments, {
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        issue_number,
        headers: { accept: "application/vnd.github.full+json" },
      });

      // a bot's comment is judged by who started the issue, looked up only if one is read
      const issueAuthor = onceThreadAuthor(async () => {
        const { data } = await ctx.octokit.rest.issues.get({
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          issue_number,
        });
        return { login: data.user?.login, type: data.user?.type };
      });

      const processedComments = await Promise.all(
        comments.map(async (comment) => {
          // anyone who can comment can write here: fence it, and note who wrote it
          await noteReadFrom(
            ctx,
            {
              login: comment.user?.login,
              association: comment.author_association,
              type: comment.user?.type,
            },
            `a comment on #${issue_number}`,
            issueAuthor,
          );
          return {
            id: comment.id,
            body: fenceThirdParty(
              "issue comment",
              comment.user?.login,
              await resolveBodyAssets({
                body: comment.body,
                bodyHtml: comment.body_html,
                tmpdir: ctx.tmpdir,
                githubToken: ctx.githubInstallationToken,
              }),
            ),
            user: comment.user?.login,
          };
        }),
      );

      return {
        issue_number,
        comments: processedComments,
        count: processedComments.length,
      };
    }),
  });
}
