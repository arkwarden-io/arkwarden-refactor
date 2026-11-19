// The GitHub Actions `post:` hook's other job: close the live activity trail for
// a run that never closed it itself.
//
// WHY THIS EXISTS. The engine emits a terminal `completed`/`failed` activity event
// on both of its own exit paths, so an ordinary run — success or error — ends with
// a trail that says so. What neither path covers is a run that does not reach
// them: a cancelled job, a step timeout, an OOM-killed runner, a force-cancelled
// workflow. Those die between events, and the dashboard is left showing a run
// mid-progress. That reads as "still going", which is the more misleading of the
// two possible wrong answers — the run is not slow, it is over.
//
// The recovery that existed for this was the Cloud's read-time staleness cutoff:
// the panel gives up after ten minutes, and a pre-PR remediation is rendered
// `timed_out` after ninety. Both are guesses about a fact the runner knew for
// certain. This turns the guess into a report.
//
// BEST-EFFORT, LIKE EVERY OTHER POST-HOOK JOB. The job has already reported its
// result to GitHub by the time this runs; nothing here throws, and a failure to
// close the trail simply leaves the pre-existing staleness cutoff to do its older,
// coarser job.
//
// STDLIB-ONLY. This runs from the checked-out action with no `node_modules` (see
// `entryPost.stdlibOnly.test.ts`), so it posts through `cloudFetchCore` rather
// than the `apiFetch`/`cloudClient` wrappers the main runtime uses.

import { cloudFetch, DEFAULT_CLOUD_TIMEOUT_MS } from "#app/utils/cloud/cloudFetchCore";
import * as core from "#app/utils/github/ghaCore";

/** The state key the main step writes so this hook knows where to report. */
export const TERMINAL_STATE_KEY = "run_terminal";
/** The state key the main step sets once it has emitted its OWN terminal event. */
export const TERMINAL_DONE_KEY = "run_terminal_done";

/**
 * The `seq` this event is emitted at.
 *
 * Deliberately one past the in-run feed's own cap (`MAX_EVENTS`), which is the
 * only value the running engine can never assign. The Cloud's uniqueness key is
 * `(org, run, seq)` with duplicates ignored, so a colliding seq would be dropped
 * SILENTLY — exactly the failure this event exists to prevent. Being the highest
 * seq also sorts it last, which is where a terminal line belongs.
 */
export const TERMINAL_SEQ = 201;

/** What the main step stashes for the hook. Written early, so it is present even
 *  when the run dies long before it would have finished. */
type RunTerminalState = {
  apiToken: string;
  owner: string;
  name: string;
  externalRunId: string;
  /** true when `apiToken` is the run token Cloud minted for this run, so the post
   *  hook may revoke it. Absent for an org `api_token` the workflow supplied: that
   *  one belongs to the customer and outlives the run. */
  runToken?: boolean;
};

/**
 * Stash what the hook needs, from the main step.
 *
 * Deliberately tolerant: a run with no Cloud credential or outside GitHub Actions
 * has no trail to close, so it writes nothing rather than half a state the hook
 * would have to reject later.
 */
export function saveRunTerminalState(input: {
  apiToken: string | null | undefined;
  repo: { owner: string; name: string };
}): void {
  const externalRunId = process.env.GITHUB_RUN_ID;
  if (!input.apiToken || !externalRunId) return;
  const state: RunTerminalState = {
    apiToken: input.apiToken,
    owner: input.repo.owner,
    name: input.repo.name,
    externalRunId,
    // run-context echoes an org token back as `apiToken`; only a token that differs
    // from the `api_token` input was minted for this run.
    ...(input.apiToken !== (process.env.INPUT_API_TOKEN ?? "") ? { runToken: true } : {}),
  };
  core.saveState(TERMINAL_STATE_KEY, JSON.stringify(state));
}

/**
 * Record that the main step closed the trail itself, so the hook stands down.
 *
 * Called on BOTH of the engine's terminal paths — success and handled error —
 * because both already emit their own terminal event. Anything that does not
 * reach one of them is, by definition, the case the hook is for.
 */
export function markRunTerminalReported(): void {
  core.saveState(TERMINAL_DONE_KEY, "1");
}

export type TerminalStatusOutcome =
  | "no-state"
  | "malformed-state"
  | "incomplete-state"
  | "already-closed"
  | "closed"
  | "rejected"
  | "request-failed";

/**
 * Close the activity trail if the main step did not.
 *
 * Returns the outcome rather than only logging it, for the same reason
 * `runCodexWriteback` does: a best-effort path that cannot fail the build is a
 * path whose bugs are otherwise silent, and the return value gives the behaviour
 * a surface a test can hold.
 */
export async function reportTerminalStatus(): Promise<TerminalStatusOutcome> {
  // The main step reached one of its own terminal events, so the trail is already
  // closed and honest. Nothing to do — and NOT reporting here is the common case.
  if (core.getState(TERMINAL_DONE_KEY)) return "already-closed";

  const raw = core.getState(TERMINAL_STATE_KEY);
  if (!raw) return "no-state";

  let state: RunTerminalState;
  try {
    state = JSON.parse(raw) as RunTerminalState;
  } catch (err) {
    core.warning(`terminal post-hook: malformed state — ${err}`);
    return "malformed-state";
  }
  if (!state.apiToken || !state.owner || !state.name || !state.externalRunId) {
    return "incomplete-state";
  }

  // The runner knows how the job ended and the engine did not get to say, so the
  // message names the fact rather than guessing at a cause: any of cancellation,
  // timeout or a killed runner lands here, and claiming one specifically would be
  // wrong most of the time.
  const body = {
    external_run_id: state.externalRunId,
    events: [
      {
        seq: TERMINAL_SEQ,
        phase: "failed" as const,
        message:
          "Run ended without completing — the job was cancelled, timed out, or the runner stopped.",
        occurred_at: new Date().toISOString(),
      },
    ],
  };

  try {
    const response = await cloudFetch({
      path: `/api/repo/${state.owner}/${state.name}/activity`,
      method: "POST",
      headers: {
        authorization: `Bearer ${state.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DEFAULT_CLOUD_TIMEOUT_MS),
    });
    if (!response.ok) {
      core.warning(`terminal post-hook: rejected (${response.status})`);
      return "rejected";
    }
    core.info("» closed the run's activity trail (the job ended without finishing)");
    return "closed";
  } catch (err) {
    core.warning(`terminal post-hook: request failed — ${err}`);
    return "request-failed";
  }
}
