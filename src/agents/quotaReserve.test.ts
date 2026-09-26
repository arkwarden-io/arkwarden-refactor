import { describe, expect, it } from "vitest";
import {
  buildGracePrompt,
  buildGraceQuotas,
  buildRunQuotas,
  GRACE_RESERVE_FRACTION,
  hasGraceReserve,
  MIN_GRACE_TOKEN_RESERVE,
  MIN_RESERVABLE_COST_USD,
  MIN_RESERVABLE_TOKENS,
  reserveCostLimit,
  reserveTokenLimit,
  shouldRunGraceTurn,
} from "#app/agents/quotaReserve";

describe("reserveTokenLimit", () => {
  // cache reads are billed, so each resumed call costs about the whole context
  // again; a bare 5% of the 10M default (500k) could not cover even one call at
  // the 500k compaction window
  it("holds back at least the context-sized floor", () => {
    expect(reserveTokenLimit(10_000_000)).toEqual({
      working: 10_000_000 - MIN_GRACE_TOKEN_RESERVE,
      full: 10_000_000,
      reserved: true,
    });
  });

  it("holds back the reserve fraction once it passes the floor", () => {
    const r = reserveTokenLimit(40_000_000);
    expect(r.full - r.working).toBe(40_000_000 * GRACE_RESERVE_FRACTION);
  });

  it("never reserves more than a quarter of the ceiling", () => {
    for (const limit of [MIN_RESERVABLE_TOKENS, 7_000_000, 10_000_000, 100_000_000]) {
      const r = reserveTokenLimit(limit);
      expect(r.full - r.working, `limit ${limit}`).toBeLessThanOrEqual(limit / 4);
      expect(r.full - r.working, `limit ${limit}`).toBeGreaterThanOrEqual(MIN_GRACE_TOKEN_RESERVE);
    }
  });

  // the property that makes this a reserve and not an overdraft
  it("never lets the working ceiling reach the full one", () => {
    for (const limit of [6_000_000, 6_000_001, 10_000_000, 999_999_999]) {
      const r = reserveTokenLimit(limit);
      expect(r.working, `limit ${limit}`).toBeLessThan(r.full);
      expect(r.full, `limit ${limit}`).toBe(limit);
    }
  });

  it("treats 0 as unlimited and reserves nothing", () => {
    expect(reserveTokenLimit(0)).toEqual({ working: 0, full: 0, reserved: false });
  });

  it("leaves a deliberately tiny ceiling whole", () => {
    const r = reserveTokenLimit(MIN_RESERVABLE_TOKENS - 1);
    expect(r.reserved).toBe(false);
    expect(r.working).toBe(MIN_RESERVABLE_TOKENS - 1);
  });

  it("reserves at exactly the minimum reservable ceiling", () => {
    expect(reserveTokenLimit(MIN_RESERVABLE_TOKENS).reserved).toBe(true);
  });

  it("returns whole tokens", () => {
    expect(Number.isInteger(reserveTokenLimit(123_456_789).working)).toBe(true);
  });
});

describe("reserveCostLimit", () => {
  it("holds back the reserve fraction and rounds to whole cents", () => {
    expect(reserveCostLimit(200)).toEqual({ working: 190, full: 200, reserved: true });
    expect(reserveCostLimit(9.99).working).toBe(9.49);
  });

  it("treats 0 as unlimited", () => {
    expect(reserveCostLimit(0).reserved).toBe(false);
  });

  it("leaves a ceiling below the minimum whole", () => {
    const r = reserveCostLimit(MIN_RESERVABLE_COST_USD - 0.01);
    expect(r.reserved).toBe(false);
    expect(r.working).toBe(MIN_RESERVABLE_COST_USD - 0.01);
  });

  it("never produces a working ceiling at or above the full one", () => {
    for (const limit of [1, 1.01, 5, 200, 1000]) {
      const r = reserveCostLimit(limit);
      if (r.reserved) expect(r.working, `limit ${limit}`).toBeLessThan(limit);
      expect(r.full, `limit ${limit}`).toBe(limit);
    }
  });
});

