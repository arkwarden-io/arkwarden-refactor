import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { formatFilesWithLineNumbers } from "#app/mcp/checkout";
import { fenceThirdParty, noteReadFrom } from "#app/mcp/outsiderText";
import { execute, tool } from "#app/mcp/shared";
import { log } from "#app/utils/cli";
import { getTempDir } from "#app/utils/env";

const CommitInfo = type({
  sha: type.string.describe("the commit SHA (full or abbreviated) to fetch"),
});

export function CommitInfoTool(ctx: GitHubToolContext) {
  return tool({
    name: "get_commit_info",
    description:
      "Retrieve commit metadata and diff via GitHub API. Use this instead of git show for reviewing commits - " +
      "it works with shallow clones and shows the actual changes in the commit. Returns diffPath pointing to formatted diff file. " +
      'Example: `get_commit_info({ sha: "2a6ab5d" })`.',
    parameters: CommitInfo,
    execute: execute(async ({ sha }) => {
      const response = await ctx.octokit.rest.repos.getCommit({
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        ref: sha,
      });

      const data = response.data;
      const files = data.files ?? [];

      // The author is whichever account GitHub matches to the author email, and anyone
      // can put a maintainer's email in a commit, so it proves nothing. Only a
      // signature GitHub verified ties the commit to an account: the committer's.
      // GitHub itself (web-flow) signs squash and rebase merges of commits it did not
      // write, so that signer vouches for nobody. Without one, the author is unknown.
      const signer =
        data.commit.verification?.verified === true && data.committer?.login !== "web-flow"
          ? data.committer
          : null;
      await noteReadFrom(
        ctx,
        { login: signer?.login, type: signer?.type },
        `commit ${data.sha.slice(0, 7)}`,
      );

      // format diff with line numbers and write to file
      const formatResult = formatFilesWithLineNumbers(files);
      const tempDir = getTempDir("get_commit_info");
      const diffFile = writeToolOutputFile(
        tempDir,
        `commit-${sha.slice(0, 7)}.diff`,
        formatResult.content,
      );
      log.debug(`wrote commit diff to ${diffFile} (${formatResult.content.length} bytes)`);

      return {
        sha: data.sha,
        message: fenceThirdParty("commit message", signer?.login, data.commit.message),
        author: data.author?.login ?? null,
        committer: data.committer?.login ?? null,
        date: data.commit.author?.date ?? data.commit.committer?.date ?? "",
        url: data.html_url,
        parents: data.parents.map((p) => p.sha),
        stats: {
          additions: data.stats?.additions ?? 0,
          deletions: data.stats?.deletions ?? 0,
          total: data.stats?.total ?? 0,
        },
        fileCount: files.length,
        diffFile,
      };
    }),
  });
}
