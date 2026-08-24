/**
 * G7 — the noise-reduction learning loop.
 *
 * WHAT IT LEARNS FROM. Every time an org waives a rule it records a decision: a
 * `rule`, a human `reason`, and (since the two-person gate) who proposed and who
 * ratified it. When the SAME rule has been waived independently across several
 * repos in a fleet, that is no longer a per-repo judgement — it is the org
 * telling us, in writing and with reasons, that this finding type is noise for
 * them. This module turns that record into a **surfacing** signal.
 *
 * WHAT IT IS NOT. Not suppression, and the distinction is the whole design:
 *
 *   - A down-ranked finding is still **reported**, still **gates CI**, still
 *     appears in the **signed evidence** with an unchanged verdict. Only its
 *     position in "the top N that matter" moves.
 *   - The concern's `severity`, `category`, band and assessability are never
 *     touched. Nothing derived from a scanner's judgement is rewritten.
 *   - It applies to nothing at `critical` or `high`. A repeatedly-waived
 *     critical is a governance problem that should get LOUDER, not quieter, and
 *     an attacker who can get a rule waived across a fleet must not thereby be
 *     able to bury it.
 *
 * A ranking model that could hide a finding would be a liability in an evidence
 * product; one that can only reorder the low-severity tail is a genuine
 * ergonomic win with no honesty cost.
 *
 * WHY A THRESHOLD. One waiver is a decision, not a pattern — a single repo
 * silencing a rule says nothing about the fleet. The signal needs
 * {@link MIN_DISMISSAL_REPOS} *distinct repos*, counted per repo rather than
 * per policy so that one repo with five overlapping path-scoped waivers cannot
 * masquerade as five repos agreeing.
 *
 * ALWAYS REASON-LOGGED. An adjustment carries the repo count and the actual
 * human reasons, and the scan output surfaces them next to the finding. A
 * ranking that quietly demotes things is indistinguishable from a bug; one that
 * says "ranked lower: 4 repos waived this — 'managed by the platform team'" is
 * reviewable, and can be argued with.
 *
 * Pure. The profile arrives from Cloud over run-context as an untrusted blob
 * (same shape and trust posture as the proven-fix library) and is coerced
 * here before anything reads it.
 */
import type { Concern, Severity } from "#app/mcp/terraform/types";

/** Distinct repos that must have waived a rule before it is treated as fleet
 *  noise rather than one team's decision. */
export const MIN_DISMISSAL_REPOS = 3;

/** Severities a noise adjustment may never touch. A finding this loud stays
 *  where it is no matter how often it has been waived — see the module note. */
const PROTECTED_SEVERITIES: ReadonlySet<Severity> = new Set<Severity>(["critical", "high"]);

/** The largest amount a score may be reduced, and the floor it may not cross.
 *  Bounded so a down-rank reorders the tail rather than deleting a finding from
 *  practical view: a heavily-waived medium still outranks an untouched info. */
export const MAX_NOISE_PENALTY = 1.5;
export const NOISE_SCORE_FLOOR = 1;

/** How many distinct reasons to carry into the report. Enough to show the
 *  pattern; not so many that the finding's own text is buried. */
const MAX_REASONS_SURFACED = 3;

/** One rule's dismissal history across an org's fleet. */
export interface NoiseEntry {
  /** the waived rule id, exactly as the org recorded it. */
  rule: string;
  /** DISTINCT repos that have waived it — never a raw policy count. */
  repos: number;
  /** the human reasons given, deduped, in the order Cloud returned them. */
  reasons: string[];
}

/** The org's fleet-wide dismissal record, keyed by rule id. */
export type NoiseProfile = ReadonlyMap<string, NoiseEntry>;

export const EMPTY_NOISE_PROFILE: NoiseProfile = new Map();

/**
 * Coerce the untrusted run-context blob into a {@link NoiseProfile}.
 *
 * Every field is validated and anything malformed is dropped rather than
 * defaulted: this data reorders a security report, so a blob that is not
 * recognisably a dismissal record must produce NO adjustment instead of a
 * plausible-looking one. Mirrors `fixMemory.coerceLibrary`.
 */
