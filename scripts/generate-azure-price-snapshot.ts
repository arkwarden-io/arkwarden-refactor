/**
 * Regenerates the bundled Azure price snapshot (`src/mcp/terraform/azurePrices.ts`)
 * — the credential-free pricing source behind the idle-floor analysis.
 *
 * WHY A SNAPSHOT. Scan-time must be OFFLINE with zero egress: the Action runs in
 * the customer's CI and must not phone a pricing API mid-run (flakiness, and it
 * would leak which SKUs a customer deploys). So prices are fetched HERE, in our
 * repo, pinned into a generated module, and shipped inside the Action.
 *
 * SOURCE. The Azure Retail Prices API (`prices.azure.com`) is public and fully
 * unauthenticated — no key, no account. Each entry below pins an EXACT meter by
 * (serviceName, productName, skuName, meterName, unitOfMeasure) so a regeneration
 * can never silently swap in a different meter; unresolved selectors are reported
 * and fail the run rather than dropping a SKU quietly.
 *
 * - run: `pnpm run gen:azure-prices` (or `node scripts/generate-azure-price-snapshot.ts`)
 * - refresh cadence: manual/periodic. The snapshot records `fetchedAt`, region and
 *   currency so `cost.md` can state how stale the figures are.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The region + currency the snapshot is priced in. List prices vary by region;
 *  one region keeps the snapshot small and the number explainable. */
export const SNAPSHOT_REGION = "westeurope";
export const SNAPSHOT_CURRENCY = "EUR";

/** A meter we pin. `key` is the id the idle-floor catalog looks up. */
interface MeterSelector {
  key: string;
  serviceName: string;
  productName: string;
  skuName: string;
  meterName: string;
}

/**
 * The meters the idle-floor catalog needs — every one a FIXED hourly charge that
 * accrues at zero traffic. Usage-metered lines (GB processed, requests, egress)
 * are deliberately absent: they are not derivable from Terraform, and quoting
 * them would be the guesswork the idle-floor analysis exists to avoid.
 *
 * App Service Premium v3 pins the LINUX plan: Windows costs roughly double, and a
 * floor must under-claim rather than over-claim when the OS is ambiguous.
 */
const SELECTORS: MeterSelector[] = [
  // ── App Service Premium v3 (Linux) — the canonical idle-floor example ────────
  ...["P0v3", "P1 v3", "P2 v3", "P3 v3"].map((sku) => ({
    key: `app-service-${sku.replace(/\s+/g, "").toLowerCase()}`,
    serviceName: "Azure App Service",
    productName: "Azure App Service Premium v3 Plan - Linux",
    skuName: sku,
    meterName: `${sku} App`,
  })),
  // ── Azure Firewall — a fixed deployment charge regardless of traffic ─────────
  ...[
    ["basic", "Basic"],
    ["standard", "Standard"],
    ["premium", "Premium"],
  ].map(([key, sku]) => ({
    key: `firewall-${key}`,
    serviceName: "Azure Firewall",
    productName: "Azure Firewall",
    skuName: sku as string,
    meterName: `${sku} Deployment`,
  })),
  // ── Bastion — hourly gateway charge ─────────────────────────────────────────
  ...[
    ["basic", "Basic"],
    ["standard", "Standard"],
    ["premium", "Premium"],
  ].map(([key, sku]) => ({
    key: `bastion-${key}`,
    serviceName: "Azure Bastion",
    productName: "Azure Bastion",
    skuName: sku as string,
    meterName: `${sku} Gateway`,
  })),
  // ── VPN gateway — hourly per SKU ────────────────────────────────────────────
  ...["VpnGw1", "VpnGw2", "VpnGw3", "VpnGw4", "VpnGw5"].map((sku) => ({
    key: `vpn-gateway-${sku.toLowerCase()}`,
    serviceName: "VPN Gateway",
    productName: "VPN Gateway",
    skuName: sku,
    meterName: sku,
  })),
  // ── Redis — provisioned cache, hourly ───────────────────────────────────────
  ...["C0", "C1", "C2", "C3"].map((sku) => ({
    key: `redis-${sku.toLowerCase()}`,
    serviceName: "Redis Cache",
    productName: "Azure Redis Cache Standard",
    skuName: sku,
    meterName: `${sku} Cache Instance`,
  })),
  ...["P1", "P2", "P3"].map((sku) => ({
    key: `redis-${sku.toLowerCase()}`,
    serviceName: "Redis Cache",
    productName: "Azure Redis Cache Premium",
    skuName: sku,
    meterName: `${sku} Cache Instance`,
  })),
];

