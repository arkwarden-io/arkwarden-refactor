import { readFileSync } from "node:fs";
import { liveEnv } from "#app/utils/processEnv";

/**
 * What a native `pull_request` run knows about its PR beyond the payload event:
 * the facts the early exits and the scan delta decide on.
 */
export interface PullRequestRunContext {
  number: number;
  /** the event's `action` — `opened`, `synchronize`, `ready_for_review`, … */
  action: string;
  draft: boolean;
  /**
   * The head lives in another repository. GitHub gives such a run a read-only
   * token and withholds the repo's secrets, and its content is the least
   * trusted input the engine sees — so no model runs on it.
   */
  fork: boolean;
  baseSha: string;
  headSha: string;
  /** the base branch name, e.g. `main`. */
  baseRef: string;
  /** `synchronize` only: the head before this push. */
  beforeSha?: string;
}

/**
 * The fields every payload event of a `pull_request` run carries. A type alias,
 * not an interface: only an alias is assignable to the index signature of the
 * agent's event types.
 */
type PullRequestEventFields = {
  issue_number: number;
  is_pr: true;
  title: string;
  body: string | null;
  branch: string;
};

/**
 * The payload event of a `pull_request` run: the events among the agent's
 * `PayloadEvent` (`src/external.ts`) that this parser builds, written here so the
 * scanner code does not read the agent's event types. `PayloadEvent` accepts it.
 */
type PullRequestPayloadEvent =
  | (PullRequestEventFields & { trigger: "pull_request_opened" })
  | (PullRequestEventFields & { trigger: "pull_request_ready_for_review" })
  | (PullRequestEventFields & { trigger: "unknown" })
  | (PullRequestEventFields & { trigger: "pull_request_synchronize"; before_sha: string });

export interface ParsedPullRequestEvent {
  event: PullRequestPayloadEvent;
  pr: PullRequestRunContext;
}

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * The payload event for a workflow triggered directly by `pull_request`.
 *
 * Without this, a customer workflow on `pull_request` reached the engine as an
 * `unknown` event: no PR number, so the write-scope guard had nothing to bind to
 * and let the agent comment on or review any PR in the repo. The PR number read
 * here becomes `issue_number`, which is what the guard binds to.
 *
 * Only `pull_request` is read. `pull_request_target` runs the base's workflow
 * with secrets and a write token next to a fork's content; supporting it is a
 * decision, not a parser change.
 *
 * Actions the review has no trigger for (`edited`, `labeled`, …) still carry
 * the PR number, as an `unknown` event, so the scope guard binds on every PR run.
 */
export function parsePullRequestEvent(
  eventName: string | undefined,
  raw: unknown,
): ParsedPullRequestEvent | undefined {
  if (eventName !== "pull_request") return undefined;
  const root = obj(raw);
  const pr = obj(root?.pull_request);
  const number = root?.number ?? pr?.number;
  if (!pr || typeof number !== "number" || !Number.isInteger(number) || number <= 0) {
    return undefined;
  }
  const head = obj(pr.head);
  const base = obj(pr.base);
  const headSha = str(head?.sha);
  const baseSha = str(base?.sha);
  const baseRef = str(base?.ref);
  if (!headSha || !baseSha || !baseRef) return undefined;

  const action = str(root?.action) ?? "unknown";
  const beforeSha = action === "synchronize" ? str(root?.before) : undefined;
  const context: PullRequestRunContext = {
    number,
    action,
    draft: pr.draft === true,
    fork: isFork(obj(head?.repo), obj(base?.repo)),
    baseSha,
    headSha,
    baseRef,
    ...(beforeSha ? { beforeSha } : {}),
  };

  const common = {
    issue_number: number,
    is_pr: true as const,
    title: typeof pr.title === "string" ? pr.title : "",
    body: typeof pr.body === "string" ? pr.body : null,
    branch: str(head?.ref) ?? "",
  };
  let event: PullRequestPayloadEvent;
  if (action === "opened" || action === "reopened") {
    event = { trigger: "pull_request_opened", ...common };
  } else if (action === "ready_for_review") {
    event = { trigger: "pull_request_ready_for_review", ...common };
  } else if (action === "synchronize" && beforeSha) {
    event = { trigger: "pull_request_synchronize", ...common, before_sha: beforeSha };
  } else {
    event = { trigger: "unknown", ...common };
  }
  return { event, pr: context };
}

/** A deleted head repository reads as a fork: the safe side of an unknown. */
function isFork(headRepo: Json | undefined, baseRepo: Json | undefined): boolean {
  if (!headRepo || !baseRepo) return true;
  if (typeof headRepo.id === "number" && typeof baseRepo.id === "number") {
    return headRepo.id !== baseRepo.id;
  }
  const headName = str(headRepo.full_name);
  return !headName || headName !== str(baseRepo.full_name);
}

/** {@link parsePullRequestEvent} over the runner's event file; undefined when unreadable. */
export function readPullRequestEvent(
  env: NodeJS.ProcessEnv = liveEnv(),
): ParsedPullRequestEvent | undefined {
  if (env.GITHUB_EVENT_NAME !== "pull_request" || !env.GITHUB_EVENT_PATH) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf-8"));
  } catch {
    return undefined;
  }
  return parsePullRequestEvent(env.GITHUB_EVENT_NAME, raw);
}
