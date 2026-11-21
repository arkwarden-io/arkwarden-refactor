import { OIDC_AUDIENCE } from "#app/brand";
import { log } from "#app/utils/cli";
import { resolveApiUrl } from "#app/utils/cloud/cloudFetchCore";
import { cloudEnv } from "#app/utils/processEnv";

/**
 * resolve the Infraweaver API base URL. validation (https enforcement, the
 * bearer-credential host allowlist, API_ALLOWED_HOSTS) lives in
 * cloudFetchCore.ts so the stdlib-only post hook enforces the same policy.
 */
export function getApiUrl(): string {
  const raw = resolveApiUrl();
  log.debug(`resolved API_URL: ${raw}`);
  return raw;
}

/**
 * Whether a real Infraweaver backend is configured.
 *
 * Standalone BYOK runs (the OSS default) leave `API_URL` unset — `getApiUrl`
 * then falls back to the marketing host, which serves no API. The dormant
 * open-core persistence seams (repo learnings, run-field PATCHes) must no-op
 * in that case rather than POST into the void and surface the host's 404 as a
 * CI warning. A real backend — the hosted SaaS, or local dev with
 * `API_URL=http://localhost:3000` — sets `API_URL` explicitly.
 */
export function isBackendConfigured(): boolean {
  return Boolean(cloudEnv.API_URL);
}

/**
 * The OIDC audience the tokenless path requests via `core.getIDToken(...)`.
 *
 * The default `"infraweaver-api"` is NOT the security boundary (the GitHub App
 * install-consent gate is — Cloud only mints for an owner that installed the App). It
 * is defence-in-depth, and is operator-overridable per deployment: set
 * `GITHUB_OIDC_AUDIENCE` on BOTH the Cloud (its `expectedOidcAudience()` reads the same
 * var) AND the engine's Action job env. Both must agree or OIDC auth fails closed.
 * Single-source so all three engine call sites can never drift from the Cloud default.
 */
export function cloudOidcAudience(): string {
  return cloudEnv.GITHUB_OIDC_AUDIENCE || OIDC_AUDIENCE;
}
