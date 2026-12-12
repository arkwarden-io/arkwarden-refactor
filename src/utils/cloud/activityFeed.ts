import { errorMessage } from "@arkwarden/core/errors";
import { log } from "#app/utils/cli";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { githubContext } from "#app/utils/env";
import { redactSecrets } from "#app/utils/redact";

/**
 * ACT-1 — the engine→Cloud live activity feed.
 *
 * Until this existed, a run was invisible to the dashboard until it ENDED: the
 * only engine→Cloud write was the terminal report. Someone watching a fifteen-
 * minute remediation saw nothing, then everything. This streams the lifecycle
 * arc — planning → progress → completed — as it happens.
 *
 * THREE RULES, all of them about not harming the run:
 *
 * 1. **Fire-and-forget, except the terminal event.** No progress line is awaited by
 *    the caller and no failure propagates. The terminal event alone is awaited (briefly,
 *    see {@link emitTerminalActivity}), because whether it arrived decides whether the
 *    post hook closes the trail instead. A progress line is a VIEW of the run; the report is the
 *    record. A feed that could fail a customer's CI would be a downgrade over
 *    having no feed at all.
 * 2. **Bounded.** At most {@link MAX_EVENTS} events per run reach the wire, the last slot
 *    reserved for the terminal event. A
 *    pathological agent loop calling `report_progress` in a cycle must not turn
 *    into unbounded rows in someone's database, and the cap is here rather than
 *    only server-side so the engine does not even generate the traffic.
 * 3. **Ordered by SEQUENCE, not arrival.** Each event carries a monotonic `seq`
 *    stamped at emit time. These are concurrent un-awaited POSTs, so two can
 *    land out of order; the surface sorts by `seq`, and the Cloud's uniqueness
 *    key is `(org, run, seq)` so a retry cannot duplicate a line.
 *
 * The feed is keyed on the CI run id (`GITHUB_RUN_ID`), NOT on a Cloud run row —
 * that row is only created when the run reports, which is after all of this has
 * happened. Keying on the CI id is what lets the trail exist during the run, and
 * survive a run that never reports at all.
 */

/** Coarse lifecycle stage. Hand-synced with the Cloud's `run_activity_phase`
 *  enum and `runActivitySchema` (arkwarden-cloud `src/domain/wire/schemas.ts`). */
export type ActivityPhase = "queued" | "planning" | "progress" | "completed" | "failed";

/** The per-run cap. Generous for a real run (a chatty remediation emits a dozen
 *  or so) and hard enough to bound a loop. */
export const MAX_EVENTS = 200;

/** Longest a single message may be — matches the wire schema's cap, applied here
 *  so an over-long line is TRUNCATED rather than rejected wholesale by the
 *  route. Losing the tail of one narration beats losing the event. */
const MAX_MESSAGE = 2000;

/** A short timeout: this is background chatter, and a slow Cloud must never hold
 *  a run's event loop open at the end of a run. */
const TIMEOUT_MS = 5_000;

export interface ActivityFeedTarget {
  /** the org JWT the rest of the run authenticates with. */
  apiToken: string | null | undefined;
  repo: { owner: string; name: string };
}

interface FeedState {
  seq: number;
  /** true once the cap is hit — logged once, then silent. */
  capped: boolean;
}

const state: FeedState = { seq: 0, capped: false };

/** Reset the per-run counter. Exported for tests; a real run is one process. */
export function resetActivityFeed(): void {
  state.seq = 0;
  state.capped = false;
}

/**
 * The CI run id this feed is keyed on. Absent outside GitHub Actions (a local
 * CLI run), in which case the feed is silently inert — there is no run for a
 * dashboard to show, so there is nothing to stream.
 */
export function activityRunId(): string | null {
  return githubContext().runId ?? null;
}

/**
 * Emit one activity event. Never throws, never awaits, never fails the run.
 *
 * Returns the `seq` assigned (or null when the event was not emitted at all) so
 * a caller can assert on ordering in tests without reaching into the transport.
 */
export function emitActivity(
  target: ActivityFeedTarget,
  event: { phase: ActivityPhase; message: string },
): number | null {
  const prepared = prepareEvent(target, event);
  if (!prepared) return null;
  void post(target, prepared.body).catch((error: unknown) => {
    // Debug, not warn: a dropped progress line is not a problem the operator can
    // or should act on, and a warning per event would drown the log it decorates.
    log.debug(`» activity feed post failed (ignored): ${errorMessage(error)}`);
  });
  return prepared.seq;
}

/**
 * Emit the run's terminal (`completed` / `failed`) event and wait for it. Unlike every other
 * event, its delivery decides something: the post hook stands down only when the engine closed
 * its own trail, so a POST that was merely attempted must not count. One retry at the same
 * `seq` (the Cloud ignores a duplicate), then true only on an accepted response. Never throws.
 */
export async function emitTerminalActivity(
  target: ActivityFeedTarget,
  event: { phase: "completed" | "failed"; message: string },
): Promise<boolean> {
  const prepared = prepareEvent(target, event);
  if (!prepared) return false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await post(target, prepared.body);
      if (res.ok) return true;
      log.debug(`» terminal activity event got HTTP ${res.status} (attempt ${attempt}/2)`);
    } catch (error) {
      log.debug(`» terminal activity event failed (attempt ${attempt}/2): ${errorMessage(error)}`);
    }
  }
  return false;
}

function post(target: ActivityFeedTarget, body: unknown): Promise<Response> {
  return cloudRequest({
    path: `/api/repo/${target.repo.owner}/${target.repo.name}/activity`,
    method: "POST",
    credential: target.apiToken ?? undefined,
    json: body,
    timeoutMs: TIMEOUT_MS,
  });
}

/** The event's seq and wire body, or null when it is not to be sent at all. */
function prepareEvent(
  target: ActivityFeedTarget,
  event: { phase: ActivityPhase; message: string },
): { seq: number; body: unknown } | null {
  const externalRunId = activityRunId();
  if (!externalRunId || !target.apiToken) return null;
  // The last slot belongs to the terminal event: a run that spent the cap on progress lines
  // must still close its own trail, or the dashboard shows it running until the staleness cutoff.
  const terminal = event.phase === "completed" || event.phase === "failed";
  if (state.seq >= (terminal ? MAX_EVENTS : MAX_EVENTS - 1)) {
    if (!state.capped) {
      state.capped = true;
      log.debug(`» activity feed capped at ${MAX_EVENTS} events for this run`);
    }
    return null;
  }
  const seq = state.seq++;
  const body = {
    external_run_id: externalRunId,
    events: [
      {
        seq,
        phase: event.phase,
        // redacted before it is cut, so a secret straddling the cap is not left half-visible;
        // a failure line carries the agent's own error text, which can echo tool output
        message: redactSecrets(event.message).slice(0, MAX_MESSAGE),
        occurred_at: new Date().toISOString(),
      },
    ],
  };
  return { seq, body };
}
