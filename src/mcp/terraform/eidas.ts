/**
 * eIDAS assurance-level declaration — the always-present `seal` block in the
 * evidence bundle ([[evidence]] v0.7).
 *
 * The declaration itself (the tier vocabulary, the asserts/does_not_assert
 * pairs, the never-overclaim derivation) lives in `@infraweaver-io/attest`.
 * What is bound here is the signing-key env-var NAME the unsigned-case text
 * quotes: that text goes into the SIGNED BYTES, so it must name the exact
 * setting an operator of THIS product has to fix — `INFRAWEAVER_SIGNING_KEY`.
 */
import { type EidasSeal, eidasSealFor as sharedEidasSealFor } from "@infraweaver-io/attest/eidas";
import { SIGNING_KEY_ENV, type SignatureMetadata } from "#app/mcp/terraform/signing";

export type { EidasSeal, EidasSealLevel } from "@infraweaver-io/attest/eidas";
export { grantsEuPresumption } from "@infraweaver-io/attest/eidas";

/** Declare the eIDAS assurance level for a bundle, naming this product's
 *  signing-key env var in the unsigned-case text. */
export function eidasSealFor(signature: SignatureMetadata | null): EidasSeal {
  return sharedEidasSealFor(signature, { keyLabel: SIGNING_KEY_ENV });
}
