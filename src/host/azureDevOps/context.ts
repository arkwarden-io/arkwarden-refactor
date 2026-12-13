// SPDX-License-Identifier: AGPL-3.0-or-later

import { branchName, type Env, optional, required } from "#app/host/env";
import { type CiContext, CiContextError, type CiEventKind } from "#app/host/types";

/**
 * Azure Pipelines predefined variables, as the agent exposes them to a script: the name in
 * upper case with dots turned into underscores (`Build.SourceVersion` is `BUILD_SOURCEVERSION`).
 * Source: "Use predefined variables", learn.microsoft.com/azure/devops/pipelines/build/variables,
 * read 2026-12-06 (Azure DevOps Services).
 */

/** `Build.Reason` values (same page, "Build variables"), reduced to what the engine branches on. */
const REASONS: Readonly<Record<string, CiEventKind>> = {
  PullRequest: "pull_request",
  IndividualCI: "push",
  BatchedCI: "push",
  Schedule: "schedule",
  Manual: "manual",
};

/** Hosts whose collection URI we accept: Azure DevOps Services only. Azure DevOps Server (on-premises) is not supported. */
const ORG_URL = [
  { re: /^https:\/\/dev\.azure\.com\/([^/]+)\/?$/i, base: "https://dev.azure.com" },
  { re: /^https:\/\/([^./]+)\.visualstudio\.com\/?$/i, base: undefined },
] as const;

/**
 * The organisation behind `System.CollectionUri`, which is `https://dev.azure.com/<org>/` or the
 * legacy `https://<org>.visualstudio.com/`. Anything else (a Server instance, a typo) is refused
 * rather than guessed at, because the URL is also where a credential would be sent.
 */
export function parseCollectionUri(uri: string): { org: string; baseUrl: string } {
  for (const { re, base } of ORG_URL) {
    const match = re.exec(uri);
    const org = match?.[1];
    if (org !== undefined) {
      return {
        org,
        baseUrl: base === undefined ? `https://${org}.visualstudio.com` : `${base}/${org}`,
      };
    }
  }
  throw new CiContextError(
    `System.CollectionUri is not an Azure DevOps Services organisation (https://dev.azure.com/<org>/ or https://<org>.visualstudio.com/): ${uri}`,
  );
}

/**
 * The run's context from an Azure Pipelines job. This reads facts, never a credential:
 * `System.AccessToken` goes to the client separately.
 */
export function azureDevOpsCiContext(env: Env): CiContext {
  const provider = optional(env, "BUILD_REPOSITORY_PROVIDER");
  if (provider !== "TfsGit") {
    // A pipeline can build a GitHub or Bitbucket repository too; those are not Azure Repos.
    throw new CiContextError(
      `Build.Repository.Provider is ${provider ?? "unset"}, not TfsGit: only Azure Repos is supported`,
    );
  }
  const { org, baseUrl } = parseCollectionUri(required(env, "SYSTEM_COLLECTIONURI"));
  const project = required(env, "SYSTEM_TEAMPROJECT");
  const buildId = required(env, "BUILD_BUILDID");
  const reason = optional(env, "BUILD_REASON") ?? "";
  const sourceBranch = required(env, "BUILD_SOURCEBRANCH");

  const prId = optional(env, "SYSTEM_PULLREQUEST_PULLREQUESTID");
  const prTarget = optional(env, "SYSTEM_PULLREQUEST_TARGETBRANCH");
  const prSource = optional(env, "SYSTEM_PULLREQUEST_SOURCEBRANCH");
  const isPullRequestBuild = prId !== undefined && prTarget !== undefined && prSource !== undefined;
  // The PR variables are initialised only when a branch policy triggered the build. A run with
  // Build.Reason=PullRequest and no PR id means the pipeline is not attached through a policy.
  if (reason === "PullRequest" && !isPullRequestBuild) {
    throw new CiContextError(
      "Build.Reason is PullRequest but System.PullRequest.* is not set: attach the pipeline to the branch as a build validation policy",
    );
  }

  const fork = optional(env, "SYSTEM_PULLREQUEST_ISFORK");
  return {
    host: "azure-devops",
    serverUrl: baseUrl,
    apiUrl: baseUrl,
    repo: {
      owner: `${org}/${project}`,
      name: required(env, "BUILD_REPOSITORY_NAME"),
      id: required(env, "BUILD_REPOSITORY_ID"),
    },
    run: {
      id: buildId,
      // Azure keeps the build id on a re-run and raises the job attempt instead.
      attempt: positiveInt(optional(env, "SYSTEM_JOBATTEMPT")) ?? 1,
      number: optional(env, "BUILD_BUILDNUMBER") ?? buildId,
      url: `${baseUrl}/${encodeURIComponent(project)}/_build/results?buildId=${encodeURIComponent(buildId)}`,
    },
    // On a pull request build Build.SourceVersion is the merge commit, as GITHUB_SHA is on GitHub.
    commit: { sha: required(env, "BUILD_SOURCEVERSION"), ref: sourceBranch },
    event: { kind: REASONS[reason] ?? "other", name: reason },
    pullRequest: isPullRequestBuild
      ? {
          number: positiveInt(prId),
          baseRef: branchName(prTarget),
          headRef: branchName(prSource),
          headSha: optional(env, "SYSTEM_PULLREQUEST_SOURCECOMMITID"),
          isFork: forkFlag(fork),
        }
      : undefined,
    actor: optional(env, "BUILD_REQUESTEDFOR") ?? "",
    workspace: required(env, "BUILD_SOURCESDIRECTORY"),
    tempDir: required(env, "AGENT_TEMPDIRECTORY"),
  };
}

/**
 * `System.PullRequest.IsFork` is `True` or `False` on a pull request build. Anything else (unset,
 * empty, a value the agent should not produce) is unknown, never "not a fork": the caller decides
 * what unknown means, and the gate treats it as a fork until the host says otherwise.
 */
function forkFlag(value: string | undefined): boolean | undefined {
  const flag = value?.trim().toLowerCase();
  if (flag === "true") return true;
  if (flag === "false") return false;
  return undefined;
}

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n > 0 ? n : undefined;
}
