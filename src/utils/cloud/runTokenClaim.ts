import * as core from "@actions/core";
import { log } from "#app/utils/cli";
import { cloudOidcAudience } from "#app/utils/cloud/apiUrl";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { resolveApiUrl } from "#app/utils/cloud/cloudFetchCore";
import { mintOidcToken } from "#app/utils/github/github";
import { dropOidcCreds } from "#app/utils/oidcHandoff";
import { runnerEnv, setEnvVar } from "#app/utils/processEnv";

// Redeem the run-token claim the `api_token` input carries, before anything reads the
// input.
//
// The split-job form mints the run token in an identity job and used to pass it on as
// a job output, which GitHub cannot mask: it showed in the workflow log. The identity
// job now hands on only a one-time claim, written `claim:<id>` in `api_token`. This job
// redeems it by naming the repository, run and attempt it is running in
// (GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT) AND by proving it is a job of that
// run with its own GitHub OIDC token (`X-GitHub-OIDC-Token`, the audience every call to
// Cloud uses). The claim id is a job output, so it is in the workflow log, and a public
// repository's log is world-readable, as are the repository, run and attempt: none of them
// shows who is asking, so without the token anyone who read the log could redeem the claim
// first. Cloud holds the token against the run the claim was made in and confirms the run
// with GitHub itself, through the GitHub App. The run token comes back in a response body, is
// masked at once, and replaces the input in this process's environment, so every later
// `core.getInput("api_token")` (run context, reporting, the post hook's saved state) sees the
// token and never the claim.
//
// The redeeming job therefore needs `permissions: id-token: write`. Without it the
// redemption fails with that instruction: it never falls back to redeeming without proof.
// Once the token is in hand the OIDC request credentials are dropped, so nothing after this (the
// agent included) can mint another (they were never in the environment of this process or any
// process above it: see `utils/oidcHandoff`), and the run
// carries on as a job with no OIDC identity, acting as the workflow's GITHUB_TOKEN.
//
// The job's GITHUB_TOKEN is never sent, and none should be added here. The claim and the OIDC
// token go only to the configured Cloud origin, only over https, and a redirect is never followed.
//
// The claim is one-time and a refused redemption counts against it, so a refusal is
// never retried; only a network failure or a gateway error, which Cloud answers before
// it looks at the claim, is.

/** The prefix that marks `api_token` as a claim rather than a token. */
const CLAIM_PREFIX = "claim:";

export const CLAIM_PATH = "/api/v1/session/claim";

let redeemed = false;

/**
 * Whether this process redeemed a `claim:` `api_token` for its run token. The job-token
 * path in `resolveTokens` opens only then: an org token, or a run token the workflow
 * passed by some other route, is not the split-job form and must not make a job without
 * `id-token` run as the workflow's GITHUB_TOKEN.
 */
export function runTokenClaimRedeemed(): boolean {
  return redeemed;
}

/** Waits before the next attempt after a network failure or a gateway error. */
const RETRY_DELAYS_MS = [500, 2000];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A gateway error, or a rate limit: GitHub-hosted runners share egress addresses, so the
 * per-address limit can refuse an honest redemption. Both are answered before Cloud looks
 * at the claim, so repeating the request spends nothing.
 */
const isRetryable = (status: number) =>
  status === 429 || status === 502 || status === 503 || status === 504;

/** the longest a `Retry-After` is honoured: the job is waiting on this token. */
const MAX_RETRY_AFTER_MS = 10_000;

/** how long a rate-limited answer asks to wait, capped; 0 when it names no delay. */
function retryAfterMs(response: Response): number {
  if (response.status !== 429) return 0;
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : 0;
}

async function post(
  claim: string,
  repository: string,
  runId: string,
  runAttempt: string,
  oidcToken: string,
): Promise<Response> {
  let lastError: unknown;
  let hinted = 0;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await sleep(Math.max(RETRY_DELAYS_MS[attempt - 1] ?? 0, hinted));
    hinted = 0;
    try {
      const response = await cloudRequest({
        path: CLAIM_PATH,
        method: "POST",
        headers: { "X-GitHub-OIDC-Token": oidcToken },
        json: { claim, repository, run_id: runId, run_attempt: runAttempt },
        redirect: "manual",
      });
      if (!isRetryable(response.status) || attempt === RETRY_DELAYS_MS.length) return response;
      hinted = retryAfterMs(response);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`could not reach Cloud to redeem the run token claim: ${String(lastError)}`);
}

/**
 * This job's own GitHub OIDC token, which proves to Cloud that the caller is a job of the run
 * the claim was made in. Throws, saying what the job lacks, when GitHub issues none.
 */
async function requestRunProof(): Promise<string> {
  let oidcToken: string;
  try {
    oidcToken = await mintOidcToken(cloudOidcAudience());
  } catch {
    oidcToken = "";
  }
  // From here nothing in this process can mint another token, whatever happens next. (The action's
  // entry point already started this process without the variables in its environment, so none of
  // /proc/<pid>/environ shows them either; this forgets the in-memory copy a re-exec handed over,
  // and unsets them where the run was not started that way.)
  dropOidcCreds();
  if (!oidcToken) {
    throw new Error(
      "a run token claim is redeemed with this job's GitHub OIDC token, to prove the job is part of the run the claim was made in " +
        "(the claim id is visible in the workflow log): give this job `permissions: id-token: write`",
    );
  }
  core.setSecret(oidcToken);
  return oidcToken;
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
  const repository = runnerEnv.GITHUB_REPOSITORY ?? "";
  const runId = runnerEnv.GITHUB_RUN_ID ?? "";
  const runAttempt = runnerEnv.GITHUB_RUN_ATTEMPT ?? "";
  if (!claim) {
    throw new Error("api_token is a run token claim with no id: the identity job returned none");
  }
  if (!repository || !runId || !runAttempt) {
    throw new Error(
      "a run token claim is redeemed inside GitHub Actions, which sets GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT",
    );
  }

  // https only, whatever host: resolveApiUrl exempts localhost from that for local development,
  // which is no place for a claim on a run token
  if (new URL(resolveApiUrl()).protocol !== "https:") {
    throw new Error("a run token claim is redeemed over https only: API_URL is not an https URL");
  }

  const oidcToken = await requestRunProof();

  // The configured Cloud origin, over https (checked just above), with redirects refused
  // (`post` sets `redirect: "manual"`).
  const response = await post(claim, repository, runId, runAttempt, oidcToken);
  if (!response.ok) {
    const hint =
      response.status === 403
        ? ' (the job must run in the same workflow run, and attempt, as the identity job, and the run must still be in progress; "Re-run failed jobs" starts a new attempt that the first attempt\'s claim does not cover, so re-run all jobs)'
        : response.status === 404
          ? " (the claim is unknown, expired or already redeemed, or this job's OIDC token is not that of the run it was made in)"
          : response.status >= 300 && response.status < 400
            ? " (a redirect, which is not followed: the claim is sent to the configured Cloud origin only)"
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
  setEnvVar("INPUT_API_TOKEN", token);
  redeemed = true;
  log.info("» redeemed the run token claim");
  return true;
}
