import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { fenceThirdParty, noteReadFrom, noteReadRoot } from "#app/mcp/outsiderText";
import { execute, tool } from "#app/mcp/shared";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";
import { resolveBodyAssets } from "#app/utils/github/body";

const CLOSING_ISSUES_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 10) {
        nodes { number title author { login __typename } authorAssociation }
      }
    }
  }
}
`;

type ClosingIssuesResponse = {
  repository: {
    pullRequest: {
      closingIssuesReferences: {
        nodes: Array<{
          number: number;
          title: string;
          author?: { login: string; __typename: string } | null;
          authorAssociation?: string | null;
        }>;
      };
    };
  };
};

const PullRequestInfo = type({
  pull_number: type.number.describe("The pull request number to fetch"),
});

export function PullRequestInfoTool(ctx: GitHubToolContext) {
  return tool({
    name: "get_pull_request",
    description:
      "Retrieve PR metadata (title, body, state, branches, author, labels, linked issues). " +
      "Example: `get_pull_request({ pull_number: 1234 })`. " +
      "To checkout a PR branch locally, use checkout_pr instead.",
    parameters: PullRequestInfo,
    execute: execute(async ({ pull_number }) => {
      // fetch REST and GraphQL in parallel. the issues.get call is only for body_html
      // (PRs are issues; the pulls.get response type omits body_html) so attachment urls
      // resolve to signed CDN urls — see resolveBodyAssets.
      const [restResponse, issueResponse, graphqlResponse] = await Promise.all([
        ctx.octokit.rest.pulls.get({
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          pull_number,
        }),
        ctx.octokit.rest.issues.get({
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          issue_number: pull_number,
          headers: { accept: "application/vnd.github.full+json" },
        }),
        ctx.octokit.graphql<ClosingIssuesResponse>(CLOSING_ISSUES_QUERY, {
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          number: pull_number,
        }),
      ]);

      const data = restResponse.data;
      const isFork = data.head.repo?.full_name !== data.base.repo.full_name;
      const closingIssues = graphqlResponse.repository.pullRequest.closingIssuesReferences.nodes;

      await noteReadRoot(
        ctx,
        { login: data.user?.login, association: data.author_association, type: data.user?.type },
        `pull request #${pull_number}`,
        { number: pull_number, body: data.body },
      );

      // the titles of the issues this PR closes are written by whoever opened those issues
      for (const issue of closingIssues) {
        await noteReadFrom(
          ctx,
          {
            login: issue.author?.login,
            association: issue.authorAssociation,
            type: issue.author?.__typename,
          },
          `the title of issue #${issue.number}`,
        );
      }

      const body = await resolveBodyAssets({
        body: data.body,
        bodyHtml: issueResponse.data.body_html,
        tmpdir: ctx.tmpdir,
        githubToken: ctx.githubInstallationToken,
      });

      return {
        number: data.number,
        url: data.html_url,
        title: neutralizeMarkup(data.title),
        body: fenceThirdParty("PR body", data.user?.login, body),
        state: data.state,
        draft: data.draft,
        merged: data.merged,
        maintainerCanModify: data.maintainer_can_modify,
        base: data.base.ref,
        head: data.head.ref,
        isFork,
        author: data.user?.login,
        assignees: data.assignees?.map((a) => a.login),
        labels: data.labels.map((l) => l.name),
        closingIssues: closingIssues.map((i) => ({
          number: i.number,
          title: neutralizeMarkup(i.title),
        })),
      };
    }),
  });
}
