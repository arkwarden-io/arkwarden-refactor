import type { OctokitWithPlugins } from "#app/utils/github/github";
import { runnerEnv } from "#app/utils/processEnv";

interface ResolveRunParams {
  octokit: OctokitWithPlugins;
}

export interface ResolveRunResult {
  runId: number | undefined;
}

/**
 * Resolve GitHub Actions workflow run context.
 * Uses GITHUB_REPOSITORY and GITHUB_RUN_ID env vars.
 */
export async function resolveRun(_params: ResolveRunParams): Promise<ResolveRunResult> {
  const runId = runnerEnv.GITHUB_RUN_ID ? Number.parseInt(runnerEnv.GITHUB_RUN_ID, 10) : undefined;
  const githubRepo = runnerEnv.GITHUB_REPOSITORY;
  if (!githubRepo?.includes("/")) {
    throw new Error(`GITHUB_REPOSITORY env var must be set to "owner/repo", got: ${githubRepo}`);
  }

  return { runId };
}
