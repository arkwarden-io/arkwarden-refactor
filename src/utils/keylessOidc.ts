/**
 * Stash for the GitHub Actions OIDC request creds used by KEYLESS (Sigstore)
 * evidence signing.
 *
 * The `terraform_emit_evidence` / `terraform_emit_vex` tools run DURING the agent
 * loop — after `main.ts` scrubs `ACTIONS_ID_TOKEN_REQUEST_*` from the env (in
 * every shell mode) — so they can't call `core.getIDToken()` / read those vars
 * themselves. Infraweaver already snapshots the request creds early (see
 * `resolveTokens` in `utils/token.ts`, which reads them for mid-run token
 * re-mints); this module lets that same snapshot feed a `sigstore`-audience OIDC
 * token to Fulcio at emit time.
 *
 * Fulcio requires the OIDC token's `aud` to be exactly `sigstore` (its configured
 * audience), distinct from Infraweaver Cloud's own `cloudOidcAudience()`.
 */

import { fetchOidcIdToken, type OidcCreds } from "#app/utils/github";

/** Fulcio's required OIDC audience for the public-good instance. */
export const SIGSTORE_OIDC_AUDIENCE = "sigstore" as const;

let stashedCreds: OidcCreds | undefined;

/** Record the OIDC request creds for later keyless signing. Call once at startup
 *  (before the restricted-mode env scrub), passing `readOidcCreds()`. `undefined`
 *  off-CI, which simply disables keyless signing (there is no ambient identity). */
export function stashKeylessOidcCreds(creds: OidcCreds | undefined): void {
  stashedCreds = creds;
}

/** True when an ambient GitHub Actions OIDC identity was captured — i.e. keyless
 *  signing is possible (running in CI with `id-token: write`). */
export function keylessOidcAvailable(): boolean {
  return stashedCreds !== undefined;
}

/** Fetch a fresh `sigstore`-audience OIDC JWT for Fulcio from the stashed creds.
 *  Throws when no creds were stashed (off-CI, or the workflow lacks id-token:write). */
export async function fetchSigstoreOidcToken(): Promise<string> {
  if (!stashedCreds) {
    throw new Error(
      "keyless signing needs a GitHub Actions OIDC identity, but none was captured — " +
        "run inside GitHub Actions with `permissions: id-token: write`.",
    );
  }
  return fetchOidcIdToken(stashedCreds, SIGSTORE_OIDC_AUDIENCE);
}
