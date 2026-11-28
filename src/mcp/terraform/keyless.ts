/**
 * The opt-in for KEYLESS (Sigstore) signing of the run's evidence bundle — see
 * `utils/evidence/signedEvidence.ts`, which signs the bundle's `SHA256SUMS` with the
 * workflow's ephemeral GitHub Actions OIDC identity and uploads the bundle to
 * the Cloud.
 *
 * Signing performs live Fulcio + Rekor calls and writes the signing identity
 * (repository, workflow, commit) into the PUBLIC Rekor log, so it never runs
 * unless `INFRAWEAVER_KEYLESS_SIGNING=true` is set, and `publishEvidence.ts` signs only
 * when an ambient OIDC identity was captured (CI with `id-token: write`).
 */

import { keylessSigningEnabled as sharedKeylessSigningEnabled } from "@infraweaver-io/attest/keyless";
import { ENV_PREFIX } from "#app/brand";
import { liveEnv } from "#app/utils/processEnv";

export const KEYLESS_SIGNING_ENV = `${ENV_PREFIX}KEYLESS_SIGNING`;

/** Opt-in check — keyless signing performs live Fulcio/Rekor calls, so it never
 *  runs unless explicitly enabled. */
export function keylessSigningEnabled(env: NodeJS.ProcessEnv = liveEnv()): boolean {
  return sharedKeylessSigningEnabled(env, KEYLESS_SIGNING_ENV);
}
