/**
 * Who started the run, and whether they may change the repository.
 *
 * A run started by someone without write access is steered by text that person
 * controls (a comment, an issue, a pull request). It may read and report, but
 * what it holds must not be able to write: no push, no `workflows` permission on
 * the git token, nothing saved to the repo's learnings. Pure, so the same
 * judgement serves the token request, the payload and the tree-trust check.
 */

/** `author_association` values whose comment may start a run that writes or executes the tree. */
const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** repository permissions (a dispatched event's `authorPermission`) that count as write access. */
const TRUSTED_PERMISSIONS: ReadonlySet<string> = new Set(["admin", "maintain", "write"]);

/**
 * The workflow events that carry no text an outsider controls and are started by someone
 * the workflow chose: a schedule, a push, a manual dispatch, a dispatch from the Cloud (or
 * any API caller with a write token) and a merge queue. Every other event is steered by
 * somebody else's text or action (a comment, an issue, a review, a pull request, a release,
 * a wiki edit, a check or another workflow's run), so it is restricted unless the event
 * itself says its author is a collaborator. An allow-list, so an event GitHub adds later
 * is restricted until someone decides it is safe.
 */
const NO_OUTSIDE_TEXT_EVENTS: ReadonlySet<string> = new Set([
  "schedule",
  "push",
  "workflow_dispatch",
  "repository_dispatch",
  "merge_group",
]);

/** The workflow event that started the run, and who wrote the text behind it, when it says. */
export type TriggerText = {
  /** `GITHUB_EVENT_NAME` */
  eventName: string;
  /** GitHub's `author_association` of the text's author; absent when the event does not carry it */
  association?: string | undefined;
  author?: string | undefined;
};

export type TriggererInput = {
  prComment?: { association: string; author: string } | undefined;
  /** a dispatched event: Cloud states the triggerer's repository permission, when it knows it */
  event?: { authorPermission?: string | undefined } | undefined;
  triggerer?: string | undefined;
  /** the workflow's own event, read from the runner's event file */
  trigger?: TriggerText | undefined;
};

/**
 * Is the workflow event `name` one that may be steered by somebody outside the repository
 * (every event not on the allow-list)? An event with no name is not a workflow event at all
 * (a local run), and is not.
 */
export function isOutsiderSteerableEvent(name: string | undefined): boolean {
  return name !== undefined && !NO_OUTSIDE_TEXT_EVENTS.has(name);
}

/**
 * The reason the run's triggerer is known to be below write access, or undefined
 * when they are not, or when the event is one with no outside-controlled text and
 * nothing says either way (a schedule, a push, a dispatch, a merge queue): an absent
 * statement is not a refusal there.
 *
 * On every other event the default is the other way round. It is trusted only on
 * positive evidence: its author's association (a collaborator's), or a dispatched write
 * permission. An association that is absent or unknown, an event name nobody listed and an
 * event file that could not be read all count as a non-collaborator, as the shell's own
 * clamp already does.
 */
export function triggererBelowWriteReason(input: TriggererInput): string | undefined {
  if (input.prComment && !TRUSTED_ASSOCIATIONS.has(input.prComment.association)) {
    // fail closed on purpose: a bot or app that comments a command has association NONE too,
    // and gets no write reach. Trusting it would trust whatever text it relays.
    return `the triggering comment is from ${input.prComment.author}, who is not a collaborator (association ${input.prComment.association}; bots and apps count as non-collaborators)`;
  }
  const permission = input.event?.authorPermission;
  if (permission !== undefined && !TRUSTED_PERMISSIONS.has(permission)) {
    return `the dispatched event was triggered by ${input.triggerer ?? "a user"} with ${permission} permission, not write access`;
  }
  const trigger = input.trigger;
  if (trigger && isOutsiderSteerableEvent(trigger.eventName)) {
    if (permission !== undefined || input.prComment) return undefined;
    const author = trigger.author ?? input.triggerer ?? "an unknown author";
    if (trigger.association === undefined) {
      return `the ${trigger.eventName} event does not say whether ${author} is a collaborator (bots and apps count as non-collaborators)`;
    }
    if (!TRUSTED_ASSOCIATIONS.has(trigger.association)) {
      return `the ${trigger.eventName} event is from ${author}, who is not a collaborator (association ${trigger.association}; bots and apps count as non-collaborators)`;
    }
  }
  return undefined;
}
