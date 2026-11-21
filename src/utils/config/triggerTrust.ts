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

export type TriggererInput = {
  prComment?: { association: string; author: string } | undefined;
  /** a dispatched event: Cloud states the triggerer's repository permission, when it knows it */
  event?: { authorPermission?: string | undefined } | undefined;
  triggerer?: string | undefined;
};

/**
 * The reason the run's triggerer is known to be below write access, or undefined
 * when they are not, or when nothing says either way (a schedule, an older sender,
 * a native pull_request event): an absent statement is not a refusal.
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
  return undefined;
}
