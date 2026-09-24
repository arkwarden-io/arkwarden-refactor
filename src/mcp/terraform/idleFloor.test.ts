import { describe, expect, it } from "vitest";
import { AWS_HOURLY_PRICES, AWS_PER_GB_PRICES } from "#app/mcp/terraform/awsPrices";
import { AZURE_HOURLY_PRICES } from "#app/mcp/terraform/azurePrices";
import { indexTfResources } from "#app/mcp/terraform/cspm";
import {
  detectIdleFloor,
  HOURS_PER_MONTH,
  IDLE_FLOOR_DOES_NOT_ASSERT,
  renderCostMarkdown,
} from "#app/mcp/terraform/idleFloor";

const HCL = `
resource "azurerm_service_plan" "api" {
  name     = "api-plan"
  os_type  = "Linux"
  sku_name = "P1v3"
}

resource "azurerm_firewall" "edge" {
  name      = "edge-fw"
  sku_name  = "AZFW_VNet"
  sku_tier  = "Standard"
}

resource "azurerm_storage_account" "logs" {
  name = "acmelogs"
}
`;

const index = () => indexTfResources([{ file: "main.tf", hcl: HCL }]);
const one = (hcl: string) => detectIdleFloor(indexTfResources([{ file: "t.tf", hcl }]));

