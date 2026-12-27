/**
 * The waits between attempts at a request a run cannot start properly without: its GitHub token,
 * its organisation's settings, its managed model. A GitHub or Cloud outage lasts minutes, not
 * seconds, so these wait out about three. `retry` adds up to half of each wait again.
 *
 * Only for the start of a run. Mid-run, a tool call is waiting on the answer.
 */
export const STARTUP_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 5_000, 15_000, 30_000, 45_000, 45_000,
];
