import { describe, expect, it } from "vitest";
import { scanCloudNames } from "#app/mcp/terraform/cloudNames";
import { type NamingPolicy, parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";

const file = (hcl: string) => [{ path: "main.tf", hcl }];
const policy = (block: Record<string, unknown>): NamingPolicy =>
  parseNamingPolicy(JSON.stringify(block)).policy!;
const rules = (hcl: string, p: NamingPolicy | null) =>
  scanCloudNames(file(hcl), p).map((c) => [c.rule_id, c.location.line]);

describe("scanCloudNames", () => {
  it("reports nothing without a naming block", () => {
    expect(
      scanCloudNames(file(`resource "azurerm_storage_account" "s" { name = "Bad-Name" }`), null),
    ).toEqual([]);
  });

  it("reports a literal name Azure would refuse, at the name's line", () => {
    const hcl = `resource "azurerm_storage_account" "logs" {
  location = "uksouth"
  name     = "st-logs-prod"
}`;
    const [c, ...rest] = scanCloudNames(file(hcl), policy({}));
    expect(rest).toEqual([]);
    expect([c?.rule_id, c?.location.line, c?.severity, c?.category]).toEqual([
      "arkwarden:name-invalid",
      3,
      "medium",
      "correctness",
    ]);
    expect(c?.evidence).toContain("Lowercase letters and numbers");
    expect(c?.remediation_hint).toContain("unique across all of Azure");
  });

  it("reports a name that is too long", () => {
    const hcl = `resource "azurerm_key_vault" "kv" { name = "kv-${"x".repeat(30)}" }`;
    expect(rules(hcl, policy({}))).toEqual([["arkwarden:name-invalid", 1]]);
  });

  it("skips names it cannot know, and types with no published rule", () => {
    const hcl = `resource "azurerm_storage_account" "a" { name = "st\${var.env}" }
resource "azurerm_storage_account" "b" { name = var.name }
resource "aws_s3_bucket" "c" { bucket = "Not_Azure" }`;
    expect(rules(hcl, policy({ preset: "azure-caf" }))).toEqual([]);
  });

  it("skips an exempt address", () => {
    const hcl = `resource "azurerm_storage_account" "legacy_logs" { name = "Legacy-Logs" }`;
    expect(
      rules(hcl, policy({ preset: "azure-caf", exempt: ["azurerm_storage_account.legacy_*"] })),
    ).toEqual([]);
  });

  describe("the azure-caf preset", () => {
    const caf = policy({ preset: "azure-caf" });

    it("accepts the abbreviation as any dash-separated word, or as the prefix of a name with no separators", () => {
      const hcl = `resource "azurerm_key_vault" "a" { name = "kv-app-prod" }
resource "azurerm_key_vault" "b" { name = "app-prod-kv" }
resource "azurerm_storage_account" "c" { name = "stappprod001" }`;
      expect(rules(hcl, caf)).toEqual([]);
    });

    it("reports a name without it, as advisory style", () => {
      const hcl = `resource "azurerm_key_vault" "a" { name = "secrets-prod" }`;
      const [c] = scanCloudNames(file(hcl), caf);
      expect([c?.rule_id, c?.severity, c?.category]).toEqual([
        "arkwarden:name-off-convention",
        "low",
        "style",
      ]);
      expect(c?.evidence).toContain("`kv`");
      expect(c?.remediation_hint).toContain("only while the plan shows the resource as new");
    });

    it("does not read a longer word that starts with the abbreviation as the abbreviation", () => {
      expect(rules(`resource "azurerm_key_vault" "a" { name = "kvstore-prod" }`, caf)).toHaveLength(
        1,
      );
    });

    it("chooses the abbreviation from the resource's arguments", () => {
      const hcl = `resource "azurerm_cognitive_account" "a" {
  kind = "OpenAI"
  name = "oai-chat-prod"
}
resource "azurerm_cognitive_account" "b" {
  kind = "OpenAI"
  name = "ais-chat-prod"
}`;
      expect(rules(hcl, caf)).toEqual([["arkwarden:name-off-convention", 7]]);
    });

    it("says nothing when the vendor publishes no abbreviation for the resource", () => {
      const hcl = `resource "azurerm_cognitive_account" "a" { name = "anything-goes" }`;
      expect(rules(hcl, caf)).toEqual([]);
    });
  });

  describe("a team pattern", () => {
    const team = policy({
      pattern: "{abbr}-{workload}-{env}-{region}-{instance}",
      env: ["dev", "prod"],
      regions: { uksouth: "uks", westeurope: "weu" },
    });

    it("accepts a matching name, and the same words run together where the vendor allows no dash", () => {
      const hcl = `resource "azurerm_key_vault" "a" {
  location = "uksouth"
  name     = "kv-app-prod-uks-001"
}
resource "azurerm_storage_account" "b" { name = "stappdevweu01" }`;
      expect(rules(hcl, team)).toEqual([]);
    });

    it("treats a location named like an object property as an unlisted location", () => {
      const hcl = `resource "azurerm_key_vault" "a" {
  location = "constructor"
  name     = "kv-app-prod-uks-001"
}`;
      expect(rules(hcl, team)).toEqual([]);
    });

    it("reports an unknown environment, and a region code that is not the resource's location", () => {
      const hcl = `resource "azurerm_key_vault" "a" { name = "kv-app-qa-uks-001" }
resource "azurerm_key_vault" "b" {
  location = "westeurope"
  name     = "kv-app-prod-uks-001"
}`;
      const concerns = scanCloudNames(file(hcl), team);
      expect(concerns.map((c) => c.location.line)).toEqual([1, 4]);
      expect(concerns[1]?.evidence).toContain("`kv-{workload}-{env}-weu-{instance}`");
    });
  });

  describe("a hostile name", () => {
    const open = policy({ pattern: "{abbr}-{workload}-{env}-{region}-{instance}" });
    const time = (hcl: string) => {
      const start = performance.now();
      const found = rules(hcl, open);
      return { found, ms: performance.now() - start };
    };

    it("is not matched against the convention when it is far longer than any name", () => {
      const { found, ms } = time(
        `resource "azurerm_key_vault" "a" { name = "${"a".repeat(50000)}!" }`,
      );
      expect(ms).toBeLessThan(200);
      expect(found).not.toContainEqual(["arkwarden:name-off-convention", 1]);
    });

    it("returns quickly for a near-miss of four open slots with the separators dropped", () => {
      const { found, ms } = time(
        `resource "azurerm_storage_account" "a" { name = "st${"a".repeat(100)}!" }`,
      );
      expect(ms).toBeLessThan(200);
      expect(found).toContainEqual(["arkwarden:name-off-convention", 1]);
    });
  });

  it("reports both rules on one name when both apply", () => {
    const hcl = `resource "azurerm_storage_account" "a" { name = "Logs" }`;
    expect(rules(hcl, policy({ preset: "azure-caf" }))).toEqual([
      ["arkwarden:name-invalid", 1],
      ["arkwarden:name-off-convention", 1],
    ]);
  });
});