describe("detectIdleFloor", () => {
  it("prices reserved compute and fixed gateways, ignoring uncatalogued resources", () => {
    const report = detectIdleFloor(index());
    expect(report.items.map((i) => i.address)).toEqual([
      "azurerm_service_plan.api",
      "azurerm_firewall.edge",
    ]);
    // the storage account has no idle floor to state — it must not be invented.
    expect(report.items.some((i) => i.resourceType === "azurerm_storage_account")).toBe(false);
    expect(report.unpriced).toEqual([]);
  });

  it("computes monthly cost from the bundled hourly snapshot", () => {
    const plan = detectIdleFloor(index()).items.find(
      (i) => i.address === "azurerm_service_plan.api",
    );
    expect(plan?.meter).toBe("app-service-p1v3");
    const expected =
      Math.round((AZURE_HOURLY_PRICES["app-service-p1v3"] as number) * HOURS_PER_MONTH * 100) / 100;
    expect(plan?.monthly_cost).toBe(expected);
  });

  it("resolves a SKU from a sibling attribute (firewall sku_tier)", () => {
    const firewall = detectIdleFloor(index()).items.find(
      (i) => i.resourceType === "azurerm_firewall",
    );
    expect(firewall?.meter).toBe("firewall-standard");
  });

  /**
   * THE failure mode this whole module is designed around: claiming a charge for
   * a resource that may cost nothing. Each of these has a cheap or free tier
   * outside the priced catalog, so it must be reported UNPRICED — never priced
   * at the cheapest catalogued tier, which would invent a monthly bill.
   */
  it.each([
    ["free App Service plan", 'resource "azurerm_service_plan" "a" { sku_name = "F1" }'],
    ["basic App Service plan", 'resource "azurerm_service_plan" "a" { sku_name = "B1" }'],
    ["consumption plan", 'resource "azurerm_service_plan" "a" { sku_name = "Y1" }'],
    ["basic VPN gateway", 'resource "azurerm_virtual_network_gateway" "a" { sku = "Basic" }'],
    ["basic Redis", 'resource "azurerm_redis_cache" "a" { sku_name = "Basic" }'],
    ["unreadable tier", 'resource "azurerm_redis_cache" "a" { capacity = 3 }'],
  ])("never invents a charge for %s", (_label, hcl) => {
    const report = one(hcl);
    expect(report.items).toEqual([]);
    expect(report.providers).toEqual([]);
    expect(report.unpriced).toHaveLength(1);
    expect(report.unpriced[0]?.reason).toMatch(/could only overstate/);
  });

  /**
   * A FREE tier is not a coverage gap. Reporting an Azure Bastion `Developer`
   * or a Gateway VPC endpoint as "we could not price this" implies a charge
   * that does not exist — the mirror image of over-claiming, and just as wrong
   * on a page a customer reads to decide what to delete.
   */
  it.each([
    ["developer Bastion", 'resource "azurerm_bastion_host" "a" { sku = "Developer" }'],
    ["gateway VPC endpoint", 'resource "aws_vpc_endpoint" "s3" { vpc_endpoint_type = "Gateway" }'],
  ])("excludes a genuinely free tier entirely rather than calling it a gap (%s)", (_l, hcl) => {
    const report = one(hcl);
    expect(report.items).toEqual([]);
    expect(report.unpriced).toEqual([]);
  });

  it("takes the CHEAPEST match when a block carries several tier words", () => {
    // A tier literal plus a tag value must not let declaration order decide the
    // bill — the result can only ever under-claim.
    const report = one(
      'resource "azurerm_redis_cache" "c" {\n  sku_name = "Standard"\n  tags = { plan = "premium" }\n}',
    );
    expect(report.items[0]?.meter).toBe("redis-c0");
    expect(AZURE_HOURLY_PRICES["redis-c0"] as number).toBeLessThan(
      AZURE_HOURLY_PRICES["redis-p1"] as number,
    );
  });

  it("totals the floor and stays deterministic in source order", () => {
    const a = detectIdleFloor(index());
    expect(a).toEqual(detectIdleFloor(index()));
    const sum = a.items.reduce((n, i) => n + i.monthly_cost, 0);
    // one provider here, so its subtotal is the whole floor.
    expect(a.providers).toHaveLength(1);
    expect(a.providers[0]?.monthly_floor).toBe(Math.round(sum * 100) / 100);
  });

  it("returns an empty, zero report rather than inventing a cost", () => {
    const report = detectIdleFloor(indexTfResources([{ file: "x.tf", hcl: "" }]));
    expect(report.items).toEqual([]);
    expect(report.providers).toEqual([]);
    expect(report.unpriced).toEqual([]);
  });

  it("every meter every RULE can emit exists in the bundled snapshot", () => {
    // Exhaustive over the catalog, not a sample: a rule naming a meter the
    // snapshot lacks would silently drop that resource into `unpriced`.
    const skus: [string, string][] = [
      ["azurerm_service_plan", "P0v3"],
      ["azurerm_service_plan", "P1v3"],
      ["azurerm_service_plan", "P2v3"],
      ["azurerm_service_plan", "P3v3"],
      ["azurerm_firewall", "Basic"],
      ["azurerm_firewall", "Standard"],
      ["azurerm_firewall", "Premium"],
      ["azurerm_bastion_host", "Basic"],
      ["azurerm_bastion_host", "Standard"],
      ["azurerm_bastion_host", "Premium"],
      ["azurerm_virtual_network_gateway", "VpnGw1"],
      ["azurerm_virtual_network_gateway", "VpnGw2"],
      ["azurerm_virtual_network_gateway", "VpnGw3"],
      ["azurerm_virtual_network_gateway", "VpnGw4"],
      ["azurerm_virtual_network_gateway", "VpnGw5"],
      ["azurerm_redis_cache", "Standard"],
      ["azurerm_redis_cache", "Premium"],
    ];
    for (const [type, sku] of skus) {
      const report = one(`resource "${type}" "a" { sku = "${sku}" }`);
      expect(report.unpriced, `${type} ${sku} must price`).toEqual([]);
      const item = report.items[0];
      expect(item, `${type} ${sku} produced no item`).toBeDefined();
      expect(
        AZURE_HOURLY_PRICES[item?.meter ?? ""],
        `${item?.meter} missing from snapshot`,
      ).toBeGreaterThan(0);
    }
  });
});

describe("renderCostMarkdown", () => {
  it("leads with the floor and always states what it does not assert", () => {
    const md = renderCostMarkdown(detectIdleFloor(index()), "1.2.3");
    expect(md).toContain("# Cost analysis — idle floor");
    expect(md).toContain("even at zero traffic");
    // the honesty clause is non-negotiable — it must survive any reformat.
    expect(md).toContain(IDLE_FLOOR_DOES_NOT_ASSERT);
    expect(md).toContain("azurerm_service_plan.api");
    expect(md).toContain("main.tf:2");
    expect(md).toContain("generated-by: infraweaver 1.2.3");
  });

  it("is deterministic — an unchanged config re-renders byte-identically", () => {
    const report = detectIdleFloor(index());
    expect(renderCostMarkdown(report, "1.2.3")).toBe(renderCostMarkdown(report, "1.2.3"));
  });

  it("names every resource it could not price, so the gap is visible", () => {
    const md = renderCostMarkdown(one('resource "azurerm_redis_cache" "c" {}'), "1.0.0");
    expect(md).toContain("Not priced");
    expect(md).toContain("azurerm_redis_cache.c");
  });

  it("still carries the honesty clause when nothing at all was priced", () => {
    const md = renderCostMarkdown(detectIdleFloor([]), "1.0.0");
    expect(md).toContain(IDLE_FLOOR_DOES_NOT_ASSERT);
  });
});

