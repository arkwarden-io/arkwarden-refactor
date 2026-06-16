import { classifyRefusal } from "#app/mcp/terraform/decisions";
import { type Concern, cvssScoreForSeverity } from "#app/mcp/terraform/types";

const EXPOSURE_SIGNAL =
  /(0\.0\.0\.0\/0|::\/0|\bpublic(ly)?\b|\binternet\b|\bingress\b|\bunrestricted\b|world[-\s]?readable|\banonymous\b|\bexposed?\b)/i;

export interface RiskFactors {
  severity: number;
  exposure: number;
  fixability: number;
}

export interface RiskScore {
  score: number;
  factors: RiskFactors;
}

export function scoreConcern(concern: Concern): RiskScore {
  const severity = cvssScoreForSeverity(concern.severity);
  const exposed = EXPOSURE_SIGNAL.test(`${concern.rule_id} ${concern.evidence}`);
  const exposure = concern.category === "security" && exposed ? 1.5 : 0;
  const fixability = classifyRefusal(concern).refuse ? 0 : 0.5;
  const raw = severity + exposure + fixability;
  const score = Math.min(10, Math.round(raw * 10) / 10);
  return { score, factors: { severity, exposure, fixability } };
}

export function riskScore(concern: Concern): number {
  return scoreConcern(concern).score;
}

export interface RankedConcern {
  concern_id: string;
  rule_id: string;
  severity: Concern["severity"];
  category: Concern["category"];
  location: Concern["location"];
  risk_score: number;
  risk_factors: RiskFactors;
}

export function topRisks(concerns: Concern[], n = 5): RankedConcern[] {
  return concerns
    .map((c) => ({ concern: c, risk: scoreConcern(c) }))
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
    }));
}
