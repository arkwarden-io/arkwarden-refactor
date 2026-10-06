import { createTokenQuota, resolveRunTokenQuota } from "@infraweaver-io/models/tokenQuota";
import { describe, expect, it } from "vitest";
import { reserveTokenLimit } from "#app/agents/quotaReserve";
import { quotaTokens } from "#app/agents/quotaTokens";

// the ceiling the agent run itself is held to under the default quota
const working = () => createTokenQuota(reserveTokenLimit(resolveRunTokenQuota(undefined)).working);

describe("quotaTokens", () => {
  it("weights cache reads at a tenth, everything else in full", () => {
    expect(quotaTokens({ input: 100, output: 50, cacheWrite: 20, cacheRead: 1000 })).toBe(270);
  });

  it("counts reasoning reported apart from output as output", () => {
    expect(
      quotaTokens({ input: 100, output: 50, reasoning: 400, cacheWrite: 20, cacheRead: 1000 }),
    ).toBe(670);
  });

  it("lets a long-context run finish that a 1:1 count stopped", () => {
    // GCPGoat Remediate (sandbox case-59): stopped at 8.5M billable tokens after
    // four minutes of ordinary progress, almost all of it cache reads
    const quota = working();
    const usage = { input: 400, output: 60_000, cacheWrite: 380_000, cacheRead: 8_100_000 };
    expect(quota.observe("run", quotaTokens(usage))).toBe(false);
    const oneForOne = usage.input + usage.output + usage.cacheWrite + usage.cacheRead;
    expect(working().observe("run", oneForOne)).toBe(true);
  });

  it("still stops a run that keeps going", () => {
    const quota = working();
    const runaway = { input: 0, output: 2_000_000, cacheWrite: 3_000_000, cacheRead: 60_000_000 };
    expect(quota.observe("run", quotaTokens(runaway))).toBe(true);
  });
});
