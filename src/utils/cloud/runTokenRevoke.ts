// The GitHub Actions `post:` hook's third job: revoke the run token Cloud minted for
// this run, so a copy that leaked (a log, a state file the agent could read) stops
// working the moment the job ends instead of when its two-hour lifetime runs out.
//
// The contract with Cloud: `POST /api/runtime/run-token/revoke`, authenticated with
// the job's own bearer, no body. Cloud revokes that one token and no other (a workflow
// run's sibling jobs each hold a token of their own, and each revokes it when it
// ends; a job never assumes another job's token dies with it) and answers 200
// `{revoked: n}`. It answers 404 for a bearer that
// is not a machine-minted run token (an org `api_token`, which stays valid) or is
// already revoked, and 401 on a second call with a bearer it has revoked. Those two
// leave nothing to do, so the hook logs and carries on. Whether the token came from
// this job's own OIDC exchange or from a separate identity job (passed as
// `api_token`), the Cloud decides, so the hook offers every bearer it holds.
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
  | "incomplete-state"
  | "revoked"
  | "not-found"
  | "already-revoked"
  | "rejected"
  | "request-failed";

/**
 * Revoke this job's own Cloud token.
 *
 * Runs AFTER the terminal-status hook, which authenticates with the same token to
 * close the activity trail. The Cloud revokes only a machine-minted run token, so
 * an org `api_token` the workflow supplied answers 404 and stays valid.
 */
export async function revokeRunToken(): Promise<RunTokenRevokeOutcome> {
  const raw = core.getState(TERMINAL_STATE_KEY);
  if (!raw) return "no-state";

  let state: { apiToken?: unknown };
  try {
    state = JSON.parse(raw) as typeof state;
  } catch (err) {
    core.warning(`run-token revoke: malformed state — ${err}`);
    return "malformed-state";
  }
  if (typeof state.apiToken !== "string" || !state.apiToken) return "incomplete-state";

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
        "» run-token revoke: Cloud answered 404 (not a run token it minted, or already revoked); continuing",
      );
      return "not-found";
    }
    if (response.status === 401) {
      core.info(
        "» run-token revoke: Cloud answered 401 (the token is already revoked); continuing",
      );
      return "already-revoked";
    }
    core.warning(`run-token revoke: rejected (${response.status})`);
    return "rejected";
  } catch (err) {
    core.warning(`run-token revoke: request failed — ${err}`);
    return "request-failed";
  }
}
