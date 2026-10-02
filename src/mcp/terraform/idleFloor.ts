import {
  AWS_HOURLY_PRICES,
  AWS_PER_GB_PRICES,
  AWS_PRICE_CURRENCY,
  AWS_PRICE_FETCHED_AT,
  AWS_PRICE_REGION,
} from "#app/mcp/terraform/awsPrices";
import {
  AZURE_HOURLY_PRICES,
  AZURE_PRICE_CURRENCY,
  AZURE_PRICE_FETCHED_AT,
  AZURE_PRICE_REGION,
} from "#app/mcp/terraform/azurePrices";
import type { TfResourceEntry } from "#app/mcp/terraform/cspm";
import { tableCell } from "#app/utils/markdownTable";

/**
 * Idle-floor detection — the resources that
 * cost money at ZERO traffic.
 *
 * WHY THIS AND NOT A TOTAL. The hard part of plan-based cost estimation is not
 * the pricing API, it is that usage-dependent lines (GB, requests, egress) are
 * simply NOT derivable from Terraform. Any tool publishing a precise monthly
 * total from a plan is guessing at the usage half. The idle floor is the portion
 * that is deterministic — true regardless of traffic — so it is both the most
 * defensible number we can publish and the most actionable one: an App Service
 * Premium plan, an Azure Firewall or an idle load balancer bills the same
 * whether or not anyone calls it.
 *
 * CREDENTIAL-FREE AND OFFLINE. Prices come from bundled snapshots
 * (`azurePrices.ts`, `awsPrices.ts` — public list prices captured at build time
 * from each vendor's UNAUTHENTICATED pricing API), so a scan makes no network
 * call and needs no cloud credentials or pricing API key.
 *
 * FLOOR SEMANTICS — WE UNDER-CLAIM ON PURPOSE, AND NEVER GUESS A TIER. A
 * resource is priced ONLY when its tier is identifiable from source AND is one
 * this catalog carries. There is deliberately NO cheapest-tier fallback: most of
 * these resource types have a cheap or free tier (App Service `F1`/`B1`, Bastion
 * `Developer`, a Basic VPN gateway, Basic Redis, a Gateway VPC endpoint), so
 * falling back would invent a charge for a resource that may cost nothing — the
 * single failure mode that discredits the whole number. An unidentifiable tier
 * is reported as an explicit coverage gap instead. A floor that is too low is
 * honest; one that is too high is a number the customer can disprove.
 *
 * ⚠️ **CURRENCIES ARE NEVER SUMMED.** The Azure snapshot is EUR (the Retail
 * Prices API quotes any currency; westeurope in EUR); the AWS bulk API quotes
 * USD for every region. `EUR 120 + USD 90` is not a number. So the report
 * carries a per-provider subtotal and no cross-provider total exists to be
 * mis-read — the structure enforces it rather than a comment asking nicely.
 */

/** Billable hours per month — the 365×24/12 convention list prices assume. */
export const HOURS_PER_MONTH = 730;

/** A cloud whose idle floor this catalog can price. */
type CloudProvider = "aws" | "azure";

/** One vendor's bundled price snapshot. */
interface PriceSnapshot {
  region: string;
  currency: string;
  fetchedAt: string;
  hourly: Record<string, number>;
}

const SNAPSHOTS: Record<CloudProvider, PriceSnapshot> = {
  aws: {
    region: AWS_PRICE_REGION,
    currency: AWS_PRICE_CURRENCY,
    fetchedAt: AWS_PRICE_FETCHED_AT,
    hourly: AWS_HOURLY_PRICES,
  },
  azure: {
    region: AZURE_PRICE_REGION,
    currency: AZURE_PRICE_CURRENCY,
    fetchedAt: AZURE_PRICE_FETCHED_AT,
    hourly: AZURE_HOURLY_PRICES,
  },
};

/** Provider citation order — stable so `cost.md` is diff-stable. */
const PROVIDER_ORDER: CloudProvider[] = ["aws", "azure"];

