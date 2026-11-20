import { untrustedTreeReason } from "#app/mcp/terraform/treeTrust";

/**
 * Thrown when a command is about to start on a tree that has become untrusted since the
 * install was planned (a fork's pull request was checked out meanwhile). The prep phase
 * reports it as "not run", which is neither a pass nor a failure.
 */
export class InstallNotRunError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
    this.name = "InstallNotRunError";
  }
}

/**
 * The trust check, made again at the moment a command would start: the plan is made once,
 * but `checkout_pr` can mark the tree untrusted and check out a fork's code while an install
 * is still going. Every command that starts as part of an install goes through here.
 */
export function assertTreeStillTrusted(): void {
  const untrusted = untrustedTreeReason();
  if (untrusted !== undefined) {
    throw new InstallNotRunError(
      `the checked-out tree became untrusted (${untrusted}) before this install command started, and installing its dependencies runs the repository's own code`,
    );
  }
}
