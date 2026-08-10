/**
 * `terraform/cost.ts` — infracost breakdown parsing, per-resource costs, the
 * delta and its escalation band. Migrated verbatim from the
 * `mcp/terraform.test.ts` monolith (E12).
 */

import { describe, expect, it } from "vitest";
import {
  classifyCostEscalation,
  computeCostDelta,
  parseInfracostBreakdown,
  parseInfracostResources,
} from "#app/mcp/terraform/cost";

describe("classifyCostEscalation", () => {
  it("escalates when the increase meets or exceeds the threshold", () => {
    expect(classifyCostEscalation(50, 25).escalate).toBe(true);
    expect(classifyCostEscalation(25, 25).escalate).toBe(true);
  });

  it("does not escalate below the threshold, on a decrease, or with no threshold", () => {
    expect(classifyCostEscalation(10, 25).escalate).toBe(false);
    expect(classifyCostEscalation(-30, 25).escalate).toBe(false);
    expect(classifyCostEscalation(100, undefined).escalate).toBe(false);
    expect(classifyCostEscalation(null, 25).escalate).toBe(false);
  });
});

describe("parseInfracostResources (resource-level cost breakdown)", () => {
  it("extracts and sorts per-resource monthly costs (most expensive first)", () => {
    const json = JSON.stringify({
      projects: [
        {
          breakdown: {
            resources: [
              { name: "aws_instance.web", monthlyCost: "12.40" },
              { name: "aws_db_instance.db", monthlyCost: "120.00" },
              { name: "aws_s3_bucket.logs", monthlyCost: null },
              { name: "aws_iam_role.r", monthlyCost: "0" },
            ],
          },
        },
      ],
    });
    expect(parseInfracostResources(json)).toEqual([
      { name: "aws_db_instance.db", monthlyCost: 120 },
      { name: "aws_instance.web", monthlyCost: 12.4 },
    ]);
  });

  it("tolerates empty / malformed input", () => {
    expect(parseInfracostResources("")).toEqual([]);
    expect(parseInfracostResources("not json")).toEqual([]);
    expect(parseInfracostResources(JSON.stringify({ projects: [] }))).toEqual([]);
  });
});

describe("parseInfracostBreakdown", () => {
  it("parses the decimal-string totalMonthlyCost and currency", () => {
    const json = JSON.stringify({ currency: "USD", totalMonthlyCost: "123.45" });
    expect(parseInfracostBreakdown(json)).toEqual({ totalMonthlyCost: 123.45, currency: "USD" });
  });

  it("accepts a numeric totalMonthlyCost and a non-USD currency", () => {
    const json = JSON.stringify({ currency: "GBP", totalMonthlyCost: 10 });
    expect(parseInfracostBreakdown(json)).toEqual({ totalMonthlyCost: 10, currency: "GBP" });
  });

  it("yields null cost (not 0) when nothing is priced, defaulting currency to USD", () => {
    expect(parseInfracostBreakdown(JSON.stringify({}))).toEqual({
      totalMonthlyCost: null,
      currency: "USD",
    });
    expect(parseInfracostBreakdown(JSON.stringify({ totalMonthlyCost: null }))).toEqual({
      totalMonthlyCost: null,
      currency: "USD",
    });
  });

  it("treats empty output as no breakdown", () => {
    expect(parseInfracostBreakdown("")).toEqual({ totalMonthlyCost: null, currency: "USD" });
  });
});

describe("computeCostDelta", () => {
  it("reports an increase, rounded to cents", () => {
    expect(
      computeCostDelta(
        { totalMonthlyCost: 100, currency: "USD" },
        { totalMonthlyCost: 112.405, currency: "USD" },
      ),
    ).toEqual({
      currency: "USD",
      baselineMonthly: 100,
      currentMonthly: 112.405,
      deltaMonthly: 12.41,
      direction: "increase",
    });
  });

  it("reports a decrease", () => {
    const d = computeCostDelta(
      { totalMonthlyCost: 50, currency: "USD" },
      { totalMonthlyCost: 40, currency: "USD" },
    );
    expect(d.deltaMonthly).toBe(-10);
    expect(d.direction).toBe("decrease");
  });

  it("reports no-change when costs are equal", () => {
    const d = computeCostDelta(
      { totalMonthlyCost: 7, currency: "USD" },
      { totalMonthlyCost: 7, currency: "USD" },
    );
    expect(d.deltaMonthly).toBe(0);
    expect(d.direction).toBe("no-change");
  });

  it("is unknown when there is no baseline", () => {
    expect(computeCostDelta(null, { totalMonthlyCost: 30, currency: "USD" })).toEqual({
      currency: "USD",
      baselineMonthly: null,
      currentMonthly: 30,
      deltaMonthly: null,
      direction: "unknown",
    });
  });

  it("is unknown when either side is unpriced, and falls back to the baseline currency", () => {
    expect(
      computeCostDelta(
        { totalMonthlyCost: 5, currency: "GBP" },
        { totalMonthlyCost: null, currency: "" },
      ),
    ).toMatchObject({ currency: "GBP", deltaMonthly: null, direction: "unknown" });
  });
});

describe("computeCostDelta (currency fallback)", () => {
  it("defaults to USD when neither side carries a currency", () => {
    const d = computeCostDelta(null, { totalMonthlyCost: 5, currency: "" });
    expect(d.currency).toBe("USD");
  });
});
