// The GitHub Actions `post:` hook's third job: revoke the run token Cloud minted for
// this run, so a copy that leaked (a log, a state file the agent could read) stops
// working the moment the job ends instead of when its two-hour lifetime runs out.
//
// The contract with Cloud: `POST /api/runtime/run-token/revoke`, authenticated with
// the run's own bearer, no body. Cloud revokes every token it minted with that
// token's `run_id`. A 404 means the Cloud has no such route yet or the token is
// already gone; both leave nothing for the engine to do, so it logs and carries on.
//
// BEST-EFFORT, LIKE EVERY OTHER POST-HOOK JOB: nothing here throws, and a failed
// revoke leaves the token's own expiry to do the older, coarser job.
//
// STDLIB-ONLY. This runs from the checked-out action with no `node_modules` (see
// `entryPost.stdlibOnly.test.ts`).

import { cloudFetch, DEFAULT_CLOUD_TIMEOUT_MS } from "#app/utils/cloud/cloudFetchCore";
import { TERMINAL_STATE_KEY } from "#app/utils/cloud/runTerminalStatus";
import * as core from "#app/utils/github/ghaCore";

export const RUN_TOKEN_REVOKE_PATH = "/api/runtime/run-token/revoke";

export type RunTokenRevokeOutcome =
  | "no-state"
  | "malformed-state"
  | "not-a-run-token"
  | "revoked"
  | "not-found"
  | "rejected"
  | "request-failed";

/**
 * Revoke this run's Cloud token.
 *
 * Runs AFTER the terminal-status hook, which authenticates with the same token to
 * close the activity trail. Only a token the Cloud minted for this run is revoked:
 * an org `api_token` the workflow supplied is the customer's and is left alone.
 */
export async function revokeRunToken(): Promise<RunTokenRevokeOutcome> {
  const raw = core.getState(TERMINAL_STATE_KEY);
  if (!raw) return "no-state";

  let state: { apiToken?: unknown; runToken?: unknown };
  try {
    state = JSON.parse(raw) as typeof state;
  } catch (err) {
    core.warning(`run-token revoke: malformed state — ${err}`);
    return "malformed-state";
  }
  if (state.runToken !== true || typeof state.apiToken !== "string" || !state.apiToken) {
    return "not-a-run-token";
  }

  try {
    const response = await cloudFetch({
      path: RUN_TOKEN_REVOKE_PATH,
      method: "POST",
      headers: { authorization: `Bearer ${state.apiToken}` },
      signal: AbortSignal.timeout(DEFAULT_CLOUD_TIMEOUT_MS),
    });
    if (response.ok) {
      core.info("» revoked this run's Cloud token");
      return "revoked";
    }
    if (response.status === 404) {
      core.info(
        "» run-token revoke: Cloud answered 404 (no such route, or the token is already gone); continuing",
      );
      return "not-found";
    }
    core.warning(`run-token revoke: rejected (${response.status})`);
    return "rejected";
  } catch (err) {
    core.warning(`run-token revoke: request failed — ${err}`);
    return "request-failed";
  }
}
