// SPDX-License-Identifier: AGPL-3.0-or-later

import { type Env, optional, required } from "#app/host/env";
import { type CiContext, CiContextError, type CiEventKind } from "#app/host/types";

/**
 * GitLab CI/CD predefined variables, as the runner exposes them to a job. Source: "Predefined
 * CI/CD variables reference", docs.gitlab.com/ci/variables/predefined_variables, read 2026-12-10.
 */

/** `CI_PIPELINE_SOURCE` values (same page), reduced to what the engine branches on. */
const SOURCES: Readonly<Record<string, CiEventKind>> = {
  merge_request_event: "pull_request",
  push: "push",
  schedule: "schedule",
  web: "manual",
  api: "manual",
  trigger: "manual",
  pipeline: "manual",
  parent_pipeline: "manual",
};

/**
 * The only server a credential is sent to: GitLab.com. A self-managed instance is not supported,
 * so a token never goes to a host the workflow names.
 */
const GITLAB_COM = "https://gitlab.com";

/**
 * The run's context from a GitLab CI job. This reads facts, never a credential: the token the
 * gate posts with (`ARKWARDEN_GITLAB_TOKEN`) goes to the client separately.
 */
export function gitlabCiContext(env: Env): CiContext {
  const serverUrl = trimSlash(required(env, "CI_SERVER_URL"));
  const apiUrl = trimSlash(required(env, "CI_API_V4_URL"));
  if (serverUrl !== GITLAB_COM || apiUrl !== `${GITLAB_COM}/api/v4`) {
    throw new CiContextError(
      `CI_SERVER_URL is ${serverUrl}: only GitLab.com is supported in this release (self-managed GitLab is not)`,
    );
  }
  const projectId = required(env, "CI_PROJECT_ID");
  const projectPath = required(env, "CI_PROJECT_PATH");
  const slash = projectPath.lastIndexOf("/");
  if (slash <= 0 || slash === projectPath.length - 1) {
    throw new CiContextError(`CI_PROJECT_PATH is not "namespace/name": ${projectPath}`);
  }
  const source = required(env, "CI_PIPELINE_SOURCE");
  const jobId = required(env, "CI_JOB_ID");
  const pipelineId = required(env, "CI_PIPELINE_ID");

  const mrIid = optional(env, "CI_MERGE_REQUEST_IID");
  if (source === "merge_request_event" && mrIid === undefined) {
    throw new CiContextError(
      "CI_PIPELINE_SOURCE is merge_request_event but CI_MERGE_REQUEST_IID is not set",
    );
  }
  const tag = optional(env, "CI_COMMIT_TAG");
  const refName = required(env, "CI_COMMIT_REF_NAME");
  const ref =
    mrIid !== undefined
      ? `refs/merge-requests/${mrIid}/head`
      : tag !== undefined
        ? `refs/tags/${tag}`
        : `refs/heads/${refName}`;

  const workspace = required(env, "CI_PROJECT_DIR");
  return {
    host: "gitlab",
    serverUrl,
    apiUrl,
    repo: {
      owner: projectPath.slice(0, slash),
      name: projectPath.slice(slash + 1),
      id: projectId,
    },
    run: {
      // The job, not the pipeline: a retried job keeps the pipeline id and gets a new job id.
      id: jobId,
      attempt: 1,
      number: optional(env, "CI_PIPELINE_IID") ?? pipelineId,
      url: optional(env, "CI_JOB_URL") ?? `${serverUrl}/${projectPath}/-/jobs/${jobId}`,
    },
    commit: { sha: required(env, "CI_COMMIT_SHA"), ref },
    event: { kind: SOURCES[source] ?? "other", name: source },
    pullRequest: mrIid === undefined ? undefined : pullRequestOf(env, mrIid, projectId),
    actor: optional(env, "GITLAB_USER_LOGIN") ?? "",
    workspace,
    // GitLab has no temp directory variable, and a job artifact must live inside the project dir.
    tempDir: workspace,
  };
}

function pullRequestOf(
  env: Env,
  iid: string,
  projectId: string,
): NonNullable<CiContext["pullRequest"]> {
  const number = /^\d+$/.test(iid) && Number(iid) > 0 ? Number(iid) : undefined;
  if (number === undefined)
    throw new CiContextError(`CI_MERGE_REQUEST_IID is not a number: ${iid}`);
  // Project ids, not paths: they survive a rename and cannot be mistaken for each other. A merge
  // request from a fork runs either in the fork (then `CI_PROJECT_ID` is the fork and
  // `CI_MERGE_REQUEST_PROJECT_ID` the target) or in the parent's project (then the source id
  // differs from `CI_PROJECT_ID`). Not a fork only when all three name one project; a variable the
  // environment does not give, or gives as anything but a number, leaves it unknown (the gate treats
  // unknown as a fork).
  const ids = [
    projectId,
    optional(env, "CI_MERGE_REQUEST_PROJECT_ID"),
    optional(env, "CI_MERGE_REQUEST_SOURCE_PROJECT_ID"),
  ].map((id) => id?.trim());
  const isFork = ids.some((id) => id === undefined || !/^\d+$/.test(id))
    ? undefined
    : new Set(ids).size > 1;
  return {
    number,
    baseRef: required(env, "CI_MERGE_REQUEST_TARGET_BRANCH_NAME"),
    headRef: required(env, "CI_MERGE_REQUEST_SOURCE_BRANCH_NAME"),
    // `_SOURCE_BRANCH_SHA` has a value only in merged results pipelines; a plain (detached) merge
    // request pipeline sets it empty. There `CI_COMMIT_SHA` is the head of the source branch itself.
    headSha:
      optional(env, "CI_MERGE_REQUEST_SOURCE_BRANCH_SHA") ??
      (optional(env, "CI_MERGE_REQUEST_EVENT_TYPE") === "merged_result"
        ? undefined
        : optional(env, "CI_COMMIT_SHA")),
    isFork,
  };
}

const trimSlash = (url: string): string => url.replace(/\/+$/, "");
