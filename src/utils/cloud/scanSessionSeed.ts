import { coerceLibrary, loadFixMemory } from "#app/mcp/terraform/fixMemory";
import { coerceNoiseProfile } from "#app/mcp/terraform/noiseProfile";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { coerceProvenTransforms } from "#app/mcp/terraform/transformPacks";
import type { ToolState } from "#app/toolState";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";

/**
 * Seed the run's scan session with the three fleet-derived libraries Cloud sends
 * down in the run context.
 *
 * Lifted out of `main()` as one unit because the three share a single question —
 * "what does the rest of the org already know about findings like this?" — and
 * because the consent rule that separates them is the kind of thing that gets
 * quietly broken by a later edit if it only exists as three adjacent blocks in a
 * 686-line function. Pure over its inputs apart from the local fix-library read,
 * so it can be tested without a run.
 */
export function seedScanSessionLibraries(params: {
  toolState: ToolState;
  payload: ResolvedPayload;
  runContext: Pick<
    RunContextData,
    "provenFixes" | "noiseProfile" | "provenTransforms" | "policyRules" | "policyRulesUnavailable"
  >;
}): void {
  const { toolState, payload, runContext } = params;
  const session = scanSessionOf(toolState);

  // The proven-fix library, so the terraform_fix_memory tool can offer proven
  // priors during Remediate: the org's Cloud fleet library (which has reuse
  // stats) first, then any committed local `.infraweaver.fix-library.json`.
  // Deduped by finding-type at match time, Cloud winning a tie.
  //
  // OPT-IN, unlike the two below, because this one can change what the agent
  // DOES — a prior is a suggested transformation, so the org has something to
  // consent to.
  if (payload.fixMemory) {
    session.fixMemoryLibrary = [
      ...coerceLibrary(runContext.provenFixes),
      ...loadFixMemory(payload.cwd),
    ];
  }

  // G7 — the org's fleet-wide dismissal record, so terraform_scan can down-rank
  // finding types this org has repeatedly waived, with the reasons shown.
  //
  // NOT opt-in: it changes only the ORDER of a report that already contains
  // everything, so there is nothing to consent to. Empty for OSS and unentitled
  // runs, which then rank exactly as they did before this existed.
  session.noiseProfile = coerceNoiseProfile(runContext.noiseProfile);

  // The org's proven-transform counters, so terraform_provider_upgrade can say
  // how widely a migration has already planned cleanly across the fleet.
  //
  // NOT opt-in, for the same reason as the noise profile: it adds a count beside
  // a transform that is reported either way, and never decides anything.
  session.provenTransformLibrary = coerceProvenTransforms(runContext.provenTransforms);

  // The org's approved policy rules, for the policy gate. NOT opt-in: an
  // approver already consented when the rule was approved in the Cloud.
  // `null` when the Cloud did not answer: unknown, which the gate reports as
  // inconclusive rather than reading as "no rules".
  session.policyRules = runContext.policyRulesUnavailable ? null : runContext.policyRules;
}
