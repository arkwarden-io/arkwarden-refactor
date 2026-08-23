import { mapConcernToControls } from "#app/mcp/crosswalk";
import type { Concern, Severity } from "#app/mcp/terraform/types";

/**
 * Cyber Essentials posture, derived from the indicative crosswalk. Pure and
 * dependency-light (crosswalk + types only) so BOTH the read-only Assess report
 * and the Cloud report compute the identical number from the identical inputs —
 * the score is never the model's word.
 */

export const CE_FRAMEWORK = "Cyber Essentials";

// Points deducted from a perfect 100 per OPEN Cyber-Essentials concern, by
// severity. Tuned so a handful of mediums stays in the 80s while a single
// critical reads unambiguously as "action required" (the dashboard's red band).
const CE_SEVERITY_PENALTY: Record<Severity, number> = {
  critical: 25,
  high: 12,
  medium: 5,
  low: 2,
  info: 0,
};

/** The Cyber Essentials control labels a concern touches (via the indicative
 *  crosswalk), or `[]` when it maps to none — what the finding-detail "Maps to
 *  Cyber Essentials" panel renders. */
export function cyberEssentialsControls(concern: Concern): string[] {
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
  let penalty = 0;
  for (const c of concerns) {
    if (c.suppression) continue;
    if (cyberEssentialsControls(c).length === 0) continue;
    penalty += CE_SEVERITY_PENALTY[c.severity];
  }
  return Math.max(0, Math.round(100 - penalty));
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
