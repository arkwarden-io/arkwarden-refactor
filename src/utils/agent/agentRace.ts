import { resolveTimeoutMs, TIMEOUT_DISABLED } from "@arkwarden/core/time";
import { log } from "#app/utils/cli";
import { JOB_DEADLINE_ERROR_PREFIX } from "#app/utils/run/jobDeadline";

/** The 1h default when no `--timeout` flag was given, or the one given is unusable. */
const DEFAULT_AGENT_TIMEOUT_MS = 3_600_000;

/** The longest delay `setTimeout` takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * How long the run may go on before the race stops it: the run timer or the job's deadline,
 * whichever is shorter, `Infinity` when neither applies. Mirrors the choice `raceAgentRun`
 * makes, so a harness can plan its waits against the same end.
 */
export function runBudgetMs(
  timeout: string | undefined,
  jobDeadline: { remainingMs: number } | undefined,
): number {
  const timerMs =
    timeout === TIMEOUT_DISABLED
      ? Infinity
      : (resolveTimeoutMs(timeout) ?? DEFAULT_AGENT_TIMEOUT_MS);
  return Math.min(timerMs, jobDeadline?.remainingMs ?? Infinity);
}

/** Just the piece of `ActivityTimeout` this race needs: the promise that rejects
 *  when the agent has produced no output for long enough. Narrowed so the race
 *  can be tested without constructing a real timer. */
export interface ActivityTimeoutRacer {
  readonly promise: Promise<never>;
}

/**
 * Race the agent against the two watchdogs, and return whichever settles first.
 *
 * Three promises, and every one of them needs a `catch` that looks redundant and
 * is not. When a timeout wins, the agent promise is stranded — it will still
 * reject later, and from Node 15 an unhandled rejection TERMINATES the process by
 * default. That would kill `main()` in the middle of its cleanup and lose the
 * error report, the usage summary and the persisted run artifacts, turning a
 * clean "agent timed out" into a run that vanishes. The catches observe those
 * rejections without consuming them: the race still sees the original promise.
 *
 * Extracted from `main()` because it is the densest logic in that function and
 * the only part of it whose correctness is a property of promise plumbing rather
 * than of run ordering — which makes it both the easiest to get wrong and the
 * easiest to test in isolation.
 */
export async function raceAgentRun<T>(params: {
  agentPromise: Promise<T>;
  activityTimeout: ActivityTimeoutRacer;
  /** The `--timeout=…` flag from the prompt, or `TIMEOUT_DISABLED` for `--notimeout`. */
  timeout: string | undefined;
  /**
   * How long the job lets the run go on (see `utils/run/jobDeadline`). Whichever of this and
   * the run timer is shorter ends the run; `--notimeout` lifts the run timer, never this.
   */
  jobDeadline?: { remainingMs: number; timeoutMinutes: number } | undefined;
}): Promise<T> {
  const { agentPromise, activityTimeout, timeout, jobDeadline } = params;

  // See the block comment above — this is the stranded-agent guard, not a
  // swallowed error. The race below still observes the same rejection.
  agentPromise.catch(() => {});

  // `--notimeout`: the activity watchdog is the only bound left. That is
  // deliberate — a run measured in days is a legitimate ask, a run producing no
  // output for an hour is not.
  const runTimerOff = timeout === TIMEOUT_DISABLED;

  // resolveTimeoutMs rejects unparseable / zero / setTimeout-overflow inputs, so
  // a bad string cannot silently resolve to an INSTANT timeout — which would
  // present as "the agent died immediately" with no clue that the flag was the
  // cause. Fall back to the 1h default with a warning; users who want runtime
  // measured in weeks should use --notimeout.
  const usable = runTimerOff ? null : resolveTimeoutMs(timeout);
  if (!runTimerOff && timeout && usable === null) {
    log.warning(`invalid timeout "${timeout}" (use --notimeout to disable), using 1h`);
  }
  const timeoutMs = runTimerOff ? Infinity : (usable ?? DEFAULT_AGENT_TIMEOUT_MS);
  const actualTimeout = usable !== null ? timeout : "1h";

  // the job's deadline binds only when it comes first: a run that would be stopped by its own
  // timer anyway keeps the message that names that timer
  const jobBinds = jobDeadline !== undefined && jobDeadline.remainingMs < timeoutMs;
  const stopAfterMs = jobBinds ? Math.min(jobDeadline.remainingMs, MAX_TIMER_MS) : timeoutMs;
  if (stopAfterMs === Infinity) {
    return await Promise.race([agentPromise, activityTimeout.promise]);
  }

  let timeoutId: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        new Error(
          jobBinds
            ? `${JOB_DEADLINE_ERROR_PREFIX} (${jobDeadline.timeoutMinutes}): GitHub cancels the job ` +
                "at that limit, so the run stopped with time left to report"
            : `agent run timed out after ${actualTimeout}`,
        ),
      );
    }, stopAfterMs);
  });
  timeoutPromise.catch(() => {}); // prevent unhandled rejection if the agent wins

  try {
    return await Promise.race([agentPromise, timeoutPromise, activityTimeout.promise]);
  } finally {
    // Always clear: a surviving timer keeps the event loop alive past the point
    // main() is ready to exit, and would fire its rejection into a process that
    // has already finished reporting.
    clearTimeout(timeoutId);
  }
}