describe("buildRunQuotas", () => {
  it("bounds the run by the working ceiling, not the operator's", () => {
    const q = buildRunQuotas(10_000_000, 200);
    expect(q.token.limit).toBe(8_500_000);
    expect(q.cost.limit).toBe(190);
    expect(hasGraceReserve(q)).toBe(true);
  });

  // the package's sentence reports the ceiling the quota was built with, which
  // here is the WORKING one — "$190 of $190" against an input set to 200
  it("names the operator's ceiling when the working quota trips", () => {
    const q = buildRunQuotas(10_000_000, 200);
    q.cost.observe("main", 190);
    q.token.observe("main", 8_500_000);
    expect(q.cost.exhausted()).toBe(true);
    expect(q.cost.gap()).toContain("working ceiling: `max_run_cost_usd` is $200.00");
    expect(q.token.gap()).toContain("working ceiling: `max_run_tokens` is 10,000,000");
  });

  it("leaves the sentence alone when nothing was reserved", () => {
    const q = buildRunQuotas(1_000, 0.5);
    q.cost.observe("main", 1);
    expect(q.cost.gap()).not.toContain("working ceiling");
  });

  it("has no reserve when both ceilings are unlimited", () => {
    expect(hasGraceReserve(buildRunQuotas(0, 0))).toBe(false);
  });

  it("has a reserve when the only ceiling that is set was reserved from", () => {
    expect(hasGraceReserve(buildRunQuotas(10_000_000, 0))).toBe(true);
    expect(hasGraceReserve(buildRunQuotas(0, 200))).toBe(true);
  });

  // a 0 quota means UNLIMITED, so a ceiling too small to reserve from would
  // hand the grace turn an unbounded quota on that axis
  it("refuses the grace turn when any set ceiling could not be reserved from", () => {
    expect(hasGraceReserve(buildRunQuotas(10_000_000, 0.5))).toBe(false);
    expect(hasGraceReserve(buildRunQuotas(1_000, 200))).toBe(false);
  });

  it("never hands the grace turn an unbounded quota on a ceiling the operator set", () => {
    // every case here HAS a reserve — a case without one would skip the
    // assertions below and pass vacuously
    for (const [tokens, cost] of [
      [10_000_000, 200],
      [10_000_000, 0],
      [0, 200],
      [MIN_RESERVABLE_TOKENS, MIN_RESERVABLE_COST_USD],
    ] as const) {
      const q = buildRunQuotas(tokens, cost);
      expect(hasGraceReserve(q), `tokens ${tokens} cost ${cost}`).toBe(true);
      const grace = buildGraceQuotas(q)!;
      if (tokens > 0) expect(grace.token.limit, `tokens ${tokens}`).toBeGreaterThan(0);
      if (cost > 0) expect(grace.cost.limit, `cost ${cost}`).toBeGreaterThan(0);
    }
  });
});

