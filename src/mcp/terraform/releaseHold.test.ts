import { describe, expect, it } from "vitest";
import {
  applyReleasePolicy,
  DEFAULT_RELEASE_POLICY,
  isHashicorpSource,
  type ReleasePolicy,
} from "#app/mcp/terraform/releaseHold";
import { HASHICORP_BREACH_START } from "#app/mcp/terraform/supplyChainIncident";

const NOW = new Date("2026-12-20T12:00:00Z");
const hold: ReleasePolicy = { hashicorpHold: true, minAgeDays: 0 };
const age7: ReleasePolicy = { hashicorpHold: false, minAgeDays: 7 };
const both: ReleasePolicy = { hashicorpHold: true, minAgeDays: 7 };
const off: ReleasePolicy = { hashicorpHold: false, minAgeDays: 0 };

describe("defaults", () => {
  it("holds HashiCorp releases and waits a week for any new release", () => {
    expect(DEFAULT_RELEASE_POLICY).toEqual({ hashicorpHold: true, minAgeDays: 7 });
    expect(HASHICORP_BREACH_START).toBe("2026-12-05T00:00:00Z");
  });
});

describe("isHashicorpSource", () => {
  it.each([
    ["hashicorp/aws", true],
    ["HashiCorp/azurerm", true],
    ["registry.terraform.io/hashicorp/google", true],
    ["hashicorp/consul/aws", true],
    ["registry.terraform.io/hashicorp/consul/aws", true],
    ["integrations/github", false],
    ["terraform-aws-modules/vpc/aws", false],
    ["registry.opentofu.org/hashicorp/aws", true],
    ["acme/hashicorp/aws", false],
    ["hashicorp-evil/aws", false],
    ["", false],
  ])("%s -> %s", (source, expected) => {
    expect(isHashicorpSource(source)).toBe(expected);
  });
});

describe("applyReleasePolicy", () => {
  const rel = (version: string, publishedAt: string | null) => ({ version, publishedAt });

  it.each([
    {
      name: "a HashiCorp release at the cut-off instant is held",
      source: "hashicorp/aws",
      releases: [rel("6.75.0", "2026-12-03T10:00:00Z"), rel("6.76.0", "2026-12-05T00:00:00Z")],
      policy: hold,
      allowed: ["6.75.0"],
      skipped: [{ version: "6.76.0", reason: "hashicorp-breach-hold" }],
    },
    {
      name: "one second before the cut-off is allowed",
      source: "hashicorp/aws",
      releases: [rel("6.75.1", "2026-12-04T23:59:59Z")],
      policy: hold,
      allowed: ["6.75.1"],
      skipped: [],
    },
    {
      name: "a non-HashiCorp provider is not held after the cut-off",
      source: "integrations/github",
      releases: [rel("6.9.0", "2026-12-06T00:00:00Z")],
      policy: hold,
      allowed: ["6.9.0"],
      skipped: [],
    },
    {
      name: "lifting the hold releases a HashiCorp version",
      source: "hashicorp/aws",
      releases: [rel("6.76.0", "2026-12-06T00:00:00Z")],
      policy: off,
      allowed: ["6.76.0"],
      skipped: [],
    },
    {
      name: "minimum age keeps a six day old release back",
      source: "integrations/github",
      releases: [rel("6.9.0", "2026-12-13T12:00:01Z"), rel("6.8.0", "2026-12-01T00:00:00Z")],
      policy: age7,
      allowed: ["6.8.0"],
      skipped: [{ version: "6.9.0", reason: "too-new" }],
    },
    {
      name: "a release exactly as old as the minimum is allowed",
      source: "integrations/github",
      releases: [rel("6.9.0", "2026-12-13T12:00:00Z")],
      policy: age7,
      allowed: ["6.9.0"],
      skipped: [],
    },
    {
      name: "minimum age zero disables the age rule",
      source: "integrations/github",
      releases: [rel("6.9.0", "2026-12-20T11:59:00Z")],
      policy: off,
      allowed: ["6.9.0"],
      skipped: [],
    },
    {
      name: "a future-dated release is too new",
      source: "integrations/github",
      releases: [rel("6.9.0", "2027-01-01T00:00:00Z")],
      policy: age7,
      allowed: [],
      skipped: [{ version: "6.9.0", reason: "too-new" }],
    },
    {
      name: "the hold wins over age when both apply",
      source: "hashicorp/azurerm",
      releases: [rel("5.17.0", "2026-12-06T00:00:00Z")],
      policy: both,
      allowed: [],
      skipped: [{ version: "5.17.0", reason: "hashicorp-breach-hold" }],
    },
    {
      name: "an unknown date on a HashiCorp provider is held above the last good release",
      source: "hashicorp/aws",
      releases: [rel("6.75.0", null), rel("6.74.0", null), rel("6.76.0", null)],
      policy: hold,
      allowed: ["6.75.0", "6.74.0"],
      skipped: [{ version: "6.76.0", reason: "publish-date-unknown" }],
    },
    {
      name: "an unknown date on a HashiCorp provider with no known last good release is held",
      source: "hashicorp/random",
      releases: [rel("3.8.0", null)],
      policy: hold,
      allowed: [],
      skipped: [{ version: "3.8.0", reason: "publish-date-unknown" }],
    },
    {
      name: "an unknown date elsewhere cannot be judged and is allowed",
      source: "terraform-aws-modules/vpc/aws",
      releases: [rel("6.5.0", null)],
      policy: both,
      allowed: ["6.5.0"],
      skipped: [],
    },
    {
      name: "an unknown date with the hold lifted is allowed",
      source: "hashicorp/aws",
      releases: [rel("6.76.0", null)],
      policy: age7,
      allowed: ["6.76.0"],
      skipped: [],
    },
    {
      name: "an unparseable date is treated as unknown",
      source: "hashicorp/google",
      releases: [rel("8.12.0", "yesterday"), rel("8.13.0", "yesterday")],
      policy: hold,
      allowed: ["8.12.0"],
      skipped: [{ version: "8.13.0", reason: "publish-date-unknown" }],
    },
  ])("$name", ({ source, releases, policy, allowed, skipped }) => {
    const out = applyReleasePolicy({ source, releases, policy, now: NOW });
    expect(out.allowed).toEqual(allowed);
    expect(out.skipped.map((s) => ({ version: s.version, reason: s.reason }))).toEqual(skipped);
  });

  it("explains each skip in words naming the incident or the age", () => {
    const out = applyReleasePolicy({
      source: "hashicorp/aws",
      releases: [rel("6.76.0", "2026-12-06T00:00:00Z")],
      policy: hold,
      now: NOW,
    });
    expect(out.skipped[0]?.message).toMatch(/5 December 2026/);
    expect(out.skipped[0]?.message).toMatch(/hashicorp_release_hold/);
    const young = applyReleasePolicy({
      source: "integrations/github",
      releases: [rel("6.9.0", "2026-12-19T00:00:00Z")],
      policy: age7,
      now: NOW,
    });
    expect(young.skipped[0]?.message).toMatch(/7 days/);
    expect(young.skipped[0]?.message).toMatch(/minimum_release_age_days/);
  });
});
