// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Throttled requests (429, and 503 with a `Retry-After`) are tried again after the wait the
 * server asks for, at most this many extra times. Shared by the REST clients: Azure DevOps sends
 * `Retry-After` in seconds once a caller is delayed ("Rate and usage limits" on learn.microsoft.com);
 * GitLab adds it to throttled requests, "remaining duration in seconds until the quota is reset"
 * (docs.gitlab.com/administration/settings/user_and_ip_rate_limits, read 2026-12-10).
 */
export const MAX_RETRIES = 3;
/** Used when a 429 carries no usable `Retry-After`. */
const DEFAULT_RETRY_MS = 5_000;
/** Longest single wait. A longer `Retry-After` fails the request instead of stalling the job. */
const MAX_RETRY_WAIT_MS = 60_000;

/**
 * How long to wait before trying a throttled request again, or `undefined` when it should not be
 * retried. 429 is always throttling; 503 only when the server names a wait. `Retry-After` is
 * either seconds or an HTTP date.
 */
export function retryWaitMs(response: Response, now: number = Date.now()): number | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined;
  const header = response.headers.get("Retry-After")?.trim();
  let wait: number | undefined;
  if (header !== undefined && /^\d+$/.test(header)) wait = Number(header) * 1000;
  else if (header !== undefined && header !== "") {
    const at = Date.parse(header);
    if (!Number.isNaN(at)) wait = Math.max(0, at - now);
  }
  if (wait === undefined) return response.status === 429 ? DEFAULT_RETRY_MS : undefined;
  return wait > MAX_RETRY_WAIT_MS ? undefined : wait;
}