describe("AWS idle floor (COST-1)", () => {
  it.each([
    [
      "application load balancer",
      'resource "aws_lb" "a" { load_balancer_type = "application" }',
      "elb-application",
    ],
    [
      "network load balancer",
      'resource "aws_lb" "a" { load_balancer_type = "network" }',
      "elb-network",
    ],
    [
      "gateway load balancer",
      'resource "aws_lb" "a" { load_balancer_type = "gateway" }',
      "elb-gateway",
    ],
    ["classic load balancer", 'resource "aws_elb" "a" { name = "legacy" }', "elb-classic"],
    [
      "EKS control plane",
      'resource "aws_eks_cluster" "a" { name = "prod" }',
      "eks-cluster-standard",
    ],
    [
      "interface VPC endpoint",
      'resource "aws_vpc_endpoint" "a" { vpc_endpoint_type = "Interface" }',
      "vpc-endpoint-interface",
    ],
    [
      "site-to-site VPN",
      'resource "aws_vpn_connection" "a" { type = "ipsec.1" }',
      "vpn-connection",
    ],
    [
      "NAT gateway",
      'resource "aws_nat_gateway" "a" { subnet_id = aws_subnet.public.id }',
      "nat-gateway",
    ],
    [
      "private NAT gateway",
      'resource "aws_nat_gateway" "a" { connectivity_type = "private" }',
      "nat-gateway",
    ],
  ])("prices %s from the bundled snapshot", (_label, hcl, meter) => {
    const report = one(hcl);
    expect(report.unpriced).toEqual([]);
    const item = report.items[0];
    expect(item?.meter).toBe(meter);
    expect(item?.provider).toBe("aws");
    expect(item?.currency).toBe("USD");
    expect(item?.monthly_cost).toBe(
      Math.round((AWS_HOURLY_PRICES[meter] as number) * HOURS_PER_MONTH * 100) / 100,
    );
  });

  /**
   * `load_balancer_type` defaults to "application" when omitted — a documented
   * default, but an omitted argument is indistinguishable from a missing literal
   * at this layer, and every other tier in the catalog is treated the same way.
   * Leaving it unpriced under-claims; assuming it would set a precedent for
   * assuming tiers that have no safe default.
   */
  it("leaves an aws_lb with no declared type unpriced rather than assuming the default", () => {
    const report = one('resource "aws_lb" "a" { name = "web" }');
    expect(report.items).toEqual([]);
    expect(report.unpriced).toHaveLength(1);
  });

  it("a resource with a fixed rate needs no tier literal at all", () => {
    // EKS, Classic ELB and site-to-site VPN each bill ONE rate for existing.
    // `fixedMeter` exists for exactly that case and must never act as a
    // cheapest-tier fallback for resources that do have tiers.
    expect(one('resource "aws_eks_cluster" "a" {}').items).toHaveLength(1);
    expect(one('resource "aws_lb" "a" {}').items).toHaveLength(0);
  });

  it("every AWS meter the catalog can emit exists in the bundled snapshot", () => {
    for (const meter of [
      "elb-application",
      "elb-network",
      "elb-gateway",
      "elb-classic",
      "eks-cluster-standard",
      "vpc-endpoint-interface",
      "vpn-connection",
      "nat-gateway",
    ]) {
      expect(AWS_HOURLY_PRICES[meter], `${meter} missing from snapshot`).toBeGreaterThan(0);
    }
    // quoted in the NAT gateway's stated bound, so a refresh that drops it would
    // print "undefined" into cost.md rather than fail.
    expect(AWS_PER_GB_PRICES["nat-gateway-data-processed"]).toBeGreaterThan(0);
  });

  it("prices a NAT gateway's hour and states its per-GB charge without adding it", () => {
    const report = one('resource "aws_nat_gateway" "egress" { allocation_id = aws_eip.nat.id }');
    const item = report.items[0];
    expect(item?.monthly_cost).toBe(
      Math.round((AWS_HOURLY_PRICES["nat-gateway"] as number) * HOURS_PER_MONTH * 100) / 100,
    );
    // Data processing is usage: quoted as a bound, never summed into the floor.
    expect(item?.underclaims).toBe(
      `excludes data processing, billed at USD ${AWS_PER_GB_PRICES["nat-gateway-data-processed"]} per GB on top of every byte the gateway handles`,
    );
    expect(report.providers[0]?.monthly_floor).toBe(item?.monthly_cost);
    expect(renderCostMarkdown(report, "1.0.0")).toMatch(/per GB on top/);
  });

  it("leaves a REGIONAL NAT gateway unpriced, with its own reason", () => {
    // A regional gateway bills the hourly rate once per AZ it is active in, and
    // that count follows the workload. One AZ-hour would be a guess about it.
    const report = one('resource "aws_nat_gateway" "a" { availability_mode = "regional" }');
    expect(report.items).toEqual([]);
    expect(report.unpriced).toHaveLength(1);
    expect(report.unpriced[0]?.reason).toMatch(/per availability zone/);
    // the generic cheap-tier reason would be false here — NAT has no free tier.
    expect(report.unpriced[0]?.reason).not.toMatch(/cheap or free tiers/);
  });

  it("states the bound where it knowingly under-claims", () => {
    // A PrivateLink endpoint is charged per AZ and an EKS cluster on extended
    // support costs 5×. Both are priced at the lower bound, and the reason must
    // reach cost.md — an unstated under-claim is just a wrong number.
    const endpoint = one('resource "aws_vpc_endpoint" "a" { vpc_endpoint_type = "Interface" }');
    expect(endpoint.items[0]?.underclaims).toMatch(/ONE availability zone/);
    const eks = one('resource "aws_eks_cluster" "a" {}');
    expect(eks.items[0]?.underclaims).toMatch(/extended support/);
    expect(renderCostMarkdown(endpoint, "1.0.0")).toMatch(/ONE availability zone/);
  });
});