interface RetailItem {
  serviceName: string;
  productName: string;
  skuName: string;
  meterName: string;
  unitOfMeasure: string;
  retailPrice: number;
  priceType: string;
  armRegionName: string;
}

async function fetchService(serviceName: string): Promise<RetailItem[]> {
  const filter =
    `serviceName eq '${serviceName}' and armRegionName eq '${SNAPSHOT_REGION}' ` +
    "and priceType eq 'Consumption'";
  const items: RetailItem[] = [];
  let url: string | null =
    `https://prices.azure.com/api/retail/prices?currencyCode='${SNAPSHOT_CURRENCY}'&$filter=${encodeURIComponent(filter)}`;
  while (url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`retail prices API ${res.status} for ${serviceName}`);
    const page = (await res.json()) as { Items: RetailItem[]; NextPageLink: string | null };
    items.push(...page.Items);
    url = page.NextPageLink;
  }
  return items;
}

/** Resolve every selector to exactly one hourly meter. Pure given the fetched items. */
export function resolveSelectors(
  selectors: MeterSelector[],
  itemsByService: Map<string, RetailItem[]>,
): { prices: Record<string, number>; unresolved: string[] } {
  const prices: Record<string, number> = {};
  const unresolved: string[] = [];
  for (const s of selectors) {
    const hits = (itemsByService.get(s.serviceName) ?? []).filter(
      (i) =>
        i.productName === s.productName &&
        i.skuName === s.skuName &&
        i.meterName === s.meterName &&
        i.unitOfMeasure === "1 Hour" &&
        i.retailPrice > 0,
    );
    // Exactly one match or nothing — an ambiguous selector is a generator bug, not
    // something to resolve by picking the first row.
    if (hits.length !== 1 || !hits[0]) {
      unresolved.push(`${s.key} (${hits.length} matches for ${s.productName} / ${s.meterName})`);
      continue;
    }
    prices[s.key] = hits[0].retailPrice;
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
  return `// Generated by \`pnpm run gen:azure-prices\` — do not edit by hand.
// Public list prices from the unauthenticated Azure Retail Prices API
// (https://prices.azure.com), pinned so scan-time is offline with zero egress.
// Every entry is a FIXED hourly charge that accrues at zero traffic — the
// deterministic "idle floor". Usage-metered lines are deliberately not here.

/** Region these list prices were captured for. */
export const AZURE_PRICE_REGION = ${JSON.stringify(meta.region)};
/** Currency of every price below. */
export const AZURE_PRICE_CURRENCY = ${JSON.stringify(meta.currency)};
/** ISO date the snapshot was captured — surfaced in cost.md so staleness is visible. */
export const AZURE_PRICE_FETCHED_AT = ${JSON.stringify(fetchedAt)};

/** meter key → list price per HOUR. */
export const AZURE_HOURLY_PRICES: Record<string, number> = {
${rows}
};
`;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const services = [...new Set(SELECTORS.map((s) => s.serviceName))];
  const itemsByService = new Map<string, RetailItem[]>();
  for (const svc of services) {
    process.stdout.write(`fetching ${svc}…\n`);
    itemsByService.set(svc, await fetchService(svc));
  }
  const { prices, unresolved } = resolveSelectors(SELECTORS, itemsByService);
  if (unresolved.length > 0) {
    process.stderr.write(
      `unresolved meters (no silent truncation):\n  ${unresolved.join("\n  ")}\n`,
    );
    process.exit(1);
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const outPath = join(scriptDir, "..", "src", "mcp", "terraform", "azurePrices.ts");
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
