import { log } from "#app/utils/cli";

function isLocalUrl(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

/**
 * Operator-pinned extra hosts (comma-separated, exact hostnames) for a
 * self-hosted / alternate Cloud deployment — e.g. a Railway or custom-domain
 * backend that isn't under `*.terramend.dev`. This preserves the security
 * property: the operator must *explicitly name the exact host* in
 * `API_ALLOWED_HOSTS` before any bearer credential is sent there; it only widens
 * the allowlist for hosts the operator already controls and configured.
 */
function configuredAllowedHosts(): string[] {
  return (process.env.API_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

// The Terramend JWT (apiToken) and codex write-back secret travel as
// `Authorization: Bearer` to this host. Pin it to a known allowlist so a
// misconfigured/hostile `API_URL` can't redirect those bearer credentials to
// an attacker-controlled host (https alone is not enough — it must be the right
// host). localhost stays exempt for local dev; self-hosted deployments add their
// exact host via `API_ALLOWED_HOSTS`.
function isAllowedApiHost(url: URL): boolean {
  if (isLocalUrl(url)) return true;
  const host = url.hostname.toLowerCase();
  if (host === "terramend.dev" || host.endsWith(".terramend.dev")) return true;
  return configuredAllowedHosts().includes(host);
}

/**
 * resolve the Terramend API base URL.
 *
 * in the action: API_URL is not explicitly set, so this falls back to https://terramend.dev.
 * in local dev: API_URL=http://localhost:3000 (from .env).
 *
 * enforces https:// for non-local URLs to prevent cleartext credential transmission.
 */
export function getApiUrl(): string {
  const raw = process.env.API_URL || "https://terramend.dev";
  const parsed = new URL(raw);

  if (parsed.protocol !== "https:" && !isLocalUrl(parsed)) {
    throw new Error(
      `API_URL must use https:// (got ${parsed.protocol}). only localhost is exempt.`,
    );
  }

  if (!isAllowedApiHost(parsed)) {
    throw new Error(
      `API_URL host '${parsed.hostname}' is not allowed. ` +
        `Bearer credentials are only sent to terramend.dev (or a *.terramend.dev host), localhost, ` +
        `or a host you explicitly pin in API_ALLOWED_HOSTS.`,
    );
  }

  log.debug(`resolved API_URL: ${raw}`);
  return raw;
}

/**
 * Whether a real Terramend backend is configured.
 *
 * Standalone BYOK runs (the OSS default) leave `API_URL` unset — `getApiUrl`
 * then falls back to the marketing host, which serves no API. The dormant
 * open-core persistence seams (repo learnings, run-field PATCHes) must no-op
 * in that case rather than POST into the void and surface the host's 404 as a
 * CI warning. A real backend — the hosted SaaS, or local dev with
 * `API_URL=http://localhost:3000` — sets `API_URL` explicitly.
 */
export function isBackendConfigured(): boolean {
  return Boolean(process.env.API_URL);
}

/**
 * The OIDC audience the tokenless path requests via `core.getIDToken(...)`.
 *
 * The default `"terramend-api"` is NOT the security boundary (the GitHub App
 * install-consent gate is — Cloud only mints for an owner that installed the App). It
 * is defence-in-depth, and is operator-overridable per deployment: set
 * `GITHUB_OIDC_AUDIENCE` on BOTH the Cloud (its `expectedOidcAudience()` reads the same
 * var) AND the engine's Action job env. Both must agree or OIDC auth fails closed.
 * Single-source so all three engine call sites can never drift from the Cloud default.
 */
export function cloudOidcAudience(): string {
  return process.env.GITHUB_OIDC_AUDIENCE || "terramend-api";
}