import { resolveTimeoutMs, TIMEOUT_DISABLED } from "@infraweaver-io/core/time";
import { log } from "#app/utils/cli";

/** The 1h default when no `--timeout` flag was given, or the one given is unusable. */
export const DEFAULT_AGENT_TIMEOUT_MS = 3_600_000;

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
}): Promise<T> {
  const { agentPromise, activityTimeout, timeout } = params;

  // See the block comment above — this is the stranded-agent guard, not a
  // swallowed error. The race below still observes the same rejection.
  agentPromise.catch(() => {});

  // `--notimeout`: the activity watchdog is the only bound left. That is
  // deliberate — a run measured in days is a legitimate ask, a run producing no
  // output for an hour is not.
  if (timeout === TIMEOUT_DISABLED) {
    return await Promise.race([agentPromise, activityTimeout.promise]);
  }

  // resolveTimeoutMs rejects unparseable / zero / setTimeout-overflow inputs, so
  // a bad string cannot silently resolve to an INSTANT timeout — which would
  // present as "the agent died immediately" with no clue that the flag was the
  // cause. Fall back to the 1h default with a warning; users who want runtime
  // measured in weeks should use --notimeout.
  const usable = resolveTimeoutMs(timeout);
  if (timeout && usable === null) {
    log.warning(`invalid timeout "${timeout}" (use --notimeout to disable), using 1h`);
  }
  const timeoutMs = usable ?? DEFAULT_AGENT_TIMEOUT_MS;
  const actualTimeout = usable !== null ? timeout : "1h";

  let timeoutId: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`agent run timed out after ${actualTimeout}`));
    }, timeoutMs);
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
