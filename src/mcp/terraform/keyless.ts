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
 * the GitHub OIDC issuer), not a pinned fingerprint. That converts the
 * fingerprint-pinning problem into a certificate-identity check.
 *
 * The signed payload is an in-toto v1 attestation whose `subject` is the evidence
 * artifact (by sha256 digest) and whose `predicate` is a compact summary — the
 * same shape that slots into a CycloneDX/VEX attestation pipeline.
 *
 * OPT-IN + best-effort: enabled by `INFRAWEAVER_KEYLESS_SIGNING=true` and only when
 * an ambient OIDC identity was captured (CI with `id-token: write`). It performs
 * live network calls to Fulcio + Rekor, so a failure is logged and the emit still
 * succeeds with the deterministic bundle + optional Ed25519 `.sig` — a transient
 * Rekor outage must not block emitting evidence.
 */

import { createHash } from "node:crypto";
import { bundleToJSON, type SerializedBundle } from "@sigstore/bundle";
import { DSSEBundleBuilder, FulcioSigner, RekorWitness } from "@sigstore/sign";
import {
  fetchSigstoreOidcToken,
  keylessOidcAvailable,
} from "#app/utils/keylessOidc";

export const KEYLESS_SIGNING_ENV = "INFRAWEAVER_KEYLESS_SIGNING";

/** The in-toto predicateType for a Infraweaver evidence attestation. */
export const INFRAWEAVER_ATTESTATION_PREDICATE_TYPE =
  "https://infraweaver.dev/attestations/evidence/v1" as const;

/** DSSE payloadType for an in-toto statement (the Sigstore/in-toto convention). */
const IN_TOTO_PAYLOAD_TYPE = "application/vnd.in-toto+json";

/** in-toto Statement v1 — what actually gets DSSE-signed. */
export interface InTotoStatement {
  _type: "https://in-toto.io/Statement/v1";
  subject: Array<{ name: string; digest: { sha256: string } }>;
  predicateType: string;
  predicate: Record<string, unknown>;
}

/** Opt-in check — keyless signing performs live Fulcio/Rekor calls, so it never
 *  runs unless explicitly enabled. Distinct from {@link keylessSigningPossible}. */
export function keylessSigningEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const v = env[KEYLESS_SIGNING_ENV]?.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

/** True when keyless signing is both enabled AND an ambient OIDC identity was
 *  captured (running in CI with id-token:write). The emit tools gate on this. */
export function keylessSigningPossible(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return keylessSigningEnabled(env) && keylessOidcAvailable();
}

/**
 * Build the in-toto v1 Statement that attests `artifactBytes` by sha256 digest.
 * Pure — the signable payload, independent of any network. The predicate carries
 * a compact, non-authoritative summary (the artifact itself is the authority; the
 * attestation binds it to the workflow identity).
 */
export function buildInTotoStatement(args: {
  subjectName: string;
  artifactBytes: string | Buffer;
  predicate: Record<string, unknown>;
  predicateType?: string;
}): InTotoStatement {
  const data =
    typeof args.artifactBytes === "string"
      ? Buffer.from(args.artifactBytes, "utf8")
      : args.artifactBytes;
  const sha256 = createHash("sha256").update(data).digest("hex");
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: args.subjectName, digest: { sha256 } }],
    predicateType: args.predicateType ?? INFRAWEAVER_ATTESTATION_PREDICATE_TYPE,
    predicate: args.predicate,
  };
}

/** The sibling filename the Sigstore bundle is written to, next to `artifactPath`. */
export function keylessBundlePath(artifactPath: string): string {
  return `${artifactPath}.sigstore.json`;
}

/**
 * Keyless-sign an in-toto statement: mint a `sigstore`-audience OIDC token, get a
 * short-lived Fulcio signing cert for it, DSSE-sign the statement, and record the
 * entry in Rekor. Returns the serialized Sigstore bundle (write it as
 * `<artifact>.sigstore.json`). NETWORK — Fulcio + Rekor. Throws on any failure;
 * callers treat keyless as best-effort and log rather than abort the emit.
 */
export async function keylessSignStatement(
  statement: InTotoStatement,
): Promise<SerializedBundle> {
  const signer = new FulcioSigner({
    identityProvider: { getToken: () => fetchSigstoreOidcToken() },
  });
  // Rekor v1 dsse entry — the transparency-log record. certificateChain:false
  // keeps just the leaf cert in the bundle (the trust root supplies the chain).
  const builder = new DSSEBundleBuilder({
    signer,
    witnesses: [new RekorWitness({ entryType: "dsse" })],
    certificateChain: false,
  });
  const bundle = await builder.create({
    data: Buffer.from(JSON.stringify(statement), "utf8"),
    type: IN_TOTO_PAYLOAD_TYPE,
  });
  return bundleToJSON(bundle);
}
