import { readFileSync } from "node:fs";
import { liveEnv } from "#app/utils/processEnv";

/**
 * The branch a pull request is merging into, for the gate inputs that must come
 * from the reviewed state (config, waivers, baseline, Rego policy; see
 * `baseRefConfig.ts`).
 *
 * `GITHUB_BASE_REF` is set only for `pull_request` and `pull_request_target`. A
 * run on `pull_request_review`, `pull_request_review_comment` or `workflow_run`
 * still checks out the PR's own merge commit, so reading only that variable let
 * those runs be judged by values the PR wrote. The base is therefore also read
 * from the event payload, and from the PR a `checkout_pr` call put in the
 * working tree (an `issue_comment` run starts on the default branch and only
 * reaches the PR's code through that tool).
 */

/** events whose checkout is a PR's own code although `GITHUB_BASE_REF` is empty. */
const PR_CHECKOUT_EVENTS: ReadonlySet<string> = new Set([
  "pull_request_review",
  "pull_request_review_comment",
  "workflow_run",
]);

let checkedOutPrBase: string | undefined;

/** Record the base branch of the PR `checkout_pr` just put in the working tree. */
export function recordCheckedOutPrBase(baseRef: string): void {
  checkedOutPrBase = baseRef;
}

/** test seam. */
export function resetCheckedOutPrBase(): void {
  checkedOutPrBase = undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** the base branch the event payload names, for the PR-checkout events above. */
function baseRefFromEvent(eventName: string, eventPath: string | undefined): string | undefined {
  if (!eventPath) return undefined;
  let root: Record<string, unknown> | undefined;
  try {
    root = obj(JSON.parse(readFileSync(eventPath, "utf-8")));
  } catch {
    return undefined;
  }
  if (eventName === "workflow_run") {
    const prs = obj(root?.workflow_run)?.pull_requests;
    const first = Array.isArray(prs) ? obj(prs[0]) : undefined;
    return str(obj(first?.base)?.ref);
  }
  return str(obj(obj(root?.pull_request)?.base)?.ref);
}

/**
 * An Azure Pipelines build a Git branch policy started for a pull request. `System.PullRequest.*`
 * is initialised only for those, so either variable marks the build's tree as the PR's own code.
 */
function isAzurePullRequestBuild(env: NodeJS.ProcessEnv): boolean {
  return (
    str(env.BUILD_REASON) === "PullRequest" ||
    str(env.SYSTEM_PULLREQUEST_PULLREQUESTID) !== undefined
  );
}

/** `System.PullRequest.TargetBranch` is `refs/heads/main` on Azure Repos. */
function azureTargetBranch(env: NodeJS.ProcessEnv): string | undefined {
  const target = str(env.SYSTEM_PULLREQUEST_TARGETBRANCH);
  return target?.startsWith("refs/heads/") ? str(target.slice("refs/heads/".length)) : target;
}

/**
 * `CI_PIPELINE_SOURCE` values that never check out a merge request's code ("Predefined CI/CD
 * variables reference" and "Pipeline source" in the job rules page, read 2026-12-10). Deny by
 * default: any other value, or none, on a GitLab run is a pull request pipeline, so a source GitLab
 * adds later (or one this list does not know) is not read as the reviewed state.
 */
const GITLAB_NON_PR_SOURCES: ReadonlySet<string> = new Set([
  "push",
  "schedule",
  "web",
  "api",
  "trigger",
]);

const GITLAB_PR_VARIABLES = [
  "CI_MERGE_REQUEST_IID",
  "CI_MERGE_REQUEST_TARGET_BRANCH_NAME",
  "CI_EXTERNAL_PULL_REQUEST_IID",
  "CI_EXTERNAL_PULL_REQUEST_TARGET_BRANCH_NAME",
] as const;

/** A GitLab CI job (`GITLAB_CI` or `CI_SERVER`, or a pipeline source only GitLab sets). */
function isGitLabJob(env: NodeJS.ProcessEnv): boolean {
  return (
    str(env.GITLAB_CI) !== undefined ||
    str(env.CI_SERVER) !== undefined ||
    str(env.CI_PIPELINE_SOURCE) !== undefined ||
    GITLAB_PR_VARIABLES.some((name) => str(env[name]) !== undefined)
  );
}

/**
 * A GitLab CI pipeline on a merge request's code: a merge request event (a detached, merged results
 * or merge train pipeline alike), an external pull request event, any pipeline carrying
 * `CI_MERGE_REQUEST_*` or `CI_EXTERNAL_PULL_REQUEST_*`, and every pipeline whose source is not a
 * known non-pull-request one.
 */
function isGitLabPullRequestPipeline(env: NodeJS.ProcessEnv): boolean {
  if (!isGitLabJob(env)) return false;
  if (GITLAB_PR_VARIABLES.some((name) => str(env[name]) !== undefined)) return true;
  const source = str(env.CI_PIPELINE_SOURCE);
  return source === undefined || !GITLAB_NON_PR_SOURCES.has(source);
}

/** The target branch of a GitLab merge request, or of an external pull request. */
function gitlabTargetBranch(env: NodeJS.ProcessEnv): string | undefined {
  return (
    str(env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) ??
    str(env.CI_EXTERNAL_PULL_REQUEST_TARGET_BRANCH_NAME)
  );
}

/** The PR's base branch, or undefined when this run is not acting on a PR's code. */
export function gateBaseRef(env: NodeJS.ProcessEnv = liveEnv()): string | undefined {
  const fromEnv = str(env.GITHUB_BASE_REF);
  if (fromEnv) return fromEnv;
  if (isAzurePullRequestBuild(env)) return azureTargetBranch(env);
  if (isGitLabPullRequestPipeline(env)) return gitlabTargetBranch(env);
  if (checkedOutPrBase) return checkedOutPrBase;
  const eventName = str(env.GITHUB_EVENT_NAME);
  if (eventName && PR_CHECKOUT_EVENTS.has(eventName)) {
    return baseRefFromEvent(eventName, str(env.GITHUB_EVENT_PATH));
  }
  return undefined;
}

/**
 * What a gate input (config, waivers, baseline, Rego policy) may be read from on
 * this run:
 *
 *   - `base`: the PR's base branch names the reviewed state; read the input there.
 *   - `none-trusted`: the run checked out a PR's own code (a `workflow_run` that no
 *     PR triggered, an unreadable payload) but no base can be named. The tree is
 *     what the change wrote, so it is no source for a waiver, baseline or policy:
 *     the consumer uses an empty or default one.
 *   - `not-a-pr`: nothing here is a PR's code; the checkout is the reviewed state.
 *
 * Every consumer asks this one question. Reading {@link gateBaseRef} alone and
 * treating "no base" as "not a PR" is the mistake it exists to prevent.
 */
export type GateBase =
  | { kind: "base"; ref: string }
  | { kind: "none-trusted" }
  | { kind: "not-a-pr" };

export function gateBase(env: NodeJS.ProcessEnv = liveEnv()): GateBase {
  const ref = gateBaseRef(env);
  if (ref) return { kind: "base", ref };
  if (isAzurePullRequestBuild(env) || isGitLabPullRequestPipeline(env)) {
    return { kind: "none-trusted" };
  }
  const eventName = str(env.GITHUB_EVENT_NAME);
  return eventName !== undefined && PR_CHECKOUT_EVENTS.has(eventName)
    ? { kind: "none-trusted" }
    : { kind: "not-a-pr" };
}
