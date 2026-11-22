import { readFileSync } from "node:fs";
import { isOutsiderSteerableEvent, type TriggerText } from "#app/utils/config/triggerTrust";
import { liveEnv } from "#app/utils/processEnv";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;

/** the object in an event payload that holds the text steering the run, with its author. */
type Carrier = (raw: Json | undefined) => Json | undefined;
const at =
  (key: string): Carrier =>
  (raw) =>
    obj(raw?.[key]);

/**
 * Where each event keeps the author of the text (or change) that started it: the field
 * with `author_association` and `user`. An event not listed has no known carrier, so its
 * association is unknown and the run is treated as an outsider's.
 */
const CARRIERS: Readonly<Record<string, Carrier>> = {
  issue_comment: at("comment"),
  issues: at("issue"),
  discussion: at("discussion"),
  discussion_comment: at("comment"),
  pull_request_review: at("review"),
  pull_request_review_comment: at("comment"),
  commit_comment: at("comment"),
  pull_request: at("pull_request"),
  pull_request_target: at("pull_request"),
  pull_request_review_thread: (raw) => {
    const comments = obj(raw?.thread)?.comments;
    return Array.isArray(comments) ? obj(comments[0]) : undefined;
  },
};

/**
 * Who wrote the text behind a workflow, or opened the change, that started it, from the
 * event payload: GitHub's `author_association` of that author. The event name alone is
 * returned when the payload does not say (an event with no known carrier, a shape this does
 * not know, an unreadable file), which the trust check treats as "not a collaborator".
 * `undefined` for an event with no outside-controlled text (a schedule, a push, a dispatch,
 * a merge queue) and for no event at all.
 */
export function parseTriggerText(
  eventName: string | undefined,
  raw: unknown,
): TriggerText | undefined {
  if (eventName === undefined || !isOutsiderSteerableEvent(eventName)) return undefined;
  const text = CARRIERS[eventName]?.(obj(raw));
  const association = text?.author_association;
  const author = obj(text?.user)?.login;
  return {
    eventName,
    ...(typeof association === "string" && association !== "" ? { association } : {}),
    ...(typeof author === "string" ? { author } : {}),
  };
}

/** {@link parseTriggerText} over the runner's event file. */
export function readTriggerText(env: NodeJS.ProcessEnv = liveEnv()): TriggerText | undefined {
  const eventName = env.GITHUB_EVENT_NAME?.trim() || undefined;
  if (eventName === undefined || !isOutsiderSteerableEvent(eventName)) return undefined;
  const path = env.GITHUB_EVENT_PATH;
  if (!path) return { eventName };
  try {
    return parseTriggerText(eventName, JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    return { eventName };
  }
}
