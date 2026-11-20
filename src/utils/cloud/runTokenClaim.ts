import * as core from "@actions/core";
import { log } from "#app/utils/cli";
import { cloudRequest } from "#app/utils/cloud/cloudClient";

// Redeem the run-token claim the `api_token` input carries, before anything reads the
// input.
//
// The split-job form mints the run token in an identity job and used to pass it on as
// a job output, which GitHub cannot mask: it showed in the workflow log. The identity
// job now hands on only a one-time claim, written `claim:<id>` in `api_token`. This job
// redeems it with its own GITHUB_TOKEN (the `token` input) and the run and attempt it
// is running in, which Cloud checks against the ones the claim was made in. The run
// token comes back in a response body, is masked at once, and replaces the input in
// this process's environment, so every later `core.getInput("api_token")` (run
// context, reporting, the post hook's saved state) sees the token and never the claim.
//
// The claim is one-time and a refused redemption counts against it, so a refusal is
// never retried; only a network failure or a gateway error, which Cloud answers before
// it looks at the claim, is.

/** The prefix that marks `api_token` as a claim rather than a token. */
const CLAIM_PREFIX = "claim:";

export const CLAIM_PATH = "/api/v1/session/claim";

/** Waits before the next attempt after a network failure or a gateway error. */
const RETRY_DELAYS_MS = [500, 2000];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isGatewayError = (status: number) => status === 502 || status === 503 || status === 504;

async function post(
  jobToken: string,
  claim: string,
  runId: string,
  runAttempt: string,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 0);
    try {
      const response = await cloudRequest({
        path: CLAIM_PATH,
        method: "POST",
        credential: jobToken,
        json: { claim, run_id: runId, run_attempt: runAttempt },
      });
      if (!isGatewayError(response.status) || attempt === RETRY_DELAYS_MS.length) return response;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`could not reach Cloud to redeem the run token claim: ${String(lastError)}`);
}

/**
 * Replace a `claim:<id>` `api_token` with the run token it stands for. Does nothing for
 * any other value (an org token, or none). Returns whether a claim was redeemed.
 * Throws, naming neither the claim nor any token, when it cannot be.
 */
export async function redeemRunTokenClaim(): Promise<boolean> {
  const input = core.getInput("api_token");
  if (!input.startsWith(CLAIM_PREFIX)) return false;

  const claim = input.slice(CLAIM_PREFIX.length).trim();
  const jobToken = core.getInput("token") || process.env.GITHUB_TOKEN || "";
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT ?? "";
  if (!claim) {
    throw new Error("api_token is a run token claim with no id: the identity job returned none");
  }
  if (!jobToken) {
    throw new Error(
      "a run token claim needs the job's GITHUB_TOKEN (the `token` input) to be redeemed",
    );
  }
  if (!runId || !runAttempt) {
    throw new Error(
      "a run token claim is redeemed inside GitHub Actions, which sets GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT",
    );
  }

  const response = await post(jobToken, claim, runId, runAttempt);
  if (!response.ok) {
    const hint =
      response.status === 403
        ? " (the job needs `actions: read`, and must run in the same workflow run as the identity job)"
        : "";
    throw new Error(`Cloud refused the run token claim: HTTP ${response.status}${hint}`);
  }

  let token: unknown;
  try {
    token = ((await response.json()) as { token?: unknown } | null)?.token;
  } catch {
    token = undefined;
  }
  if (typeof token !== "string" || !token) {
    throw new Error("Cloud's answer to the run token claim carried no token");
  }

  // Mask first: nothing between here and the end of the run may print it unmasked.
  core.setSecret(token);
  process.env.INPUT_API_TOKEN = token;
  log.info("» redeemed the run token claim");
  return true;
}