/** What an idle-floor rule knows about one chargeable resource type. */
interface IdleFloorRule {
  /** Bare rule token (namespaced to `reviewer:` by `buildConcern`). */
  id: string;
  provider: CloudProvider;
  /** The Terraform resource type this rule applies to. */
  resourceType: string;
  /** Why it bills at zero traffic — quoted verbatim into cost.md. */
  why: string;
  /** SKU literal (lower-cased, as it appears in the resource block) → meter key.
   *  A resource whose tier is not one of these is NOT priced. */
  meters?: Record<string, string>;
  /**
   * The single meter for a resource type that has NO tier to identify — one
   * rate, always. This is not a fallback and must never be used as one: it
   * exists only where the vendor charges one price for the resource's mere
   * existence, so there is nothing to guess.
   */
  fixedMeter?: string;
  /**
   * SKU literals that are genuinely FREE. Matching one excludes the resource
   * entirely — neither priced nor listed as a coverage gap. Without this, a
   * Gateway VPC endpoint (free) or a Bastion `Developer` (free) would be
   * reported as "we could not price this", implying a cost that does not exist.
   */
  freeSkus?: string[];
  /**
   * Literal → reason, for a variant whose charge the source cannot bound.
   * Matching one leaves the resource UNPRICED (a stated gap, with this reason)
   * even when `fixedMeter` is set — the one-rate meter describes the other
   * variants, not this one.
   */
  unpricedSkus?: Record<string, string>;
  /** An extra bound on what the priced number covers, appended to the item's
   *  reason in `cost.md`. Used where the catalog knowingly under-claims. */
  underclaims?: string;
}

/**
 * The catalog. Every entry is a resource whose charge is a fixed hourly rate for
 * merely existing, at the tiers listed. Usage-metered services (Functions
 * consumption, storage, bandwidth, ELB capacity units) are deliberately absent —
 * they have no floor to state. Cheap/free tiers are absent too: their floor is
 * not worth claiming and pricing them wrongly would be worse than saying nothing.
 *
 * SKU matching runs against the resource block's string literals, which
 * `indexTfResources` already collects lower-cased, so no new HCL parser is
 * needed and the match is exact-token, never substring.
 */
