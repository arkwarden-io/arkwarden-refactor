/**
 * Stash for the GitHub Actions OIDC request creds used by KEYLESS (Sigstore)
 * evidence signing.
 *
 * The `terraform_emit_evidence` / `terraform_emit_vex` tools run DURING the agent
 * loop — after `main.ts` scrubs `ACTIONS_ID_TOKEN_REQUEST_*` from the env (in
 * every shell mode) — so they can't call `core.getIDToken()` / read those vars
 * themselves. Infraweaver already snapshots the request creds early (see
 * `resolveTokens` in `utils/token.ts`, which reads them for mid-run token
 * re-mints); this module feeds that same snapshot to Fulcio at emit time.
 *
 * Fulcio requires the OIDC token's `aud` to be exactly `sigstore` (its configured
 * audience), distinct from Infraweaver Cloud's own `cloudOidcAudience()`.
 */

import {
  fetchSigstoreOidcToken,
  keylessOidcAvailable,
  SIGSTORE_OIDC_AUDIENCE,
  setOidcTokenFetcher,
} from "@infraweaver-io/attest/keylessOidc";
import { fetchOidcIdToken, type OidcCreds } from "#app/utils/github/github";

export { fetchSigstoreOidcToken, keylessOidcAvailable, SIGSTORE_OIDC_AUDIENCE };

/** Record the OIDC request creds for later keyless signing. Call once at startup
 *  (before the restricted-mode env scrub), passing `readOidcCreds()`. `undefined`
 *  off-CI, which simply disables keyless signing (there is no ambient identity). */
export function stashKeylessOidcCreds(creds: OidcCreds | undefined): void {
  setOidcTokenFetcher(
    creds === undefined ? undefined : (audience) => fetchOidcIdToken(creds, audience),
  );
}
