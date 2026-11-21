import { readFileSync } from "node:fs";
import { liveEnv } from "#app/utils/processEnv";

/** A comment on a pull request's conversation that started this run. */
export interface PrCommentRunContext {
  /** the pull request the comment is on */
  number: number;
  commentId: number;
  body: string;
  author: string;
  /** GitHub's `author_association`: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, … */
  association: string;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;

/**
 * The comment behind a workflow triggered by a new comment on a pull request
 * (`issue_comment` / `created` on an issue that is a PR). Comments on plain
 * issues, and edits or deletions, are not read.
 */
export function parsePrCommentEvent(
  eventName: string | undefined,
  raw: unknown,
): PrCommentRunContext | undefined {
  if (eventName !== "issue_comment") return undefined;
  const root = obj(raw);
  const issue = obj(root?.issue);
  const comment = obj(root?.comment);
  if (root?.action !== "created" || !issue || !comment || !obj(issue.pull_request)) {
    return undefined;
  }
  const number = issue.number;
  const commentId = comment.id;
  const author = obj(comment.user)?.login;
  if (
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number <= 0 ||
    typeof commentId !== "number" ||
    typeof author !== "string"
  ) {
    return undefined;
  }
  return {
    number,
    commentId,
    body: typeof comment.body === "string" ? comment.body : "",
    author,
    association:
      typeof comment.author_association === "string" ? comment.author_association : "NONE",
  };
}

/** {@link parsePrCommentEvent} over the runner's event file; undefined when unreadable. */
export function readPrCommentEvent(
  env: NodeJS.ProcessEnv = liveEnv(),
): PrCommentRunContext | undefined {
  if (env.GITHUB_EVENT_NAME !== "issue_comment" || !env.GITHUB_EVENT_PATH) return undefined;
  try {
    return parsePrCommentEvent(
      env.GITHUB_EVENT_NAME,
      JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf-8")),
    );
  } catch {
    return undefined;
  }
}
