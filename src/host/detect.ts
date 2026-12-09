// SPDX-License-Identifier: AGPL-3.0-or-later

import { azureDevOpsCiContext } from "#app/host/azureDevOps/context";
import type { Env } from "#app/host/env";
import { githubCiContext } from "#app/host/github/context";
import { type CiContext, CiContextError, type GitHostKind } from "#app/host/types";

/**
 * Which CI the environment belongs to. GitHub Actions sets `GITHUB_ACTIONS=true`; Azure Pipelines
 * sets `TF_BUILD=True` (predefined variables page); GitLab CI sets `GITLAB_CI=true`; Bitbucket
 * Pipelines sets `BITBUCKET_PIPELINE_UUID`. The first match in that order wins, which only a
 * hand-built environment can make ambiguous.
 *
 * The CI decides, never the repository: Azure Pipelines can build a Bitbucket or GitHub repository
 * (`BUILD_REPOSITORY_PROVIDER` is then not `TfsGit`). That job is still Azure Pipelines, so it is
 * reported as `azure-devops` and `azureDevOpsCiContext` refuses it, rather than being taken for
 * the host its repository lives on.
 */
export function detectHost(env: Env): GitHostKind | undefined {
  if (env.GITHUB_ACTIONS === "true") return "github";
  if (env.TF_BUILD?.toLowerCase() === "true") return "azure-devops";
  if (env.GITLAB_CI === "true") return "gitlab";
  if (env.BITBUCKET_PIPELINE_UUID !== undefined && env.BITBUCKET_PIPELINE_UUID !== "") {
    return "bitbucket";
  }
  return undefined;
}

/**
 * The context for whichever CI the environment is, or `undefined` off CI. GitLab CI and Bitbucket
 * Pipelines are detected but have no adapter yet, so they are refused by name.
 */
export function ciContextFromEnv(env: Env): CiContext | undefined {
  const host = detectHost(env);
  switch (host) {
    case "github":
      return githubCiContext(env);
    case "azure-devops":
      return azureDevOpsCiContext(env);
    case "gitlab":
      throw new CiContextError("GitLab CI is detected, but this build has no adapter for it yet");
    case "bitbucket":
      throw new CiContextError(
        "Bitbucket Pipelines is detected, but this build has no adapter for it yet",
      );
    default:
      return undefined;
  }
}
