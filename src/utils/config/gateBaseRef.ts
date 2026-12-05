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

/** The PR's base branch, or undefined when this run is not acting on a PR's code. */
export function gateBaseRef(env: NodeJS.ProcessEnv = liveEnv()): string | undefined {
  const fromEnv = str(env.GITHUB_BASE_REF);
  if (fromEnv) return fromEnv;
  if (checkedOutPrBase) return checkedOutPrBase;
  const eventName = str(env.GITHUB_EVENT_NAME);
  if (eventName && PR_CHECKOUT_EVENTS.has(eventName)) {
    return baseRefFromEvent(eventName, str(env.GITHUB_EVENT_PATH));
  }
  return undefined;
}

/**
 * The run checked out a PR's code but its base cannot be named (a `workflow_run`
 * that no PR triggered, an unreadable payload). Its gate config has no reviewed
 * state to come from, so it must not come from the tree.
 */
export function actsOnPrCodeWithoutBase(env: NodeJS.ProcessEnv = liveEnv()): boolean {
  const eventName = str(env.GITHUB_EVENT_NAME);
  return eventName !== undefined && PR_CHECKOUT_EVENTS.has(eventName) && !gateBaseRef(env);
}
