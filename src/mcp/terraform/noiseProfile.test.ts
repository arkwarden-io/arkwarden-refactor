import { describe, expect, it } from "vitest";
import {
  applyNoisePenalty,
  coerceNoiseProfile,
  EMPTY_NOISE_PROFILE,
  explainNoiseAdjustment,
  MAX_NOISE_PENALTY,
  MIN_DISMISSAL_REPOS,
  NOISE_SCORE_FLOOR,
  type NoiseProfile,
  noiseAdjustmentFor,
} from "#app/mcp/terraform/noiseProfile";
import { scoreConcern, topRisks } from "#app/mcp/terraform/risk";
import { buildConcern, type Concern, type Severity } from "#app/mcp/terraform/types";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    ...buildConcern({
      source: "checkov",
      rule: "CKV_AWS_18",
      file: "main.tf",
      line: 1,
      severity: "medium",
      category: "security",
      evidence: "S3 bucket has no access logging",
      remediation_hint: "enable access logging",
    }),
    ...overrides,
  };
}

/** A profile where `rule` has been waived by `repos` distinct repos. */
function profileOf(rule: string, repos: number, reasons: string[] = []): NoiseProfile {
  return coerceNoiseProfile([{ rule, repos, reasons }]);
}

describe("coerceNoiseProfile", () => {
  it("reads a well-formed wire payload", () => {
    const p = coerceNoiseProfile([
      { rule: "checkov:CKV_AWS_18", repos: 4, reasons: ["platform team owns logging"] },
    ]);
    expect(p.get("checkov:CKV_AWS_18")).toEqual({
      rule: "checkov:CKV_AWS_18",
      repos: 4,
      reasons: ["platform team owns logging"],
    });
  });

  /**
   * This blob reorders a security report, so anything unrecognisable must
   * produce NO adjustment rather than a plausible-looking one. A defaulted
   * `repos: 1` or a coerced string count would be a silent ranking change
   * driven by malformed input.
   */
  it("drops every malformed entry instead of defaulting it", () => {
    const p = coerceNoiseProfile([
      null,
      "nope",
      42,
      {},
      { rule: "" },
      { rule: "   " },
      { rule: "a" }, // no repos
      { rule: "b", repos: "4" }, // repos not a number
      { rule: "c", repos: 2.5 }, // not an integer
      { rule: "d", repos: 0 },
      { rule: "e", repos: -3 },
      { rule: "f", repos: Number.NaN },
    ]);
    expect(p.size).toBe(0);
  });

  it("is empty for anything that is not an array", () => {
    for (const raw of [undefined, null, {}, "x", 7]) {
      expect(coerceNoiseProfile(raw).size, `raw=${JSON.stringify(raw)}`).toBe(0);
    }
  });

  it("keeps only string reasons, trimmed and deduped", () => {
    const p = coerceNoiseProfile([
      { rule: "r", repos: 3, reasons: ["  same  ", "same", 5, null, "", "   ", "other"] },
    ]);
    expect(p.get("r")?.reasons).toEqual(["same", "other"]);
  });

  it("tolerates a missing reasons array", () => {
    expect(coerceNoiseProfile([{ rule: "r", repos: 3 }]).get("r")?.reasons).toEqual([]);
  });
});

