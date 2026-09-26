/**
 * Regenerates the bundled AWS price snapshot (`src/mcp/terraform/awsPrices.ts`)
 * — the AWS half of the credential-free idle-floor analysis.
 *
 * WHY A SNAPSHOT. Same reason as Azure: scan-time must be OFFLINE with zero
 * egress. The Action runs in the customer's CI and must not phone a pricing API
 * mid-run — it would be flaky, and it would leak which SKUs a customer deploys.
 * Prices are fetched HERE, pinned into a generated module, and shipped inside
 * the Action.
 *
 * SOURCE. The AWS Price List **Bulk** API is public and fully unauthenticated —
 * no key, no account, no `pricing:GetProducts` IAM permission. (The Price List
 * *Query* API would need credentials, which is why this uses the bulk offers.)
 *
 * ⚠️ WHY THESE SERVICES AND NOT `AmazonEC2`. Each selector names an offer whose
 * per-region file is small enough to fetch and parse safely: AWSELB is ~16 KB,
 * AmazonVPC ~76 KB, AmazonEKS ~1 MB. The `AmazonEC2` regional file is **313 MB**
 * — parsing it would need gigabytes of heap for a handful of meters. NAT Gateway
 * (the single most famous AWS idle charge) is priced ONLY in that file, so it
 * comes from the pricing-page feed instead — see {@link FEED_SELECTORS}.
 *
 * Each selector pins an EXACT meter by (offer, usagetype, operation, unit) and
 * must resolve to exactly one row; an ambiguous or missing selector fails the
 * run rather than silently dropping — or worse, silently swapping — a price.
 *
 * - run: `pnpm run gen:aws-prices`
 * - refresh: `.github/workflows/refresh-price-snapshots.yml` (monthly, opens a PR)
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The region the snapshot is priced in, its usagetype prefix, and the currency.
 * London: the product's lead market is the UK public sector, and one region keeps
 * the snapshot small and the published number explainable. The bulk API quotes
 * every region in USD — which is exactly why the idle-floor report keeps a
 * per-provider currency and never sums across them.
 */
export const SNAPSHOT_REGION = "eu-west-2";
export const SNAPSHOT_USAGE_PREFIX = "EUW2";
export const SNAPSHOT_CURRENCY = "USD";
/** How the pricing-page feed names {@link SNAPSHOT_REGION} — the bulk API's own
 *  `location` attribute for it. */
export const SNAPSHOT_LOCATION = "EU (London)";

/** A meter we pin. `key` is the id the idle-floor catalog looks up. */
interface MeterSelector {
  key: string;
  /** bulk-API offer code, e.g. `AWSELB`. */
  offer: string;
  /** `usagetype` attribute, region prefix already applied. */
  usagetype: string;
  /** `operation` attribute — the discriminator between ALB / NLB / GLB, which
   *  share a usagetype. */
  operation: string;
  /** the price dimension's `unit`, lower-cased for comparison (AWS spells it
   *  `Hrs` for ELB/VPC and `Hours` for EKS). */
  unit: string;
}

const P = SNAPSHOT_USAGE_PREFIX;