const RULES: IdleFloorRule[] = [
  // ── Azure ───────────────────────────────────────────────────────────
  {
    id: "azure-app-service-premium-idle-floor",
    provider: "azure",
    resourceType: "azurerm_service_plan",
    why: "A Premium v3 App Service plan bills for reserved compute for as long as it exists — requests do not change the bill.",
    meters: {
      p0v3: "app-service-p0v3",
      p1v3: "app-service-p1v3",
      p2v3: "app-service-p2v3",
      p3v3: "app-service-p3v3",
    },
  },
  {
    id: "azure-firewall-idle-floor",
    provider: "azure",
    resourceType: "azurerm_firewall",
    why: "Azure Firewall bills a fixed deployment charge per hour; data-processing fees are on top of it, never instead of it.",
    meters: {
      basic: "firewall-basic",
      standard: "firewall-standard",
      premium: "firewall-premium",
    },
  },
  {
    id: "azure-bastion-idle-floor",
    provider: "azure",
    resourceType: "azurerm_bastion_host",
    why: "A Bastion host bills per hour for the deployed gateway whether or not anyone connects through it.",
    // The `Developer` SKU is FREE — excluded outright rather than reported as an
    // unpriced gap, which would imply a charge that does not exist.
    meters: { basic: "bastion-basic", standard: "bastion-standard", premium: "bastion-premium" },
    freeSkus: ["developer"],
  },
  {
    id: "azure-vpn-gateway-idle-floor",
    provider: "azure",
    resourceType: "azurerm_virtual_network_gateway",
    why: "A VPN gateway bills per hour for the provisioned gateway SKU with no tunnels connected.",
    // `Basic` and the ExpressRoute SKUs are absent: different meters, and pricing
    // them from a VpnGw rate would overstate by several times.
    meters: {
      vpngw1: "vpn-gateway-vpngw1",
      vpngw2: "vpn-gateway-vpngw2",
      vpngw3: "vpn-gateway-vpngw3",
      vpngw4: "vpn-gateway-vpngw4",
      vpngw5: "vpn-gateway-vpngw5",
    },
  },
  {
    id: "azure-redis-idle-floor",
    provider: "azure",
    resourceType: "azurerm_redis_cache",
    why: "A provisioned Redis cache bills per hour for reserved capacity independent of operations served.",
    // `capacity` is numeric and so unreadable from string literals; each tier maps
    // to its SMALLEST cache, a true lower bound for that tier. The Basic tier is
    // absent — it is priced on a different meter than Standard C0.
    meters: { premium: "redis-p1", standard: "redis-c0" },
    underclaims:
      "priced at the smallest cache in the tier; `capacity` is numeric and not readable from source",
  },

  // ── AWS ────────────────────────────────────────────────────────────
  {
    id: "aws-load-balancer-idle-floor",
    provider: "aws",
    resourceType: "aws_lb",
    why: "A load balancer bills a fixed hourly charge for existing; capacity units (LCUs) are charged on top of it, never instead of it.",
    // `load_balancer_type` defaults to "application" when omitted, but an omitted
    // argument is indistinguishable from a missing literal here, so it is left
    // unpriced rather than assumed — the same discipline as every tier above.
    meters: {
      application: "elb-application",
      network: "elb-network",
      gateway: "elb-gateway",
    },
  },
  {
    id: "aws-classic-load-balancer-idle-floor",
    provider: "aws",
    resourceType: "aws_elb",
    why: "A Classic load balancer bills a fixed hourly charge for existing, whatever traffic it carries.",
    // Classic ELB has exactly one rate — there is no tier to identify.
    fixedMeter: "elb-classic",
  },
  {
    id: "aws-eks-control-plane-idle-floor",
    provider: "aws",
    resourceType: "aws_eks_cluster",
    why: "The EKS control plane bills per hour per cluster whether or not a single pod is scheduled.",
    fixedMeter: "eks-cluster-standard",
    // Extended support costs 5× and begins when the cluster's Kubernetes version
    // ages out — a calendar fact, not a configuration one, so the standard rate
    // is the defensible lower bound.
    underclaims:
      "priced at the standard-support rate; a cluster on extended support bills roughly five times this",
  },
  {
    id: "aws-vpc-interface-endpoint-idle-floor",
    provider: "aws",
    resourceType: "aws_vpc_endpoint",
    why: "An interface (PrivateLink) endpoint bills per hour per availability zone for the ENI it provisions, before any data flows.",
    meters: { interface: "vpc-endpoint-interface" },
    // A Gateway endpoint (S3, DynamoDB) is FREE. Excluding it outright is the
    // difference between a floor and a scare.
    freeSkus: ["gateway"],
    underclaims:
      "priced for ONE availability zone; the real charge multiplies by the number of subnets the endpoint spans",
  },
  {
    id: "aws-vpn-connection-idle-floor",
    provider: "aws",
    resourceType: "aws_vpn_connection",
    why: "A site-to-site VPN connection bills per hour for as long as it is provisioned, with or without a tunnel up.",
    fixedMeter: "vpn-connection",
  },
  {
    id: "aws-nat-gateway-idle-floor",
    provider: "aws",
    resourceType: "aws_nat_gateway",
    why: "A NAT gateway bills per hour for as long as it is provisioned, whether or not a single byte flows through it.",
    // Public and private (`connectivity_type`) gateways bill the same hourly
    // rate, so there is no tier to identify.
    fixedMeter: "nat-gateway",
    unpricedSkus: {
      regional:
        "a regional NAT gateway (`availability_mode`) bills once per availability zone it is " +
        "active in — a count that follows the workload, not the configuration — so it is left " +
        "unpriced rather than guessed",
    },
    underclaims: `excludes data processing, billed at ${AWS_PRICE_CURRENCY} ${AWS_PER_GB_PRICES["nat-gateway-data-processed"]} per GB on top of every byte the gateway handles`,
  },
];

/** One resource billing at zero traffic. */
interface IdleFloorItem {
  /** `type.name` of the Terraform resource. */
  address: string;
  resourceType: string;
  provider: CloudProvider;
  file: string;
  line: number;
  /** The rule that fired. */
  rule_id: string;
  why: string;
  /** Meter key resolved from the bundled snapshot. */
  meter: string;
  /** Currency of `monthly_cost` — per provider, never converted. */
  currency: string;
  monthly_cost: number;
  /** A stated bound on what this figure covers, when the rule knowingly
   *  under-claims (per-AZ multiplication, smallest-in-tier, support tier). */
  underclaims?: string | undefined;
}