describe("noiseAdjustmentFor", () => {
  it("needs more than one team before it treats a rule as fleet noise", () => {
    for (let repos = 1; repos < MIN_DISMISSAL_REPOS; repos++) {
      const p = profileOf("checkov:CKV_AWS_18", repos);
      expect(noiseAdjustmentFor(concern(), p), `repos=${repos}`).toBeNull();
    }
    expect(
      noiseAdjustmentFor(concern(), profileOf("checkov:CKV_AWS_18", MIN_DISMISSAL_REPOS)),
    ).not.toBeNull();
  });

  /**
   * THE INVARIANT THAT MATTERS MOST. If a fleet-wide waiver could down-rank a
   * critical, then getting a rule waived across an org would become a way to
   * bury the most serious findings — the learning loop would be an attack path.
   * A repeatedly-waived critical is a governance problem and should stay loud.
   */
  it("never down-ranks a critical or high, however many repos waived it", () => {
    for (const severity of ["critical", "high"] as Severity[]) {
      const p = profileOf("checkov:CKV_AWS_18", 500);
      expect(noiseAdjustmentFor(concern({ severity }), p), severity).toBeNull();
    }
    // …while the tail it IS allowed to reorder still adjusts
    for (const severity of ["medium", "low", "info"] as Severity[]) {
      const p = profileOf("checkov:CKV_AWS_18", 500);
      expect(noiseAdjustmentFor(concern({ severity }), p), severity).not.toBeNull();
    }
  });

  it("returns null — not a zero penalty — when nothing applies", () => {
    expect(noiseAdjustmentFor(concern(), EMPTY_NOISE_PROFILE)).toBeNull();
    expect(noiseAdjustmentFor(concern(), profileOf("some:other-rule", 9))).toBeNull();
  });

  it("carries the repo count and the org's own reasons", () => {
    const adj = noiseAdjustmentFor(
      concern(),
      profileOf("checkov:CKV_AWS_18", 6, ["logging is central", "accepted by risk board"]),
    );
    expect(adj?.repos).toBe(6);
    expect(adj?.reasons).toEqual(["logging is central", "accepted by risk board"]);
  });

  it("truncates the reasons so the finding's own text is not buried", () => {
    const many = ["a", "b", "c", "d", "e"];
    expect(
      noiseAdjustmentFor(concern(), profileOf("checkov:CKV_AWS_18", 9, many))?.reasons,
    ).toHaveLength(3);
  });

  /** Logarithmic, so a big fleet can't drive every rule to the floor: the step
   *  from 3→4 repos must be real, and 20→200 must be negligible. */
  it("saturates rather than scaling with fleet size", () => {
    const at = (repos: number) =>
      noiseAdjustmentFor(concern(), profileOf("checkov:CKV_AWS_18", repos))?.penalty ?? 0;
    expect(at(4)).toBeGreaterThan(at(3));
    expect(at(200)).toBeLessThanOrEqual(MAX_NOISE_PENALTY);
    expect(at(200)).toBe(at(20));
    // monotonic all the way up
    let prev = 0;
    for (const n of [3, 4, 6, 10, 20, 100]) {
      expect(at(n)).toBeGreaterThanOrEqual(prev);
      prev = at(n);
    }
  });
});

describe("applyNoisePenalty", () => {
  it("is a no-op without an adjustment", () => {
    expect(applyNoisePenalty(6.5, null)).toBe(6.5);
  });

  /**
   * The floor is what makes this a re-ordering rather than a disappearance. A
   * score of zero reads as "nothing here", and something is definitely here.
   */
  it("never pushes a score below the floor", () => {
    const adj = noiseAdjustmentFor(concern(), profileOf("checkov:CKV_AWS_18", 500));
    expect(applyNoisePenalty(1.2, adj)).toBe(NOISE_SCORE_FLOOR);
  });

  /**
   * The floor clamps a DOWNWARD move; it must never move a score UP. A sub-floor
   * score (an `info` concern starts below 1.0) being "penalised" onto the floor
   * would rank the waived finding above an identical un-waived one — a noise
   * penalty acting as a promotion.
   */
  it("never raises a score that already sits at or below the floor", () => {
    const adj = noiseAdjustmentFor(concern(), profileOf("checkov:CKV_AWS_18", 500));
    expect(applyNoisePenalty(0.4, adj)).toBe(0.4);
    expect(applyNoisePenalty(0, adj)).toBe(0);
    expect(applyNoisePenalty(NOISE_SCORE_FLOOR, adj)).toBe(NOISE_SCORE_FLOOR);
  });

  it("keeps a heavily-waived medium above an untouched info", () => {
    const waivedMedium = scoreConcern(
      concern({ severity: "medium" }),
      profileOf("checkov:CKV_AWS_18", 500),
    ).score;
    const cleanInfo = scoreConcern(concern({ severity: "info" }), EMPTY_NOISE_PROFILE).score;
    expect(waivedMedium).toBeGreaterThan(cleanInfo);
  });
});