describe("buildGraceQuotas", () => {
  // THE property. A fresh quota counts only its own turn, so sizing it at the
  // full ceiling would let the grace turn spend the entire budget a second time.
  it("sizes the grace turn at the reserve, so the two bounds SUM to the ceiling", () => {
    const q = buildRunQuotas(10_000_000, 200);
    const grace = buildGraceQuotas(q)!;
    expect(grace.token.limit).toBe(1_500_000);
    expect(grace.cost.limit).toBe(10);
    expect(q.token.limit + grace.token.limit).toBe(10_000_000);
    expect(q.cost.limit + grace.cost.limit).toBe(200);
  });

  it("never lets the two bounds exceed the operator's ceiling", () => {
    for (const [tokens, cost] of [
      [10_000_000, 200],
      [123_457, 9.99],
      [100_000, 1],
      [5_000_000, 37.5],
    ] as const) {
      const q = buildRunQuotas(tokens, cost);
      const grace = buildGraceQuotas(q)!;
      expect(q.token.limit + grace.token.limit, `tokens ${tokens}`).toBeLessThanOrEqual(tokens);
      expect(q.cost.limit + grace.cost.limit, `cost ${cost}`).toBeLessThanOrEqual(cost);
    }
  });

  // a quota that has already reported "exceeded" would refuse the grace turn on
  // its first observation, which is the whole point of building fresh objects
  it("is a fresh quota, not the tripped one", () => {
    const q = buildRunQuotas(10_000_000, 200);
    q.token.observe("main", { input: 9_999_999, output: 0, cacheRead: 0, cacheWrite: 0 });
    const grace = buildGraceQuotas(q)!;
    expect(grace.token).not.toBe(q.token);
  });

  // Claude Code charges cost only on a spawn's terminal event, so the working
  // quota can land well past its ceiling. A reserve sized in advance would then
  // spend on top of that — $240 + $10 against a $200 maximum.
  it("shrinks the grace bound to what is left when the run overshot its working ceiling", () => {
    const q = buildRunQuotas(10_000_000, 200);
    q.cost.observe("main", 195.5);
    q.token.observe("main", 9_000_000);
    const grace = buildGraceQuotas(q)!;
    expect(grace.cost.limit).toBe(4.5);
    expect(grace.token.limit).toBe(1_000_000);
  });

  it("refuses the grace turn when the run already spent the operator's whole ceiling", () => {
    const overCost = buildRunQuotas(10_000_000, 200);
    overCost.cost.observe("main", 240);
    expect(buildGraceQuotas(overCost)).toBeNull();

    const overTokens = buildRunQuotas(10_000_000, 200);
    overTokens.token.observe("main", 10_000_000);
    expect(buildGraceQuotas(overTokens)).toBeNull();
  });

  // headroom under a cent would floor to 0, which the quota reads as UNLIMITED
  it("refuses rather than build an unlimited quota from sub-cent headroom", () => {
    const q = buildRunQuotas(10_000_000, 200);
    q.cost.observe("main", 199.999);
    expect(buildGraceQuotas(q)).toBeNull();
  });

  it("is unlimited when there was no ceiling to exceed", () => {
    const grace = buildGraceQuotas(buildRunQuotas(0, 0))!;
    expect(grace.token.limit).toBe(0);
    expect(grace.cost.limit).toBe(0);
  });
});

describe("buildGracePrompt", () => {
  it("forbids further analysis and carries the caller's nudge", () => {
    const prompt = buildGracePrompt("call create_pull_request_review now");
    expect(prompt).toContain("FINAL turn");
    expect(prompt).toMatch(/Do NOT read further files/);
    expect(prompt).toContain("call create_pull_request_review now");
  });
});

describe("shouldRunGraceTurn", () => {
  const ok = {
    stopReason: "quota" as const,
    hasReserve: true,
    canResume: true,
    unsubmitted: "Review",
  };

  it("fires when the budget ran out with a deliverable still unsent", () => {
    expect(shouldRunGraceTurn(ok)).toBe(true);
  });

  // resuming a crashed agent is how one broken run becomes two
  it("does not fire for a failure that is not a budget stop", () => {
    expect(shouldRunGraceTurn({ ...ok, stopReason: undefined })).toBe(false);
  });

  it("does not fire with no reserve to spend", () => {
    expect(shouldRunGraceTurn({ ...ok, hasReserve: false })).toBe(false);
  });

  // a fresh session would re-do the analysis it has no budget for
  it("does not fire when the session cannot be continued", () => {
    expect(shouldRunGraceTurn({ ...ok, canResume: false })).toBe(false);
  });

  it("does not fire when nothing is missing", () => {
    expect(shouldRunGraceTurn({ ...ok, unsubmitted: null })).toBe(false);
  });
});