const SELECTORS: MeterSelector[] = [
  // ── Elastic Load Balancing — the fixed hourly charge, never the LCU line ────
  // LCUs are usage: capacity units consumed. `LoadBalancerUsage` is what a load
  // balancer bills for existing, which is the whole idea of a floor.
  {
    key: "elb-application",
    offer: "AWSELB",
    usagetype: `${P}-LoadBalancerUsage`,
    operation: "LoadBalancing:Application",
    unit: "hrs",
  },
  {
    key: "elb-network",
    offer: "AWSELB",
    usagetype: `${P}-LoadBalancerUsage`,
    operation: "LoadBalancing:Network",
    unit: "hrs",
  },
  {
    key: "elb-gateway",
    offer: "AWSELB",
    usagetype: `${P}-LoadBalancerUsage`,
    operation: "LoadBalancing:Gateway",
    unit: "hrs",
  },
  {
    key: "elb-classic",
    offer: "AWSELB",
    usagetype: `${P}-LoadBalancerUsage`,
    operation: "LoadBalancing",
    unit: "hrs",
  },
  // ── EKS control plane — the STANDARD-support tier ──────────────────────────
  // Extended support costs 5× and starts when a cluster's Kubernetes version
  // ages out. That is a calendar fact, not a configuration one, so the floor
  // takes the standard rate: a lower bound we can defend from the code alone.
  {
    key: "eks-cluster-standard",
    offer: "AmazonEKS",
    usagetype: `${P}-AmazonEKS-Hours:perCluster`,
    operation: "CreateOperation",
    unit: "hours",
  },
  // ── VPC interface endpoint (PrivateLink) — per endpoint, per AZ, per hour ───
  {
    key: "vpc-endpoint-interface",
    offer: "AmazonVPC",
    usagetype: `${P}-VpcEndpoint-Hours`,
    operation: "VpcEndpoint",
    unit: "hrs",
  },
  // ── Site-to-site VPN connection — hourly per connection ─────────────────────
  {
    key: "vpn-connection",
    offer: "AmazonVPC",
    usagetype: `${P}-VPN-Usage-Hours:ipsec.1`,
    operation: "CreateVpnConnection",
    unit: "hrs",
  },
];

/**
 * A meter read from the pricing-page feed rather than a bulk offer.
 *
 * The rate pages on aws.amazon.com render from small per-product feeds under
 * `https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/` — NAT Gateway's is
 * ~5 KB covering every region, against the 313 MB `AmazonEC2` bulk file that is
 * its only other public source. The feed is unauthenticated but undocumented,
 * so it is used ONLY for meters the bulk offers cannot reach at a sane size.
 *
 * What keeps it as exact as a bulk selector: every feed entry's `rateCode` is
 * the bulk API's own `<sku>.<offerTermCode>.<rateCode>`. A selector pins the SKU
 * it was verified against in the bulk offer, and the on-demand term, so the rate
 * cannot quietly move to another product. When AWS re-SKUs a meter the run
 * FAILS, and a human re-verifies the new SKU against the bulk file — e.g.
 * `curl -s <AmazonEC2 regional index.json> | grep -A14 '"<sku>" : {'` must show
 * the usagetype and operation named on the selector — before it is pinned.
 */
interface FeedSelector {
  key: string;
  /** feed path under `meteredUnitMaps/`. */
  feed: string;
  /** bulk-API SKU of the product in {@link SNAPSHOT_REGION}. */
  sku: string;
  /** what one unit buys. Hourly rates can form a floor; per-GB rates never do. */
  per: "hour" | "gb";
}

/** The bulk API's offer-term code for on-demand pricing — the only term priced. */
const ON_DEMAND_TERM = "JRTCKXETXF";

const FEED_SELECTORS: FeedSelector[] = [
  // ── NAT Gateway — `AmazonEC2`, productFamily "NAT Gateway" ──────────────────
  // Verified 2026-09-23 against the bulk offer: D8BXG95NJW6MV3B3 is
  // `EUW2-NatGateway-Hours` / `NatGateway` / Hrs, and ZECE57EY4F96YNAQ is
  // `EUW2-NatGateway-Bytes` / `NatGateway` / GB. The `RegionalNatGateway` SKUs
  // are deliberately not pinned: a regional gateway bills per availability zone
  // it is active in, a count the configuration does not state.
  {
    key: "nat-gateway",
    feed: "ec2/USD/current/natgateway.json",
    sku: "D8BXG95NJW6MV3B3",
    per: "hour",
  },
  {
    key: "nat-gateway-data-processed",
    feed: "ec2/USD/current/natgateway.json",
    sku: "ZECE57EY4F96YNAQ",
    per: "gb",
  },
];

interface BulkProduct {
  sku: string;
  productFamily?: string;
  attributes?: Record<string, string>;
}
interface BulkPriceDimension {
  unit: string;
  pricePerUnit: Record<string, string>;
}
interface BulkOffer {
  products: Record<string, BulkProduct>;
  terms: {
    OnDemand?: Record<
      string,
      Record<string, { priceDimensions: Record<string, BulkPriceDimension> }>
    >;
  };
}