describe("scoreConcern with a noise profile", () => {
  it("scores identically to today when no profile is supplied", () => {
    const c = concern();
    expect(scoreConcern(c)).toEqual(scoreConcern(c, EMPTY_NOISE_PROFILE));
    expect(scoreConcern(c).factors.noise).toBeUndefined();
  });

  /** `severity + exposure + fixability + noise` must reconstruct `score`, or the
   *  published factors are decoration rather than an explanation. */
  it("reports the penalty ACTUALLY applied, so the factors add up", () => {
    for (const repos of [3, 5, 50]) {
      const r = scoreConcern(concern(), profileOf("checkov:CKV_AWS_18", repos));
      const { severity, exposure, fixability, noise } = r.factors;
      expect(severity + exposure + fixability + (noise ?? 0)).toBeCloseTo(r.score, 5);
    }
  });

  it("reports the clamped penalty when the floor absorbed part of it", () => {
    // an info-severity concern starts BELOW the floor, so no penalty can apply
    // at all: the clamp absorbs everything rather than promoting the score to
    // the floor (a "penalty" that raises a waived finding above an identical
    // un-waived one would invert the whole feature).
    const base = scoreConcern(concern({ severity: "info" }), EMPTY_NOISE_PROFILE).score;
    const r = scoreConcern(concern({ severity: "info" }), profileOf("checkov:CKV_AWS_18", 500));
    expect(r.score).toBe(base);
    const { severity, exposure, fixability, noise } = r.factors;
    expect(severity + exposure + fixability + (noise ?? 0)).toBeCloseTo(r.score, 5);
    // the noise factor is a NEGATIVE contribution or nothing — never a boost.
    expect(noise ?? 0).toBeLessThanOrEqual(0);
    expect(Math.abs(noise ?? 0)).toBeLessThan(MAX_NOISE_PENALTY);
  });

  it("attaches the adjustment so a caller can explain it", () => {
    const r = scoreConcern(concern(), profileOf("checkov:CKV_AWS_18", 4, ["central logging"]));
    expect(r.noise?.repos).toBe(4);
    expect(explainNoiseAdjustment(r.noise!)).toContain("central logging");
  });
});

describe("topRisks with a noise profile", () => {
  const noisy = concern({ id: "a", rule_id: "checkov:CKV_AWS_18", severity: "medium" });
  const quiet = concern({
    id: "b",
    rule_id: "checkov:CKV_AWS_21",
    severity: "medium",
    evidence: "versioning disabled",
  });

  it("reorders the tail once a rule is fleet noise", () => {
    const before = topRisks([noisy, quiet], 5).map((r) => r.concern_id);
    expect(before).toEqual(["a", "b"]); // tie, broken by id

    const after = topRisks([noisy, quiet], 5, profileOf("checkov:CKV_AWS_18", 8)).map(
      (r) => r.concern_id,
    );
    expect(after).toEqual(["b", "a"]);
  });

  /**
   * "Surfaced, reason-logged" is the roadmap's requirement, and it is also what
   * makes the feature reviewable: an unexplained demotion is indistinguishable
   * from a bug.
   */
  it("never demotes silently — the reason rides with the ranked finding", () => {
    const [, demoted] = topRisks([noisy, quiet], 5, profileOf("checkov:CKV_AWS_18", 8, ["ours"]));
    expect(demoted?.noise_reason).toContain("8 repos");
    expect(demoted?.noise_reason).toContain("ours");
    // and it states the bound, so nobody reads a down-rank as a suppression
    expect(demoted?.noise_reason).toContain("Still reported and still gating");
  });

  it("adds no reason field to an unadjusted finding", () => {
    const [top] = topRisks([noisy, quiet], 5, profileOf("checkov:CKV_AWS_18", 8));
    expect(top?.concern_id).toBe("b");
    expect(top).not.toHaveProperty("noise_reason");
  });

  /** Down-ranking must never DROP a concern: the same set comes back, reordered. */
  it("keeps every concern — the count is unchanged", () => {
    const p = profileOf("checkov:CKV_AWS_18", 500);
    expect(topRisks([noisy, quiet], 5, p)).toHaveLength(2);
  });
});
