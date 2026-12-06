// SPDX-License-Identifier: AGPL-3.0-or-later

import { type Env, optional, required } from "#app/host/env";
import type { CiContext, CiEventKind } from "#app/host/types";

const EVENT_KINDS: Readonly<Record<string, CiEventKind>> = {
  pull_request: "pull_request",
  pull_request_target: "pull_request",
  push: "push",
  schedule: "schedule",
  workflow_dispatch: "manual",
  issue_comment: "comment",
  pull_request_review_comment: "comment",
  pull_request_review: "comment",
};

/**
 * The run's context from the GitHub Actions environment. Reads the same variables the rest of
 * the Action reads (`runnerEnv` in `utils/processEnv`) and nothing else; the event payload
 * (`GITHUB_EVENT_PATH`) stays with `utils/github/*Event.ts`, so a comment event reports no
 * pull request number here.
 */
export function githubCiContext(env: Env): CiContext {
  const repository = required(env, "GITHUB_REPOSITORY");
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash === repository.length - 1) {
    throw new Error(`GITHUB_REPOSITORY is not "owner/name": ${repository}`);
  }
  const serverUrl = trimSlash(optional(env, "GITHUB_SERVER_URL") ?? "https://github.com");
  const runId = required(env, "GITHUB_RUN_ID");
  const eventName = required(env, "GITHUB_EVENT_NAME");
  const ref = optional(env, "GITHUB_REF") ?? "";
  const kind = EVENT_KINDS[eventName] ?? "other";
  const baseRef = optional(env, "GITHUB_BASE_REF");
  const headRef = optional(env, "GITHUB_HEAD_REF");

  return {
    host: "github",
    serverUrl,
    apiUrl: trimSlash(optional(env, "GITHUB_API_URL") ?? "https://api.github.com"),
    repo: { owner: repository.slice(0, slash), name: repository.slice(slash + 1), id: undefined },
    run: {
      id: runId,
      attempt: positiveInt(optional(env, "GITHUB_RUN_ATTEMPT")) ?? 1,
      number: optional(env, "GITHUB_RUN_NUMBER") ?? runId,
      url: `${serverUrl}/${repository}/actions/runs/${runId}`,
    },
    commit: { sha: required(env, "GITHUB_SHA"), ref },
    event: { kind, name: eventName },
    // GITHUB_BASE_REF and GITHUB_HEAD_REF are set only on pull request events.
    pullRequest:
      baseRef !== undefined && headRef !== undefined
        ? {
            number: pullNumber(ref),
            baseRef,
            headRef,
            headSha: undefined,
            // The environment does not say: the event payload does.
            isFork: undefined,
          }
        : undefined,
    actor: optional(env, "GITHUB_ACTOR") ?? "",
    workspace: required(env, "GITHUB_WORKSPACE"),
    tempDir: required(env, "RUNNER_TEMP"),
  };
}

/** `refs/pull/17/merge` is the ref of a pull request run. */
function pullNumber(ref: string): number | undefined {
  const match = /^refs\/pull\/(\d+)\/(?:merge|head)$/.exec(ref);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n > 0 ? n : undefined;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}
