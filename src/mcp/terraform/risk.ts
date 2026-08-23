import { classifyRefusal } from "#app/mcp/terraform/decisions";
import {
  applyNoisePenalty,
  EMPTY_NOISE_PROFILE,
  explainNoiseAdjustment,
  type NoiseAdjustment,
  type NoiseProfile,
  noiseAdjustmentFor,
} from "#app/mcp/terraform/noiseProfile";
import { type Concern, cvssScoreForSeverity } from "#app/mcp/terraform/types";

const EXPOSURE_SIGNAL =
  /(0\.0\.0\.0\/0|::\/0|\bpublic(ly)?\b|\binternet\b|\bingress\b|\bunrestricted\b|world[-\s]?readable|\banonymous\b|\bexposed?\b)/i;

export interface RiskFactors {
  severity: number;
  exposure: number;
  fixability: number;
  /** G7: the fleet-noise down-rank applied, as a NEGATIVE contribution. Present
   *  only when one applied, so a reader can always reconstruct the score from
   *  its parts and see that nothing was adjusted invisibly. */
  noise?: number;
}

export interface RiskScore {
  score: number;
  factors: RiskFactors;
  /** the dismissal history behind `factors.noise`, when there is one. */
  noise?: NoiseAdjustment;
}

/**
 * Score a concern for SURFACING order.
 *
 * `profile` is the org's fleet-wide dismissal record (G7). It can only ever
 * lower a score, is bounded and floored, and never applies to critical/high —
 * see `noiseProfile.ts` for why a ranking model in an evidence product is
 * allowed to reorder and nothing else. Defaults to empty, so every existing
 * caller keeps the exact scores it had.
 */
export function scoreConcern(
  concern: Concern,
  profile: NoiseProfile = EMPTY_NOISE_PROFILE,
): RiskScore {
  const severity = cvssScoreForSeverity(concern.severity);
  const exposed = EXPOSURE_SIGNAL.test(`${concern.rule_id} ${concern.evidence}`);
  const exposure = concern.category === "security" && exposed ? 1.5 : 0;
  const fixability = classifyRefusal(concern).refuse ? 0 : 0.5;
  const raw = severity + exposure + fixability;
  const base = Math.min(10, Math.round(raw * 10) / 10);

  const adjustment = noiseAdjustmentFor(concern, profile);
  if (!adjustment) return { score: base, factors: { severity, exposure, fixability } };
  const score = applyNoisePenalty(base, adjustment);
  return {
    score,
    // report the penalty ACTUALLY applied (the floor may have absorbed part of
    // it), so `severity + exposure + fixability + noise` reconstructs `score`.
    factors: { severity, exposure, fixability, noise: Math.round((score - base) * 10) / 10 },
    noise: adjustment,
  };
}

export function riskScore(concern: Concern, profile: NoiseProfile = EMPTY_NOISE_PROFILE): number {
  return scoreConcern(concern, profile).score;
}

export interface RankedConcern {
  concern_id: string;
  rule_id: string;
  severity: Concern["severity"];
  category: Concern["category"];
  location: Concern["location"];
  risk_score: number;
  risk_factors: RiskFactors;
  /** G7: why this was ranked lower, in the org's own words. Present only when a
   *  down-rank applied — an unexplained demotion is indistinguishable from a bug. */
  noise_reason?: string;
}

export function topRisks(
  concerns: Concern[],
  n = 5,
  profile: NoiseProfile = EMPTY_NOISE_PROFILE,
): RankedConcern[] {
  return concerns
    .map((c) => ({ concern: c, risk: scoreConcern(c, profile) }))
    .sort((a, b) => b.risk.score - a.risk.score || a.concern.id.localeCompare(b.concern.id))
    .slice(0, n)
    .map(({ concern, risk }) => ({
      concern_id: concern.id,
      rule_id: concern.rule_id,
      severity: concern.severity,
      category: concern.category,
      location: concern.location,
      risk_score: risk.score,
      risk_factors: risk.factors,
      // conditional spread, not `noise_reason: undefined` —
      // `exactOptionalPropertyTypes` treats an explicit undefined as a value.
      ...(risk.noise ? { noise_reason: explainNoiseAdjustment(risk.noise) } : {}),
    }));
}