export function coerceNoiseProfile(raw: unknown): NoiseProfile {
  if (!Array.isArray(raw)) return EMPTY_NOISE_PROFILE;
  const out = new Map<string, NoiseEntry>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    const rule = typeof entry.rule === "string" ? entry.rule.trim() : "";
    if (!rule) continue;
    // `repos` must be a real count. A non-integer, a negative, or a missing
    // value means we cannot tell how many teams agreed — so we don't guess.
    const repos = entry.repos;
    if (typeof repos !== "number" || !Number.isInteger(repos) || repos < 1) continue;
    const reasons = Array.isArray(entry.reasons)
      ? [
          ...new Set(
            entry.reasons
              .filter((r): r is string => typeof r === "string")
              .map((r) => r.trim())
              .filter(Boolean),
          ),
        ]
      : [];
    // last write wins on a duplicate rule — Cloud aggregates, so a duplicate is
    // a serialisation artefact, not two different histories.
    out.set(rule, { rule, repos, reasons });
  }
  return out;
}

/** A ranking adjustment, with the evidence for it. Never produced silently. */
export interface NoiseAdjustment {
  /** how much the risk score was reduced (positive, ≤ {@link MAX_NOISE_PENALTY}). */
  penalty: number;
  /** distinct repos in the org that waived this rule. */
  repos: number;
  /** the human reasons they gave, truncated to {@link MAX_REASONS_SURFACED}. */
  reasons: string[];
}

/**
 * The penalty for a rule with `repos` distinct dismissals.
 *
 * Logarithmic, not linear: the difference between three teams and four is
 * meaningful, the difference between twenty and thirty is not, and a linear
 * ramp would let a large fleet drive any rule to the floor. Saturates at
 * {@link MAX_NOISE_PENALTY}.
 */
function penaltyFor(repos: number): number {
  const over = repos - MIN_DISMISSAL_REPOS + 1;
  const raw = MAX_NOISE_PENALTY * (Math.log2(over + 1) / Math.log2(9));
  return Math.min(MAX_NOISE_PENALTY, Math.round(raw * 10) / 10);
}

/**
 * The adjustment for one concern, or null when none applies.
 *
 * Returns null — rather than a zero penalty — when the rule is unknown, below
 * the threshold, or protected by severity, so a caller cannot accidentally
 * report "adjusted by 0" as if a judgement had been made.
 */
export function noiseAdjustmentFor(
  concern: Pick<Concern, "rule_id" | "severity">,
  profile: NoiseProfile,
): NoiseAdjustment | null {
  if (PROTECTED_SEVERITIES.has(concern.severity)) return null;
  const entry = profile.get(concern.rule_id);
  if (!entry || entry.repos < MIN_DISMISSAL_REPOS) return null;
  return {
    penalty: penaltyFor(entry.repos),
    repos: entry.repos,
    reasons: entry.reasons.slice(0, MAX_REASONS_SURFACED),
  };
}

/**
 * Apply an adjustment to a risk score, clamped to {@link NOISE_SCORE_FLOOR}.
 *
 * The floor is what keeps this a re-ordering rather than a disappearance: a
 * finding can be pushed down the list but never to zero, because zero reads as
 * "nothing here" and something is definitely here. A score already at or below
 * the floor is left where it is — a penalty may never RAISE a score, or an
 * `info` finding waived across the fleet would rank above an identical
 * un-waived one (and `factors.noise` would flip positive, contradicting its
 * own "negative contribution" contract).
 */
export function applyNoisePenalty(score: number, adjustment: NoiseAdjustment | null): number {
  if (!adjustment) return score;
  const adjusted = Math.min(score, Math.max(NOISE_SCORE_FLOOR, score - adjustment.penalty));
  return Math.round(adjusted * 10) / 10;
}

/** One line explaining an adjustment, for the report. Deliberately states the
 *  bound as well as the reason — a reader must not infer that we hid anything. */
export function explainNoiseAdjustment(adjustment: NoiseAdjustment): string {
  const reasons = adjustment.reasons.length
    ? ` — ${adjustment.reasons.map((r) => `"${r}"`).join("; ")}`
    : "";
  return (
    `ranked lower: ${adjustment.repos} repos in this org have waived this rule${reasons}. ` +
    "Still reported and still gating — only its position in the ranking changed."
  );
}
