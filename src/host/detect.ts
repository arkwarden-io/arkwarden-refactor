// SPDX-License-Identifier: AGPL-3.0-or-later

import { azureDevOpsCiContext } from "#app/host/azureDevOps/context";
import type { Env } from "#app/host/env";
import { githubCiContext } from "#app/host/github/context";
import type { CiContext, GitHostKind } from "#app/host/types";

/**
 * Which CI the environment belongs to. GitHub Actions sets `GITHUB_ACTIONS=true`; Azure Pipelines
 * sets `TF_BUILD=True` (predefined variables page). GitHub wins when both appear, which only a
 * hand-built environment produces.
 */
export function detectHost(env: Env): GitHostKind | undefined {
  if (env.GITHUB_ACTIONS === "true") return "github";
  if (env.TF_BUILD?.toLowerCase() === "true") return "azure-devops";
  return undefined;
}

/** The context for whichever CI the environment is, or `undefined` off CI. */
export function ciContextFromEnv(env: Env): CiContext | undefined {
  switch (detectHost(env)) {
    case "github":
      return githubCiContext(env);
    case "azure-devops":
      return azureDevOpsCiContext(env);
    default:
      return undefined;
  }
}
