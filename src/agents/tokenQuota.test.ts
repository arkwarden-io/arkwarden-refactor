import { describe, expect, it } from "vitest";
import {
  billableTokens,
  createTokenQuota,
  DEFAULT_RUN_TOKEN_QUOTA,
  parseRunTokenQuota,
  RUN_TOKEN_QUOTA_INPUT,
  resolveRunTokenQuota,
  unlimitedTokenQuota,
} from "#app/agents/tokenQuota";

describe("billableTokens", () => {
  it("sums every component — cache reads are work too", () => {
    expect(billableTokens({ input: 10, output: 5, cacheRead: 100, cacheWrite: 20 })).toBe(135);
  });

  it("treats missing components as zero", () => {
    expect(billableTokens({})).toBe(0);
    expect(billableTokens({ output: 7 })).toBe(7);
  });

  /** The numbers come from a provider response, not from us. */
  it("drops values a provider should never have sent", () => {
    expect(billableTokens({ input: -5, output: 10 })).toBe(10);
    expect(billableTokens({ input: Number.NaN, output: 10 })).toBe(10);
    expect(billableTokens({ input: Number.POSITIVE_INFINITY, output: 10 })).toBe(10);
  });
});

describe("createTokenQuota", () => {
  it("charges the increase, not the reported total", () => {
    const q = createTokenQuota(1000);
    q.observe("a", { output: 100 });
    expect(q.used()).toBe(100);
    q.observe("a", { output: 250 });
    expect(q.used()).toBe(250);
  });

  /**
   * THE DOUBLE-COUNT THIS PREVENTS. Claude Code accumulates per-message usage
   * and then replaces the running total with the authoritative figure from the
   * terminal `result` event. A `+=` over those reports would charge the run
   * roughly twice and trip the quota on a perfectly healthy run.
   */
  it("does not double-count a harness that replaces its running total", () => {
    const q = createTokenQuota(1000);
    q.observe("attempt-1", { input: 40, output: 60 }); // accumulated per-message
    q.observe("attempt-1", { input: 40, output: 60 }); // authoritative result event
    expect(q.used()).toBe(100);
  });

  it("never decreases when a source reports a smaller total", () => {
    const q = createTokenQuota(1000);
    q.observe("a", { output: 300 });
    q.observe("a", { output: 10 });
    expect(q.used()).toBe(300);
  });

  it("sums independent sources — a retry starts a fresh accumulator", () => {
    const q = createTokenQuota(1000);
    q.observe("attempt-1", { output: 300 });
    q.observe("attempt-2", { output: 200 });
    expect(q.used()).toBe(500);
  });

  it("accepts a pre-summed total as well as components", () => {
    const q = createTokenQuota(1000);
    expect(q.observe("a", 400)).toBe(false);
    expect(q.used()).toBe(400);
  });

  it("reports exhaustion from observe() and from exhausted()", () => {
    const q = createTokenQuota(500);
    expect(q.observe("a", { output: 499 })).toBe(false);
    expect(q.exhausted()).toBe(false);
    expect(q.observe("a", { output: 500 })).toBe(true);
    expect(q.exhausted()).toBe(true);
  });

  /**
   * A quota that could un-exhaust would let a stopped run resume: the terminal
   * `result` event sometimes carries a figure lower than the accumulated one,
   * and that must not reopen a run we already decided to stop.
   */
  it("latches — a later smaller figure cannot un-exhaust it", () => {
    const q = createTokenQuota(100);
    q.observe("a", { output: 150 });
    expect(q.exhausted()).toBe(true);
    q.observe("b", { output: 1 });
    expect(q.exhausted()).toBe(true);
  });

  it("gap() names the numbers, says the results are incomplete, and names the input", () => {
    const q = createTokenQuota(1000);
    q.observe("a", { output: 1200 });
    const gap = q.gap();
    expect(gap).toContain("1,200");
    expect(gap).toContain("1,000");
    expect(gap).toContain("INCOMPLETE");
    expect(gap).toContain(RUN_TOKEN_QUOTA_INPUT);
  });

  /** `0` is the explicit opt-out; every other route must reach a real bound. */
  it("degrades to unlimited only for a non-positive limit", () => {
    expect(createTokenQuota(0).limit).toBe(0);
    expect(createTokenQuota(-1).limit).toBe(0);
    expect(createTokenQuota(Number.NaN).limit).toBe(0);
    expect(createTokenQuota(1).limit).toBe(1);
  });
});

describe("unlimitedTokenQuota", () => {
  it("still counts, but never trips", () => {
    const q = unlimitedTokenQuota();
    expect(q.observe("a", { output: 10_000_000_000 })).toBe(false);
    expect(q.exhausted()).toBe(false);
    expect(q.used()).toBe(10_000_000_000);
    expect(q.gap()).toBe("");
  });
});

describe("parseRunTokenQuota / resolveRunTokenQuota", () => {
  it("parses a non-negative integer, including the 0 opt-out", () => {
    expect(parseRunTokenQuota("500000")).toBe(500_000);
    expect(parseRunTokenQuota(" 42 ")).toBe(42);
    expect(parseRunTokenQuota("0")).toBe(0);
    // underscores, because `10_000_000` is much harder to miscount than `10000000`
    expect(parseRunTokenQuota("10_000_000")).toBe(10_000_000);
  });

  /**
   * A bare `parseInt` — which the neighbouring input parsers use — reads
   * `"1e6"` as `1` and `"5.5"` as `5`. For `max_prs` that is surprising; for a
   * token quota it is an outage, because a one-token limit aborts every run at
   * the first message. These must reach the default instead.
   */
  it("rejects prefix-parseable strings that would become a tiny quota", () => {
    expect(parseRunTokenQuota("1e6")).toBeUndefined();
    expect(parseRunTokenQuota("5.5")).toBeUndefined();
    expect(parseRunTokenQuota("10 million")).toBeUndefined();
    expect(resolveRunTokenQuota(parseRunTokenQuota("1e6"))).toBe(DEFAULT_RUN_TOKEN_QUOTA);
  });

  /**
   * The load-bearing case: a typo must fall back to the DEFAULT, never to
   * unlimited. `parseRunTokenQuota` returning undefined and `0` meaning
   * unlimited are deliberately different values for that reason.
   */
  it("returns undefined for anything unparseable, so the default applies", () => {
    for (const raw of [undefined, "", "   ", "lots", "-5", "1e6", "5.5"]) {
      expect(parseRunTokenQuota(raw), `raw=${JSON.stringify(raw)}`).toBeUndefined();
    }
    expect(resolveRunTokenQuota(parseRunTokenQuota("lots"))).toBe(DEFAULT_RUN_TOKEN_QUOTA);
    expect(resolveRunTokenQuota(parseRunTokenQuota(undefined))).toBe(DEFAULT_RUN_TOKEN_QUOTA);
    // …while an explicit 0 survives resolution as the opt-out.
    expect(resolveRunTokenQuota(parseRunTokenQuota("0"))).toBe(0);
  });

  it("defaults to a bound that is on, not off", () => {
    expect(DEFAULT_RUN_TOKEN_QUOTA).toBeGreaterThan(0);
    expect(createTokenQuota(resolveRunTokenQuota(undefined)).limit).toBe(DEFAULT_RUN_TOKEN_QUOTA);
  });
});
