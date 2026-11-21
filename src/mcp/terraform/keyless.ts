/**
 * KEYLESS (Sigstore) signing — the SECOND evidence tier, alongside the Ed25519
 * detached signature in [[signing]].
 *
 * Where the Ed25519 tier proves "signed by whoever holds INFRAWEAVER_SIGNING_KEY"
 * (and needs that key distributed to verifiers), the keyless tier signs with the
 * workflow's ephemeral GitHub Actions OIDC identity: Fulcio issues a short-lived
 * X.509 cert bound to "this repo, this workflow, this run", the signature +
 * cert + an inclusion proof go into a Sigstore **bundle**, and the signing event
 * is recorded in the public **Rekor** transparency log. There is no key to
 * distribute — a verifier checks the CERTIFICATE IDENTITY (the workflow ref +
 * the GitHub OIDC issuer), not a pinned fingerprint.
 *
 * OPT-IN + best-effort: enabled by `INFRAWEAVER_KEYLESS_SIGNING=true` and only when
 * an ambient OIDC identity was captured (CI with `id-token: write`). It performs
 * live network calls to Fulcio + Rekor, so a failure is logged and the emit still
 * succeeds with the deterministic bundle + optional Ed25519 `.sig` — a transient
 * Rekor outage must not block emitting evidence.
 */

import {
  buildInTotoStatement as buildSharedInTotoStatement,
  type InTotoStatement,
  keylessSigningEnabled as sharedKeylessSigningEnabled,
  keylessSigningPossible as sharedKeylessSigningPossible,
} from "@infraweaver-io/attest/keyless";
import { ENV_PREFIX, PRIMARY_DOMAIN } from "#app/brand";
import { liveEnv } from "#app/utils/processEnv";

export type { InTotoStatement } from "@infraweaver-io/attest/keyless";
export { keylessBundlePath, keylessSignStatement } from "@infraweaver-io/attest/keyless";

export const KEYLESS_SIGNING_ENV = `${ENV_PREFIX}KEYLESS_SIGNING`;

/** The in-toto predicateType for a Infraweaver evidence attestation. */
export const INFRAWEAVER_ATTESTATION_PREDICATE_TYPE =
  `https://${PRIMARY_DOMAIN}/attestations/evidence/v1` as const;

/** Opt-in check — keyless signing performs live Fulcio/Rekor calls, so it never
 *  runs unless explicitly enabled. Distinct from {@link keylessSigningPossible}. */
export function keylessSigningEnabled(env: NodeJS.ProcessEnv = liveEnv()): boolean {
  return sharedKeylessSigningEnabled(env, KEYLESS_SIGNING_ENV);
}

/** True when keyless signing is both enabled AND an ambient OIDC identity was
 *  captured (running in CI with id-token:write). The emit tools gate on this. */
export function keylessSigningPossible(env: NodeJS.ProcessEnv = liveEnv()): boolean {
  return sharedKeylessSigningPossible(env, KEYLESS_SIGNING_ENV);
}

/**
 * Build the in-toto v1 Statement that attests `artifactBytes` by sha256 digest.
 * Pure — the signable payload, independent of any network.
 */
export function buildInTotoStatement(args: {
  subjectName: string;
  artifactBytes: string | Buffer;
  predicate: Record<string, unknown>;
  predicateType?: string;
}): InTotoStatement {
  return buildSharedInTotoStatement({
    ...args,
    predicateType: args.predicateType ?? INFRAWEAVER_ATTESTATION_PREDICATE_TYPE,
  });
}