/** One (attributes + on-demand rate) row, flattened for matching. */
export interface BulkRow {
  usagetype: string;
  operation: string;
  unit: string;
  price: number;
}

/** Flatten an offer file to its on-demand rows. Pure. */
export function flattenOffer(offer: BulkOffer, currency: string): BulkRow[] {
  const rows: BulkRow[] = [];
  for (const [sku, product] of Object.entries(offer.products)) {
    const terms = Object.values(offer.terms.OnDemand?.[sku] ?? {});
    for (const term of terms) {
      for (const dim of Object.values(term.priceDimensions)) {
        const price = Number(dim.pricePerUnit[currency]);
        if (!Number.isFinite(price)) continue;
        rows.push({
          usagetype: product.attributes?.usagetype ?? "",
          operation: product.attributes?.operation ?? "",
          unit: (dim.unit ?? "").toLowerCase(),
          price,
        });
      }
    }
  }
  return rows;
}

/**
 * Resolve every selector to exactly one hourly rate. Pure given the fetched
 * rows — an ambiguous selector is a generator bug, never something to settle by
 * taking the first row.
 */
export function resolveSelectors(
  selectors: MeterSelector[],
  rowsByOffer: Map<string, BulkRow[]>,
): { prices: Record<string, number>; unresolved: string[] } {
  const prices: Record<string, number> = {};
  const unresolved: string[] = [];
  for (const s of selectors) {
    const hits = (rowsByOffer.get(s.offer) ?? []).filter(
      (r) =>
        r.usagetype === s.usagetype &&
        r.operation === s.operation &&
        r.unit === s.unit &&
        r.price > 0,
    );
    // Several rows may carry the same rate (AWS repeats a meter across product
    // variants); identical prices are one meter, differing ones are ambiguity.
    const distinct = [...new Set(hits.map((h) => h.price))];
    if (distinct.length !== 1 || distinct[0] === undefined) {
      unresolved.push(
        `${s.key} (${distinct.length} distinct rates for ${s.usagetype} / ${s.operation})`,
      );
      continue;
    }
    prices[s.key] = distinct[0];
  }
  return { prices, unresolved };
}

/** A pricing-page feed: region label → entry id → one rate. */
export interface PriceFeed {
  regions: Record<string, Record<string, { rateCode: string; price: string }>>;
}

/**
 * Resolve every feed selector to exactly one rate, by the bulk SKU its
 * `rateCode` carries. Pure. The feed lists one rate under several entry ids (a
 * readable label and a hash), so identical prices are one meter; differing
 * ones, like a missing SKU, are unresolved — never settled by taking the first.
 */
export function resolveFeedSelectors(
  selectors: FeedSelector[],
  feeds: Map<string, PriceFeed>,
  location: string,
): { prices: Record<string, number>; unresolved: string[] } {
  const prices: Record<string, number> = {};
  const unresolved: string[] = [];
  for (const s of selectors) {
    // the feed is an unversioned public page, so its shape is checked rather than
    // trusted: a region-less feed or an entry with no rate code is unresolved.
    const entries = Object.values(feeds.get(s.feed)?.regions?.[location] ?? {});
    const rates = entries
      .filter(
        (e) =>
          typeof e?.rateCode === "string" && e.rateCode.startsWith(`${s.sku}.${ON_DEMAND_TERM}.`),
      )
      .map((e) => Number(e.price))
      .filter((p) => Number.isFinite(p) && p > 0);
    const distinct = [...new Set(rates)];
    if (distinct.length !== 1 || distinct[0] === undefined) {
      unresolved.push(
        `${s.key} (${distinct.length} distinct rates for SKU ${s.sku} in ${location})`,
      );
      continue;
    }
    prices[s.key] = distinct[0];
  }
  return { prices, unresolved };
}

