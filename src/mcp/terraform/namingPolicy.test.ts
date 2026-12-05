import { describe, expect, it } from "vitest";
import {
  hasConvention,
  isExempt,
  parseNamingPolicy,
  patternProblem,
} from "#app/mcp/terraform/namingPolicy";

const parse = (block: unknown) => parseNamingPolicy(JSON.stringify(block));

describe("parseNamingPolicy", () => {
  it("leaves the rules off with no block", () => {
    expect(parseNamingPolicy(undefined)).toEqual({ policy: null, warnings: [] });
  });

  it("turns on the validity check alone for an empty block", () => {
    const { policy, warnings } = parse({});
    expect(warnings).toEqual([]);
    expect(policy).not.toBeNull();
    expect(hasConvention(policy!)).toBe(false);
  });

  it("reads every field", () => {
    const { policy, warnings } = parse({
      preset: "azure-caf",
      pattern: "{abbr}-{workload}-{env}-{region}-{instance}",
      env: ["dev", "prod"],
      regions: { "UK South": "uks" },
      exempt: ["azurerm_resource_group.legacy_*"],
    });
    expect(warnings).toEqual([]);
    expect(policy).toEqual({
      presets: ["azure-caf"],
      pattern: "{abbr}-{workload}-{env}-{region}-{instance}",
      env: ["dev", "prod"],
      regions: { uksouth: "uks" },
      exempt: ["azurerm_resource_group.legacy_*"],
    });
  });

  it("drops a bad field with a warning and keeps the rest", () => {
    const { policy, warnings } = parse({
      preset: "aws-label",
      pattern: "{abbr}-{team}",
      env: ["prod", "pre prod"],
      colour: "blue",
    });
    expect(policy).toMatchObject({ presets: [], pattern: null, env: ["prod"] });
    expect(warnings).toHaveLength(4);
  });

  it("reads a list of presets, one per cloud, once each", () => {
    const { policy, warnings } = parse({
      preset: ["azure-caf", "Google-Blueprint", "azure-caf", "aws-label"],
    });
    expect(policy?.presets).toEqual(["azure-caf", "google-blueprint"]);
    expect(warnings).toEqual([
      'naming.preset: unknown preset "aws-label" (expected azure-caf or google-blueprint)',
    ]);
  });

  it("turns the rules off when the block is not a mapping", () => {
    expect(parseNamingPolicy('"azure-caf"').policy).toBeNull();
    expect(parseNamingPolicy("{not json").policy).toBeNull();
  });
});

describe("patternProblem", () => {
  it("accepts the known placeholders and refuses others or none", () => {
    expect(patternProblem("{abbr}-{workload}-{env}-{region}-{instance}")).toBeNull();
    expect(patternProblem("{abbr}-{owner}")).toContain("{owner}");
    expect(patternProblem("fixed-name")).toContain("no placeholder");
  });
});

describe("isExempt", () => {
  it("matches an exact address or a prefix ending in *", () => {
    const { policy } = parse({
      exempt: ["azurerm_resource_group.legacy_*", "azurerm_key_vault.kv"],
    });
    expect(isExempt(policy!, "azurerm_resource_group.legacy_app")).toBe(true);
    expect(isExempt(policy!, "azurerm_key_vault.kv")).toBe(true);
    expect(isExempt(policy!, "azurerm_key_vault.kv2")).toBe(false);
  });
});