/** A catalogued resource type whose tier could not be identified, so it was not
 *  priced. Reported so the floor states exactly what it left out. */
interface UnpricedResource {
  address: string;
  resourceType: string;
  provider: CloudProvider;
  file: string;
  line: number;
  reason: string;
}

/** One provider's subtotal. Never added to another's — see the module note. */
interface ProviderFloor {
  provider: CloudProvider;
  currency: string;
  region: string;
  /** ISO date the bundled price snapshot was captured. */
  priced_at: string;
  monthly_floor: number;
  items: IdleFloorItem[];
}

export interface IdleFloorReport {
  /** One entry per provider that actually priced something, in citation order. */
  providers: ProviderFloor[];
  /** Every priced resource across providers, in source order. */
  items: IdleFloorItem[];
  /** Catalogued resources left unpriced because their tier wasn't identifiable —
   *  the floor is a lower bound by exactly these. */
  unpriced: UnpricedResource[];
}

/** Round to cents so the number is stable and printable. */
function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Detect every resource that bills at zero traffic, priced from the bundled
 * snapshots. Pure and deterministic — no fs, no network, no credentials. Items
 * come back in source order (file, then line) so `cost.md` is diff-stable.
 */
export function detectIdleFloor(resources: ReadonlyArray<TfResourceEntry>): IdleFloorReport {
  const byType = new Map(RULES.map((r) => [r.resourceType, r]));
  const items: IdleFloorItem[] = [];
  const unpriced: UnpricedResource[] = [];
  for (const entry of resources) {
    const rule = byType.get(entry.type);
    if (!rule) continue;
    const snapshot = SNAPSHOTS[rule.provider];
    const literals = new Set(entry.identifiers);

    // A genuinely free tier is not a coverage gap — drop it before pricing.
    if (rule.freeSkus?.some((sku) => literals.has(sku))) continue;
    // A variant the source cannot bound is a stated gap, whatever else matches.
    const unboundable = Object.entries(rule.unpricedSkus ?? {}).find(([sku]) => literals.has(sku));

    // Exact-token match against the block's string literals — the same discipline
    // the CSPM ARN matcher uses; a substring match would let an unrelated literal
    // pick the wrong (and possibly pricier) SKU. When several tier words appear in
    // one block (a tier literal plus a tag value, say) take the CHEAPEST match, so
    // the result can only under-claim and never depends on declaration order.
    const priced = rule.fixedMeter
      ? [{ meter: rule.fixedMeter, hourly: snapshot.hourly[rule.fixedMeter] }].find(
          (m): m is { meter: string; hourly: number } => typeof m.hourly === "number",
        )
      : Object.entries(rule.meters ?? {})
          .filter(([sku]) => literals.has(sku))
          .map(([, meter]) => ({ meter, hourly: snapshot.hourly[meter] }))
          .filter((m): m is { meter: string; hourly: number } => typeof m.hourly === "number")
          .sort((a, b) => a.hourly - b.hourly)[0];
    if (!priced || unboundable) {
      unpriced.push({
        address: entry.address,
        resourceType: entry.type,
        provider: rule.provider,
        file: entry.file,
        line: entry.line,
        reason:
          unboundable?.[1] ??
          "tier not identifiable from source, or not one this catalog prices — left unpriced " +
            "because this resource type has cheap or free tiers and a guess could only overstate",
      });
      continue;
    }
    items.push({
      address: entry.address,
      resourceType: entry.type,
      provider: rule.provider,
      file: entry.file,
      line: entry.line,
      rule_id: rule.id,
      why: rule.why,
      meter: priced.meter,
      currency: snapshot.currency,
      monthly_cost: cents(priced.hourly * HOURS_PER_MONTH),
      ...(rule.underclaims ? { underclaims: rule.underclaims } : {}),
    });
  }
  items.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  unpriced.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

  const providers: ProviderFloor[] = [];
  for (const provider of PROVIDER_ORDER) {
    const own = items.filter((i) => i.provider === provider);
    if (own.length === 0) continue;
    const snapshot = SNAPSHOTS[provider];
    providers.push({
      provider,
      currency: snapshot.currency,
      region: snapshot.region,
      priced_at: snapshot.fetchedAt,
      monthly_floor: cents(own.reduce((sum, i) => sum + i.monthly_cost, 0)),
      items: own,
    });
  }
  return { providers, items, unpriced };
}