export function renderSnapshotModule(
  prices: Record<string, number>,
  fetchedAt: string,
  meta: { region: string; currency: string },
  perGb: Record<string, number>,
): string {
  const rows = (table: Record<string, number>) =>
    Object.keys(table)
      .sort()
      .map((k) => `  ${JSON.stringify(k)}: ${table[k]},`)
      .join("\n");
  return `// Generated by \`pnpm run gen:aws-prices\` — do not edit by hand.
// Public list prices from the unauthenticated AWS Price List Bulk API
// (https://pricing.us-east-1.amazonaws.com) and, for meters only the 313 MB
// AmazonEC2 offer carries, the pricing-page feed that quotes the same bulk SKUs
// (https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps). Pinned so scan-time
// is offline with zero egress. Every HOURLY entry is a FIXED charge that accrues
// at zero traffic — the deterministic "idle floor". Usage-metered lines (LCUs,
// egress) are deliberately not here; the per-GB table is quoted beside a floor
// item, never added into one.

/** Region these list prices were captured for. */
export const AWS_PRICE_REGION = ${JSON.stringify(meta.region)};
/** Currency of every price below. The bulk API quotes USD for every region. */
export const AWS_PRICE_CURRENCY = ${JSON.stringify(meta.currency)};
/** ISO date the snapshot was captured — surfaced in cost.md so staleness is visible. */
export const AWS_PRICE_FETCHED_AT = ${JSON.stringify(fetchedAt)};

/** meter key → list price per HOUR. */
export const AWS_HOURLY_PRICES: Record<string, number> = {
${rows(prices)}
};

/** meter key → list price per GB processed. Usage, so never part of a floor. */
export const AWS_PER_GB_PRICES: Record<string, number> = {
${rows(perGb)}
};
`;
}

async function fetchOffer(offer: string): Promise<BulkOffer> {
  const url = `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/${offer}/current/${SNAPSHOT_REGION}/index.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`bulk price API ${res.status} for ${offer}`);
  return (await res.json()) as BulkOffer;
}

async function fetchFeed(feed: string): Promise<PriceFeed> {
  const url = `https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/${feed}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`pricing feed ${res.status} for ${feed}`);
  return (await res.json()) as PriceFeed;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const offers = [...new Set(SELECTORS.map((s) => s.offer))];
  const rowsByOffer = new Map<string, BulkRow[]>();
  for (const offer of offers) {
    process.stdout.write(`fetching ${offer}…\n`);
    rowsByOffer.set(offer, flattenOffer(await fetchOffer(offer), SNAPSHOT_CURRENCY));
  }
  const feeds = new Map<string, PriceFeed>();
  for (const feed of new Set(FEED_SELECTORS.map((s) => s.feed))) {
    process.stdout.write(`fetching ${feed}…\n`);
    feeds.set(feed, await fetchFeed(feed));
  }
  const bulk = resolveSelectors(SELECTORS, rowsByOffer);
  const fed = resolveFeedSelectors(FEED_SELECTORS, feeds, SNAPSHOT_LOCATION);
  const unresolved = [...bulk.unresolved, ...fed.unresolved];
  const prices = { ...bulk.prices };
  const perGb: Record<string, number> = {};
  for (const s of FEED_SELECTORS) {
    const price = fed.prices[s.key];
    if (price !== undefined) (s.per === "hour" ? prices : perGb)[s.key] = price;
  }
  if (unresolved.length > 0) {
    process.stderr.write(
      `unresolved meters (no silent truncation):\n  ${unresolved.join("\n  ")}\n`,
    );
    process.exit(1);
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const outPath = join(scriptDir, "..", "src", "mcp", "terraform", "awsPrices.ts");
  const fetchedAt = new Date().toISOString().slice(0, 10);
  writeFileSync(
    outPath,
    renderSnapshotModule(
      prices,
      fetchedAt,
      { region: SNAPSHOT_REGION, currency: SNAPSHOT_CURRENCY },
      perGb,
    ),
  );
  process.stdout.write(
    `wrote ${outPath} (${Object.keys(prices).length} hourly, ${Object.keys(perGb).length} per-GB meters)\n`,
  );
}
