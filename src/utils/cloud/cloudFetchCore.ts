/**
 * stdlib-only Infraweaver API fetch core (no node_modules) — shared by
 * `apiFetch` (the main runtime wrapper) and `entryPost.ts` (the GHA `post:`
 * hook, which runs directly from the action checkout without node_modules;
 * see entryPost.stdlibOnly.test.ts). Owns everything the two callers
 * previously kept in lockstep by hand: the default API host, the
 * bearer-credential host allowlist, the Vercel bypass secret, and the
 * default request timeout.
 */

import { DEFAULT_API_URL, PRIMARY_DOMAIN } from "#app/brand";
import { cloudEnv } from "#app/utils/processEnv";

export { DEFAULT_API_URL };

/**
 * Ceiling for Cloud API calls that don't bring their own AbortSignal — a
 * stalled backend must never hang the action (or its post hook) indefinitely.
 * Callers with tighter or looser needs pass an explicit `signal`.
 */
export const DEFAULT_CLOUD_TIMEOUT_MS = 30_000;

function isLocalUrl(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

/**
 * Operator-pinned extra hosts (comma-separated, exact hostnames) for a
 * self-hosted / alternate Cloud deployment — e.g. a Railway or custom-domain
 * backend that isn't under `*.infraweaver.io`. This preserves the security
 * property: the operator must *explicitly name the exact host* in
 * `API_ALLOWED_HOSTS` before any bearer credential is sent there; it only widens
 * the allowlist for hosts the operator already controls and configured.
 */
function configuredAllowedHosts(): string[] {
  return (cloudEnv.API_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

// The Infraweaver JWT (apiToken) and codex write-back secret travel as
// `Authorization: Bearer` to this host. Pin it to a known allowlist so a
// misconfigured/hostile `API_URL` can't redirect those bearer credentials to
// an attacker-controlled host (https alone is not enough — it must be the right
// host). localhost stays exempt for local dev; self-hosted deployments add their
// exact host via `API_ALLOWED_HOSTS`.
function isAllowedApiHost(url: URL): boolean {
  if (isLocalUrl(url)) return true;
  const host = url.hostname.toLowerCase();
  if (host === PRIMARY_DOMAIN || host.endsWith(`.${PRIMARY_DOMAIN}`)) return true;
  return configuredAllowedHosts().includes(host);
}

/**
 * resolve the Infraweaver API base URL.
 *
 * in the action: API_URL is not explicitly set, so this falls back to
 * DEFAULT_API_URL. in local dev: API_URL=http://localhost:3000 (from .env).
 *
 * enforces https:// for non-local URLs to prevent cleartext credential
 * transmission.
 */
export function resolveApiUrl(): string {
  const raw = cloudEnv.API_URL || DEFAULT_API_URL;
  const parsed = new URL(raw);

  if (parsed.protocol !== "https:" && !isLocalUrl(parsed)) {
    throw new Error(
      `API_URL must use https:// (got ${parsed.protocol}). only localhost is exempt.`,
    );
  }

  if (!isAllowedApiHost(parsed)) {
    throw new Error(
      `API_URL host '${parsed.hostname}' is not allowed. ` +
        `Bearer credentials are only sent to ${PRIMARY_DOMAIN} (or a *.${PRIMARY_DOMAIN} host), localhost, ` +
        `or a host you explicitly pin in API_ALLOWED_HOSTS.`,
    );
  }

  return raw;
}

export type CloudFetchOptions = {
  path: string;
  method?: string | undefined;
  headers?: Record<string, string> | undefined;
  body?: string | Uint8Array | undefined;
  signal?: AbortSignal | undefined;
  /** how a redirect is handled; fetch's default (`follow`) when omitted. A request that
   *  carries a credential nobody should forward passes `manual`, so a redirect is an answer, never a hop. */
  redirect?: RequestInit["redirect"] | undefined;
};

/**
 * fetch against the Infraweaver API with Vercel deployment protection bypass.
 *
 * adds the bypass secret as BOTH a query parameter and a header for maximum
 * reliability. the server-side forwarding code uses query params, and the
 * Vercel docs say both work, so we do both as belt-and-suspenders.
 */
export async function cloudFetch(options: CloudFetchOptions): Promise<Response> {
  const url = new URL(options.path, resolveApiUrl());

  const bypassSecret = cloudEnv.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (bypassSecret) {
    url.searchParams.set("x-vercel-protection-bypass", bypassSecret);
  }

  const headers: Record<string, string> = {
    ...options.headers,
  };

  // also add as header for belt-and-suspenders
  if (bypassSecret) {
    headers["x-vercel-protection-bypass"] = bypassSecret;
  }

  // never send Content-Type on body-less requests. empirically, Vercel's
  // Next.js lambda adapter (Next 16.1.x) throws `SyntaxError: Unexpected
  // end of data` before delegating to the route handler — returning a 500 —
  // when Content-Type is set but no body is present. exact mechanism is
  // unverified (minified runtime frame), but Content-Type on a body-less
  // request has no defined semantics per RFC 9110 §8.3 anyway. see #692.
  if (!options.body) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-type") delete headers[key];
    }
  }

  const init: RequestInit = {
    method: options.method ?? "GET",
    headers,
    signal: options.signal ?? AbortSignal.timeout(DEFAULT_CLOUD_TIMEOUT_MS),
  };
  if (options.body) init.body = options.body;
  if (options.redirect) init.redirect = options.redirect;

  return fetch(url.toString(), init);
}
