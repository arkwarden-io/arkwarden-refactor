/**
 * Stash for the GitHub Actions OIDC request creds used by KEYLESS (Sigstore)
 * evidence signing.
 *
 * The signed-evidence step (`utils/evidence/publishEvidence.ts`) runs at the END of the run —
 * after `main.ts` drops `ACTIONS_ID_TOKEN_REQUEST_*` (they are not in the
 * environment at all once `entry.ts` has re-executed, see `oidcHandoff`) — so it can't call
 * `core.getIDToken()` / read those vars itself. Infraweaver already snapshots the request creds
 * early (see `resolveTokens` in `utils/token.ts`, which reads them for mid-run token
 * re-mints); this module feeds that same snapshot to Fulcio at signing time.
 *
 * Fulcio requires the OIDC token's `aud` to be exactly `sigstore` (its configured
 * audience), distinct from Infraweaver Cloud's own `cloudOidcAudience()`.
 */

import { setOidcTokenFetcher } from "@infraweaver-io/attest/keylessOidc";
import { fetchOidcIdToken, type OidcCreds } from "#app/utils/github/github";

/** Record the OIDC request creds for later keyless signing. Call once at startup
 *  (before the restricted-mode env scrub), passing `readOidcCreds()`. `undefined`
 *  off-CI, which simply disables keyless signing (there is no ambient identity). */
export function stashKeylessOidcCreds(creds: OidcCreds | undefined): void {
  setOidcTokenFetcher(
    creds === undefined ? undefined : (audience) => fetchOidcIdToken(creds, audience),
  );
}
