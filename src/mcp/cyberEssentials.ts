import { cyberEssentialsScore as scoreFindings } from "@arkwarden/crosswalk/mapping";
import { assertCrosswalkIntegrity, mapConcernToControls } from "#app/mcp/crosswalk";
import type { Concern } from "#app/scan/index";

/**
 * Cyber Essentials posture, derived from the indicative crosswalk. Pure and
 * dependency-light (crosswalk + types only) so BOTH the read-only Assess report
 * and the Cloud report compute the identical number from the identical inputs —
 * the score is never the model's word.
 */

const CE_FRAMEWORK = "Cyber Essentials";

/** The Cyber Essentials control labels a concern touches (via the indicative
 *  crosswalk), or `[]` when it maps to none — what the finding-detail "Maps to
 *  Cyber Essentials" panel renders. */
function cyberEssentialsControls(concern: Concern): string[] {
  return mapConcernToControls(concern)
    .controls.filter((c) => c.framework === CE_FRAMEWORK)
    .map((c) => c.control);
}

/**
 * The repo's Cyber Essentials posture as a deterministic 0–100 score — what the
 * dashboard's "CE SCORE" shows. Honest by construction: only OPEN (non-suppressed)
 * concerns that map to a Cyber Essentials control deduct from a perfect 100, so a
 * suppressed/accepted finding or one that doesn't touch a CE control never moves
 * the score, and a clean repo scores 100. Pure.
 */
export function cyberEssentialsScore(concerns: Concern[]): number {
  assertCrosswalkIntegrity();
  return scoreFindings(concerns.map((c) => ({ ...c, suppressed: Boolean(c.suppression) })));
}

/** The distinct Cyber Essentials controls left at risk by the OPEN concern set —
 *  the "N control(s) at risk" the assessment headline names. Sorted for a stable
 *  report; empty when nothing open maps to a CE control. */
export function cyberEssentialsControlsAtRisk(concerns: Concern[]): string[] {
  const atRisk = new Set<string>();
  for (const c of concerns) {
    if (c.suppression) continue;
    for (const control of cyberEssentialsControls(c)) atRisk.add(control);
  }
  return [...atRisk].sort();
}
