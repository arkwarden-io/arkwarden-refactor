import { updateProgressComment } from "@arkwarden/ci/progressComment";
import { errorMessage } from "@arkwarden/core/errors";
import { scaffoldingStrings } from "#app/i18n/scaffolding";
import { defangRemoteImages } from "#app/mcp/remoteImages";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { getApiUrl, isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { buildArkwardenFooter } from "#app/utils/github/buildArkwardenFooter";
import { createOctokit, parseRepoContext } from "#app/utils/github/github";
import { getGitHubInstallationToken, getMcpTokenRefresh } from "#app/utils/github/token";
import { runnerEnv } from "#app/utils/processEnv";
import { redactSecrets } from "#app/utils/redact";

interface ReportErrorParams {
  toolState: ToolState;
  error: string;
  title?: string;
  /**
   * When the run has no pre-existing progress comment to update (silent
   * IncrementalReview / pull_request_synchronize, mode-less polls), create
   * a fresh issue comment on `toolState.issueNumber` instead of returning
   * silently. Used for terminal errors (BillingError, TransientError) where
   * the GH job summary is the only other surface and most users never open
   * it. see #775.
   */
  createIfMissing?: boolean;
}

export async function reportErrorToComment(ctx: ReportErrorParams): Promise<void> {
  const formattedError = ctx.title ? `${ctx.title}\n\n${ctx.error}` : ctx.error;

  const repoContext = parseRepoContext();
  const octokit = createOctokit(getGitHubInstallationToken(), getMcpTokenRefresh());
  const runId = runnerEnv.GITHUB_RUN_ID ? Number.parseInt(runnerEnv.GITHUB_RUN_ID, 10) : undefined;

  const customParts: string[] = [];
  if (runId) {
    const label = scaffoldingStrings(ctx.toolState.language).rerunFailedJob;
    // the trigger endpoint belongs to the hosted backend. Without one, the
    // link goes to the Actions run page, which has the re-run button.
    const target = isBackendConfigured()
      ? `${getApiUrl()}/trigger/${repoContext.owner}/${repoContext.name}/${runId}?action=rerun`
      : `${runnerEnv.GITHUB_SERVER_URL || "https://github.com"}/${repoContext.owner}/${repoContext.name}/actions/runs/${runId}`;
    customParts.push(`[${label} ➔](${target})`);
  }

  const footer = buildArkwardenFooter({
    triggeredBy: true,
    customParts,
    model: ctx.toolState.model,
    fallbackFrom: ctx.toolState.modelFallback?.from,
    language: ctx.toolState.language,
  });

  // `core.setSecret` masks the job log, not a PR comment, and a provider or
  // proxy error can echo the key it was sent. Every other comment writer redacts.
  const body = redactSecrets(`${defangRemoteImages(formattedError)}${footer}`);

  const comment = ctx.toolState.progressComment;
  if (comment) {
    await updateProgressComment(
      { octokit, owner: repoContext.owner, repo: repoContext.name },
      comment,
      body,
    );
    ctx.toolState.wasUpdated = true;
    return;
  }

  // silent triggers (pull_request_synchronize IncrementalReview, etc.)
  // intentionally have no progress comment. for terminal errors that need
  // user action — billing exhaustion, transient billing-service outage —
  // surface a fresh issue comment instead of leaving the GH job summary as
  // the only signal. see #775.
  if (!ctx.createIfMissing) return;
  if (!ctx.toolState.issueNumber) return;

  try {
    const created = await octokit.rest.issues.createComment({
      owner: repoContext.owner,
      repo: repoContext.name,
      issue_number: ctx.toolState.issueNumber,
      body,
    });
    ctx.toolState.progressComment = { id: created.data.id, type: "issue" };
    ctx.toolState.wasUpdated = true;
  } catch (error) {
    log.warning(`[errorReport] fallback comment create failed: ${errorMessage(error)}`);
  }
}
