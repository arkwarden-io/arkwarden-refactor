import { describe, expect, it } from "vitest";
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
const one = (hcl: string) =>
  detectIdleFloor(indexTfResources([{ file: "t.tf", hcl }]));

describe("detectIdleFloor", () => {
  it("prices reserved compute and fixed gateways, ignoring uncatalogued resources", () => {
    const report = detectIdleFloor(index());
    expect(report.items.map((i) => i.address)).toEqual([
      "azurerm_service_plan.api",
      "azurerm_firewall.edge",
    ]);
    // the storage account has no idle floor to state — it must not be invented.
    expect(
      report.items.some((i) => i.resourceType === "azurerm_storage_account"),
    ).toBe(false);
    expect(report.unpriced).toEqual([]);
  });

  it("computes monthly cost from the bundled hourly snapshot", () => {
    const plan = detectIdleFloor(index()).items.find(
      (i) => i.address === "azurerm_service_plan.api",
    );
    expect(plan?.meter).toBe("app-service-p1v3");
    const expected =
      Math.round(
        (AZURE_HOURLY_PRICES["app-service-p1v3"] as number) *
          HOURS_PER_MONTH *
          100,
      ) / 100;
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
    [
      "free App Service plan",
      'resource "azurerm_service_plan" "a" { sku_name = "F1" }',
    ],
    [
      "basic App Service plan",
      'resource "azurerm_service_plan" "a" { sku_name = "B1" }',
    ],
    [
      "consumption plan",
      'resource "azurerm_service_plan" "a" { sku_name = "Y1" }',
    ],
    [
      "developer Bastion",
      'resource "azurerm_bastion_host" "a" { sku = "Developer" }',
    ],
    [
      "basic VPN gateway",
      'resource "azurerm_virtual_network_gateway" "a" { sku = "Basic" }',
    ],
    [
      "basic Redis",
      'resource "azurerm_redis_cache" "a" { sku_name = "Basic" }',
    ],
    ["unreadable tier", 'resource "azurerm_redis_cache" "a" { capacity = 3 }'],
  ])("never invents a charge for %s", (_label, hcl) => {
    const report = one(hcl);
    expect(report.items).toEqual([]);
    expect(report.monthly_floor).toBe(0);
    expect(report.unpriced).toHaveLength(1);
    expect(report.unpriced[0]?.reason).toMatch(/could only overstate/);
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
    expect(a.monthly_floor).toBe(Math.round(sum * 100) / 100);
  });

  it("returns an empty, zero report rather than inventing a cost", () => {
    const report = detectIdleFloor(
      indexTfResources([{ file: "x.tf", hcl: "" }]),
    );
    expect(report.items).toEqual([]);
    expect(report.monthly_floor).toBe(0);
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
    expect(renderCostMarkdown(report, "1.2.3")).toBe(
      renderCostMarkdown(report, "1.2.3"),
    );
  });

  it("names every resource it could not price, so the gap is visible", () => {
    const md = renderCostMarkdown(
      one('resource "azurerm_redis_cache" "c" {}'),
      "1.0.0",
    );
    expect(md).toContain("Not priced");
    expect(md).toContain("azurerm_redis_cache.c");
  });

  it("still carries the honesty clause when nothing at all was priced", () => {
    const md = renderCostMarkdown(detectIdleFloor([]), "1.0.0");
    expect(md).toContain(IDLE_FLOOR_DOES_NOT_ASSERT);
  });
});