/** Display name for a provider, for prose and headings. */
const PROVIDER_LABEL: Record<CloudProvider, string> = { aws: "AWS", azure: "Azure" };

/**
 * What the idle-floor number asserts — carried verbatim into `cost.md` and the
 * signed evidence bundle so the claim can never drift. Provider-parameterised
 * because the snapshot date and region differ per cloud, and an assertion naming
 * only one of them would be false for the other.
 */
export function idleFloorAsserts(report: IdleFloorReport): string {
  const scopes = report.providers
    .map((p) => `${PROVIDER_LABEL[p.provider]} list prices for ${p.region} captured ${p.priced_at}`)
    .join("; ");
  return (
    "These resources bill at a fixed rate for as long as they exist, at public " +
    `${scopes || "list prices"}.`
  );
}

export const IDLE_FLOOR_DOES_NOT_ASSERT =
  "This is NOT a total cost estimate and NOT your bill. It excludes all usage-dependent " +
  "charges (data processed, requests, egress, storage), any discounts, reservations or " +
  "enterprise agreement pricing, every resource type outside the idle-floor catalog, and " +
  "any listed resource whose tier could not be identified. Where several clouds are priced, " +
  "each is subtotalled in its OWN currency and never converted or summed. Actual spend is " +
  "higher than this floor, never lower.";

/**
 * Render the `cost.md` artifact. Pure and deterministic — the same report always
 * produces the same bytes, so re-running on an unchanged plan yields no diff.
 */
export function renderCostMarkdown(report: IdleFloorReport, toolVersion: string): string {
  const money = (currency: string, n: number) => `${currency} ${n.toFixed(2)}`;
  const headline =
    report.providers.length === 0
      ? "No resources from the idle-floor catalog were priced in this configuration."
      : `**${report.providers.map((p) => money(p.currency, p.monthly_floor)).join(" + ")} / month** ` +
        `accrues from ${report.items.length} resource(s) even at zero traffic.`;
  const lines: string[] = ["# Cost analysis — idle floor", "", headline, ""];
  if (report.providers.length > 1) {
    lines.push(
      "Each cloud is subtotalled in its own currency. They are deliberately not converted or " +
        "added together — an exchange rate would be a guess layered on top of a floor.",
      "",
    );
  }
  lines.push(idleFloorAsserts(report), "");

  for (const provider of report.providers) {
    if (report.providers.length > 1) {
      lines.push(
        `## ${PROVIDER_LABEL[provider.provider]} — ${money(provider.currency, provider.monthly_floor)} / month`,
        "",
      );
    }
    lines.push(
      "| Resource | Type | Location | Monthly |",
      "| --- | --- | --- | --- |",
      ...provider.items.map(
        (i) =>
          `| \`${i.address}\` | ${i.resourceType} | ${tableCell(`${i.file}:${i.line}`)} | ${money(i.currency, i.monthly_cost)} |`,
      ),
      "",
    );
  }

  if (report.items.length > 0) {
    lines.push("## Why these bill at zero traffic", "");
    // One bullet per distinct rule, not per resource, so the section stays short.
    const seen = new Set<string>();
    for (const i of report.items) {
      if (seen.has(i.rule_id)) continue;
      seen.add(i.rule_id);
      lines.push(`- **${i.resourceType}** — ${i.why}${i.underclaims ? ` (${i.underclaims})` : ""}`);
    }
    lines.push("");
  }
  if (report.unpriced.length > 0) {
    lines.push(
      "## Not priced — the floor is a lower bound by these",
      "",
      ...report.unpriced.map((u) => `- \`${u.address}\` (${u.file}:${u.line}) — ${u.reason}`),
      "",
    );
  }
  const provenance = report.providers
    .map((p) => `${PROVIDER_LABEL[p.provider]} list, ${p.region}, ${p.priced_at}`)
    .join(" · ");
  lines.push(
    "## What this number does not include",
    "",
    IDLE_FLOOR_DOES_NOT_ASSERT,
    "",
    "---",
    "",
    `generated-by: infraweaver ${toolVersion}${provenance ? ` · prices: ${provenance}` : ""}`,
    "",
  );
  return lines.join("\n");
}
