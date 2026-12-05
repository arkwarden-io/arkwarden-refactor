/**
 * Who started the run, and whether they may change the repository.
 *
 * A run started by someone without write access is steered by text that person
 * controls (a comment, an issue, a pull request). It may read and report, but
 * what it holds must not be able to write: no push, no `workflows` permission on
 * the git token, nothing saved to the repo's learnings. Pure, so the same
 * judgement serves the token request, the payload and the tree-trust check.
 */

/**
 * The `author_association` that is itself write access: the owner of the repository (or of
 * the organisation that owns it). MEMBER and COLLABORATOR are not: GitHub gives MEMBER to
 * every member of the owning organisation, including one whose only access is the
 * organisation's base permission of read, and COLLABORATOR to anyone invited, triage and read
 * roles included. Those two count only once {@link TriggererInput.collaboratorPermission}
 * confirms write access.
 */
const WRITE_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER"]);

/** `author_association` values that say the author is on the repository's side, but not at what level. */
const PERMISSION_CHECKED_ASSOCIATIONS: ReadonlySet<string> = new Set(["MEMBER", "COLLABORATOR"]);

/** Whether an association's holder must have the repository permission looked up before they are trusted. */
export function needsPermissionLookup(association: string | undefined): boolean {
  return association !== undefined && PERMISSION_CHECKED_ASSOCIATIONS.has(association);
}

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
  /** the pull request the event is about, when it is about one (see `parseTriggerText`) */
  pullNumber?: number | undefined;
};

export type TriggererInput = {
  prComment?: { association: string; author: string } | undefined;
  /** a dispatched event: Cloud states the triggerer's repository permission, when it knows it */
  event?: { authorPermission?: string | undefined } | undefined;
  triggerer?: string | undefined;
  /** the workflow's own event, read from the runner's event file */
  trigger?: TriggerText | undefined;
  /**
   * the repository permission GitHub's API reports for the author of the comment or change
   * behind the run (admin, maintain, write, triage, read, none), looked up when their
   * association is MEMBER or COLLABORATOR. Absent when no lookup was made or it failed, which
   * leaves those two associations untrusted.
   */
  collaboratorPermission?: string | undefined;
};

/**
 * Why an author with `association` is not known to have write access, or undefined when they
 * are. OWNER is; MEMBER and COLLABORATOR are when `permission` says so; anything else is not.
 */
function associationBelowWrite(
  association: string,
  permission: string | undefined,
): string | undefined {
  if (WRITE_ASSOCIATIONS.has(association)) return undefined;
  if (!PERMISSION_CHECKED_ASSOCIATIONS.has(association)) {
    return `association ${association}; bots and apps count as non-collaborators`;
  }
  if (permission === undefined) {
    return `association ${association}, whose write access could not be confirmed`;
  }
  return TRUSTED_PERMISSIONS.has(permission)
    ? undefined
    : `association ${association}, with ${permission} permission`;
}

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
  if (input.prComment) {
    // fail closed on purpose: a bot or app that comments a command has association NONE too,
    // and gets no write reach. Trusting it would trust whatever text it relays.
    const why = associationBelowWrite(input.prComment.association, input.collaboratorPermission);
    if (why) {
      return `the triggering comment is from ${input.prComment.author}, who is not a collaborator (${why})`;
    }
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
    const why = associationBelowWrite(trigger.association, input.collaboratorPermission);
    if (why) {
      return `the ${trigger.eventName} event is from ${author}, who is not a collaborator (${why})`;
    }
  }
  return undefined;
}

/**
 * Mark the run as one that read outsider text when its trigger is itself text from
 * somebody below write access (a comment, an issue, a pull request, a review). The
 * run's task and event instructions carry that text before any read tool runs, so
 * waiting for a read tool to mark the run would leave the one case that needs the mark
 * unmarked: from here the GitHub-writing tools and learnings refuse for the whole run,
 * as they do after any read of outsider text (see `mcp/outsiderText.ts`). It keeps an
 * earlier reason, and does nothing for a trusted trigger.
 */
export function markRunStartedByOutsider(
  toolState: { untrustedTextReason?: string | undefined },
  input: TriggererInput,
): void {
  if (toolState.untrustedTextReason !== undefined) return;
  const why = triggererBelowWriteReason(input);
  if (why) {
    toolState.untrustedTextReason = `this run was started by text from someone without write access to the repository (${why})`;
  }
}