describe("multi-cloud reporting — currencies are never summed", () => {
  const MIXED = `
resource "aws_eks_cluster" "k8s" {
  name = "prod"
}

resource "azurerm_firewall" "edge" {
  sku_tier = "Standard"
}
`;
  const mixed = () => detectIdleFloor(indexTfResources([{ file: "main.tf", hcl: MIXED }]));

  it("subtotals per provider, in citation order, with each provider's currency", () => {
    const report = mixed();
    expect(report.providers.map((p) => p.provider)).toEqual(["aws", "azure"]);
    expect(report.providers.map((p) => p.currency)).toEqual(["USD", "EUR"]);
    for (const provider of report.providers) {
      const own = report.items.filter((i) => i.provider === provider.provider);
      expect(provider.monthly_floor).toBe(
        Math.round(own.reduce((n, i) => n + i.monthly_cost, 0) * 100) / 100,
      );
    }
  });

  /**
   * The structural guarantee. `EUR 120 + USD 90` is not a number, and a report
   * carrying a single scalar total would invite exactly that addition — so no
   * cross-provider total exists anywhere in the shape.
   */
  it("exposes no field that could hold a cross-currency total", () => {
    const report = mixed();
    expect(Object.keys(report).sort()).toEqual(["items", "providers", "unpriced"]);
  });

  it("cost.md renders one section per cloud and says why they are not added", () => {
    const md = renderCostMarkdown(mixed(), "1.2.3");
    expect(md).toContain("## AWS —");
    expect(md).toContain("## Azure —");
    expect(md).toMatch(/not converted or\s+added together/);
    // and the provenance line names both snapshots, so staleness is per-cloud.
    expect(md).toMatch(/prices: AWS list, .+ · Azure list, /);
  });

  it("a single-cloud report keeps the flat, unsectioned layout", () => {
    const md = renderCostMarkdown(detectIdleFloor(index()), "1.2.3");
    expect(md).not.toContain("## Azure —");
    expect(md).toContain("| Resource | Type | Location | Monthly |");
  });
});
