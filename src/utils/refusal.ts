/**
 * An error whose cause may be named in the info log of a run that counts its findings.
 *
 * `message` goes to the agent and can quote files and concern ids. `logReason` goes to a log
 * that may be public, so it is fixed text and counts only: never an id, a path or a branch name.
 */
export class RefusalError extends Error {
  readonly logReason: string;

  constructor(message: string, logReason: string) {
    super(message);
    this.name = "RefusalError";
    this.logReason = logReason;
  }
}

/** The label a guardrail puts right after `blocked`, such as `formatting guardrail`. */
const GUARDRAIL_LABEL = /^(?:push|pr|push\/pr) blocked \(([a-z][a-z: -]{0,60})\)/i;
/** The fixed start of a failed git command's error, before anything the remote said. */
const GIT_FAILURE = /^(git (?:push|fetch)) failed \(exit (\d+)\)/;

/** What the public log may say about `error`, or undefined when only its message says why. */
export function logReasonOf(error: unknown): string | undefined {
  if (error instanceof RefusalError) return error.logReason;
  if (!(error instanceof Error)) return undefined;
  const label = GUARDRAIL_LABEL.exec(error.message)?.[1];
  if (label) return `blocked by the ${label}`;
  const git = GIT_FAILURE.exec(error.message);
  return git ? `${git[1]} failed (exit ${git[2]})` : undefined;
}
