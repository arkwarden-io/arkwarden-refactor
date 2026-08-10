/**
 * COST-1 — the AWS price generator's pure half.
 *
 * Worth testing on its own because this is where a *silently wrong* number
 * enters the product. The snapshot it writes is compiled into the Action and
 * ends up inside a signed evidence bundle, so a selector that quietly matches
 * the wrong meter does not fail anywhere — it just publishes a different price
 * than the one a customer can look up.
 */
import { describe, expect, it } from "vitest";
import {
  type BulkRow,
  flattenOffer,
  renderSnapshotModule,
  resolveSelectors,
} from "../scripts/generate-aws-price-snapshot.ts";

const OFFER = {
  products: {
    ALB: {
      sku: "ALB",
      attributes: {
        usagetype: "EUW2-LoadBalancerUsage",
        operation: "LoadBalancing:Application",
      },
    },
    NLB: {
      sku: "NLB",
      attributes: { usagetype: "EUW2-LoadBalancerUsage", operation: "LoadBalancing:Network" },
    },
    LCU: {
      sku: "LCU",
      attributes: { usagetype: "EUW2-LCUUsage", operation: "LoadBalancing:Application" },
    },
  },
  terms: {
    OnDemand: {
      ALB: { t1: { priceDimensions: { d1: { unit: "Hrs", pricePerUnit: { USD: "0.02646" } } } } },
      NLB: { t1: { priceDimensions: { d1: { unit: "Hrs", pricePerUnit: { USD: "0.02646" } } } } },
      LCU: {
        t1: { priceDimensions: { d1: { unit: "LCU-Hrs", pricePerUnit: { USD: "0.0084" } } } },
      },
    },
  },
};

const selector = (over: Partial<Parameters<typeof resolveSelectors>[0][number]> = {}) => ({
  key: "elb-application",
  offer: "AWSELB",
  usagetype: "EUW2-LoadBalancerUsage",
  operation: "LoadBalancing:Application",
  unit: "hrs",
  ...over,
});

describe("flattenOffer", () => {
  it("pairs each product's attributes with its on-demand rate, unit lower-cased", () => {
    const rows = flattenOffer(OFFER, "USD");
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.operation === "LoadBalancing:Network")).toEqual({
      usagetype: "EUW2-LoadBalancerUsage",
      operation: "LoadBalancing:Network",
      unit: "hrs",
      price: 0.02646,
    });
  });

  it("drops a dimension with no rate in the requested currency rather than coercing NaN", () => {
    expect(flattenOffer(OFFER, "GBP")).toEqual([]);
  });
});

describe("resolveSelectors", () => {
  const rows = new Map([["AWSELB", flattenOffer(OFFER, "USD")]]);

  it("resolves an exact (usagetype, operation, unit) match", () => {
    const { prices, unresolved } = resolveSelectors([selector()], rows);
    expect(unresolved).toEqual([]);
    expect(prices["elb-application"]).toBe(0.02646);
  });

  /**
   * The discriminator that matters: ALB, NLB and GLB SHARE a usagetype and are
   * told apart only by `operation`. A selector matching on usagetype alone would
   * silently price a Gateway load balancer at the Application rate — a wrong
   * number that nothing downstream could detect.
   */
  it("tells apart meters that differ only by operation", () => {
    const { prices } = resolveSelectors(
      [selector(), selector({ key: "elb-network", operation: "LoadBalancing:Network" })],
      rows,
    );
    expect(Object.keys(prices).sort()).toEqual(["elb-application", "elb-network"]);
  });

  it("never matches the usage-metered LCU line as if it were the hourly one", () => {
    const { prices, unresolved } = resolveSelectors(
      [selector({ key: "lcu", usagetype: "EUW2-LCUUsage" })],
      rows,
    );
    // the LCU row exists, but its unit is LCU-Hrs, so the hourly selector misses.
    expect(prices).toEqual({});
    expect(unresolved).toHaveLength(1);
  });

  it("reports an unmatched selector instead of dropping it silently", () => {
    const { unresolved } = resolveSelectors([selector({ key: "gone", operation: "Nope" })], rows);
    expect(unresolved[0]).toContain("gone");
  });

  it("treats duplicate rows carrying the SAME rate as one meter", () => {
    // AWS repeats a meter across product variants; identical prices are not
    // ambiguity, and failing on them would make the generator unrunnable.
    const dup: BulkRow[] = [...flattenOffer(OFFER, "USD"), ...flattenOffer(OFFER, "USD")];
    const { prices, unresolved } = resolveSelectors([selector()], new Map([["AWSELB", dup]]));
    expect(unresolved).toEqual([]);
    expect(prices["elb-application"]).toBe(0.02646);
  });

  it("refuses to guess when two rows carry DIFFERENT rates", () => {
    const conflicting: BulkRow[] = [
      ...flattenOffer(OFFER, "USD"),
      {
        usagetype: "EUW2-LoadBalancerUsage",
        operation: "LoadBalancing:Application",
        unit: "hrs",
        price: 0.9,
      },
    ];
    const { prices, unresolved } = resolveSelectors(
      [selector()],
      new Map([["AWSELB", conflicting]]),
    );
    expect(prices).toEqual({});
    expect(unresolved[0]).toContain("2 distinct rates");
  });

  it("ignores a zero rate — a $0.00 row is a placeholder, not a price", () => {
    const zeroed: BulkRow[] = [
      {
        usagetype: "EUW2-LoadBalancerUsage",
        operation: "LoadBalancing:Application",
        unit: "hrs",
        price: 0,
      },
    ];
    expect(resolveSelectors([selector()], new Map([["AWSELB", zeroed]])).unresolved).toHaveLength(
      1,
    );
  });
});

describe("renderSnapshotModule", () => {
  it("emits key-sorted, deterministic output so a no-op refresh has no diff", () => {
    const a = renderSnapshotModule({ b: 2, a: 1 }, "2026-08-02", {
      region: "eu-west-2",
      currency: "USD",
    });
    expect(a).toBe(
      renderSnapshotModule({ a: 1, b: 2 }, "2026-08-02", {
        region: "eu-west-2",
        currency: "USD",
      }),
    );
    expect(a.indexOf('"a"')).toBeLessThan(a.indexOf('"b"'));
    expect(a).toContain('AWS_PRICE_FETCHED_AT = "2026-08-02"');
    expect(a).toContain("do not edit by hand");
  });
});
