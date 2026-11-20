import { log } from "#app/utils/cli";

/**
 * Whether the checked-out Terraform may be executed.
 *
 * `terraform init`, `validate`, `plan` and `show` are plugin loaders: `validate`
 * starts every provider binary the tree's `required_providers` names, and `plan`
 * evaluates `data "external"`, which runs any program. On a tree an outsider
 * wrote (a fork's pull request) that is code execution as the runner user, with
 * the job's environment one `/proc/<pid>/environ` read away. So when the tree is
 * untrusted only the static scanners read it, and the tools that would execute
 * it report "not run" — never a pass.
 *
 * Process-wide on purpose: one run is one process, the scanners take only a
 * directory, and a tree that was untrusted once stays untrusted (a later
 * `checkout_pr` of a same-repo PR does not scrub what a fork left on disk).
 */
let untrustedReason: string | undefined;

/** Record that this run's tree came from somewhere that must not be executed. */
export function markTreeUntrusted(reason: string): void {
  if (untrustedReason !== undefined) return;
  untrustedReason = reason;
  log.warning(
    `» ${reason} — terraform init/validate/plan will not run on it; static scanners only`,
  );
}

/** Why the tree must not be executed, or undefined when it may be. */
export function untrustedTreeReason(): string | undefined {
  return untrustedReason;
}

/** test seam — forget the trust decision. */
export function resetTreeTrust(): void {
  untrustedReason = undefined;
}

/** `author_association` values whose comment may start a run that executes the tree. */
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** repository permissions (a dispatched event's `authorPermission`) that may start a run that executes the tree. */
const TRUSTED_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/**
 * The reason a run's own event makes its tree untrusted, if it does: a pull
 * request from another repository, or a comment from someone with no write
 * relationship to the repository. Pure.
 */
export function untrustedEventReason(input: {
  pullRequest?: { fork: boolean; number: number } | undefined;
  prComment?: { association: string; author: string } | undefined;
  /** a dispatched event: Cloud states the triggerer's repository permission, when it knows it */
  event?: { authorPermission?: string | undefined } | undefined;
  triggerer?: string | undefined;
}): string | undefined {
  if (input.pullRequest?.fork) {
    return `pull request #${input.pullRequest.number} comes from a fork`;
  }
  if (input.prComment && !TRUSTED_ASSOCIATIONS.has(input.prComment.association)) {
    // fail closed on purpose: a bot or app that comments a command has association NONE too,
    // and gets static scanners only. Trusting it would trust whatever text it relays.
    return `the triggering comment is from ${input.prComment.author}, who is not a collaborator (association ${input.prComment.association}; bots and apps count as non-collaborators)`;
  }
  // a dispatched run carries no comment association, only the triggerer's permission: a
  // stated permission below write is the same outsider the comment check above refuses.
  // An absent permission (a schedule, an older sender) says nothing, so it is not refused.
  const permission = input.event?.authorPermission;
  if (permission !== undefined && !TRUSTED_PERMISSIONS.has(permission)) {
    return `the dispatched event was triggered by ${input.triggerer ?? "a user"} with ${permission} permission, not write access`;
  }
  return undefined;
}

/**
 * Terraform subcommands that never load a provider or evaluate configuration:
 * formatting is a pure parse, and the version probe reads no tree at all. Every
 * other subcommand is refused on an untrusted tree — an allow-list, so a
 * subcommand added later is refused until someone decides it is safe.
 */
const STATIC_SUBCOMMANDS = new Set(["fmt", "version", "-version", "-help", "--help"]);

/** True when `args` (a terraform/tofu argv) would execute the tree's providers or data sources. */
export function executesTree(args: readonly string[]): boolean {
  const sub = args.find((a) => !a.startsWith("-")) ?? args[0];
  return sub === undefined || !STATIC_SUBCOMMANDS.has(sub);
}

/**
 * The sentence every "not run" outcome carries, so a reader of the job log, the
 * tool result or the summary sees the same words and cannot take absence for success.
 */
export function notRunReason(what: string, why = untrustedReason): string {
  return `not run: ${what} executes provider plugins from the checked-out code, which is untrusted (${
    why ?? "unknown origin"
  }). Only static scanners ran; this is neither a pass nor a failure.`;
}
