/**
 * Regenerates the bundled AWS price snapshot (`src/mcp/terraform/awsPrices.ts`)
 * — the AWS half of the §5.19 credential-free idle-floor analysis (COST-1).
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
 * — parsing it would need gigabytes of heap for a handful of meters, so NAT
 * Gateway (the single most famous AWS idle charge) is deliberately NOT in this
 * catalog. That gap is stated in `docs/cost-analysis.md` rather than papered
 * over: a floor that omits a line is honest, a floor that guesses one is not.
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

export function renderSnapshotModule(
  prices: Record<string, number>,
  fetchedAt: string,
  meta: { region: string; currency: string },
): string {
  const rows = Object.keys(prices)
    .sort()
    .map((k) => `  ${JSON.stringify(k)}: ${prices[k]},`)
    .join("\n");
  return `// Generated by \`pnpm run gen:aws-prices\` — do not edit by hand.
// Public list prices from the unauthenticated AWS Price List Bulk API
// (https://pricing.us-east-1.amazonaws.com), pinned so scan-time is offline with
// zero egress. Every entry is a FIXED hourly charge that accrues at zero traffic
// — the deterministic "idle floor". Usage-metered lines (LCUs, data processing,
// egress) are deliberately not here.

/** Region these list prices were captured for. */
export const AWS_PRICE_REGION = ${JSON.stringify(meta.region)};
/** Currency of every price below. The bulk API quotes USD for every region. */
export const AWS_PRICE_CURRENCY = ${JSON.stringify(meta.currency)};
/** ISO date the snapshot was captured — surfaced in cost.md so staleness is visible. */
export const AWS_PRICE_FETCHED_AT = ${JSON.stringify(fetchedAt)};

/** meter key → list price per HOUR. */
export const AWS_HOURLY_PRICES: Record<string, number> = {
${rows}
};
`;
}

async function fetchOffer(offer: string): Promise<BulkOffer> {
  const url = `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/${offer}/current/${SNAPSHOT_REGION}/index.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`bulk price API ${res.status} for ${offer}`);
  return (await res.json()) as BulkOffer;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const offers = [...new Set(SELECTORS.map((s) => s.offer))];
  const rowsByOffer = new Map<string, BulkRow[]>();
  for (const offer of offers) {
    process.stdout.write(`fetching ${offer}…\n`);
    rowsByOffer.set(offer, flattenOffer(await fetchOffer(offer), SNAPSHOT_CURRENCY));
  }
  const { prices, unresolved } = resolveSelectors(SELECTORS, rowsByOffer);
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
    renderSnapshotModule(prices, fetchedAt, {
      region: SNAPSHOT_REGION,
      currency: SNAPSHOT_CURRENCY,
    }),
  );
  process.stdout.write(`wrote ${outPath} (${Object.keys(prices).length} meters)\n`);
}
