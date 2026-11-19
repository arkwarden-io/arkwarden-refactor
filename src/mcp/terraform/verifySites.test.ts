import { describe, expect, it } from "vitest";
import { declaredAddresses } from "#app/mcp/terraform/scanDelta";
import { resourceAddressAt } from "#app/mcp/terraform/suppressions";
import { resolvedAtSite } from "#app/mcp/terraform/verifySites";

const declared = () => new Set(["aws_security_group.a", "aws_security_group.b"]);
const first = new Map([
  ["K", new Set<string | null>(["aws_security_group.a", "aws_security_group.b"])],
]);

describe("resolvedAtSite", () => {
  it("resolves a finding whose resource the rule left, when it only fires on known ones", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: "aws_security_group.a", file: "main.tf" }],
        current: [{ key: "K", site: "aws_security_group.b" }],
        firstSites: first,
        declared,
      }),
    ).toEqual(["a"]);
  });

  it("keeps the file-level answer when the finding was not in a resource", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: null, file: "main.tf" }],
        current: [{ key: "K", site: "aws_security_group.b" }],
        firstSites: first,
        declared,
      }),
    ).toEqual([]);
  });

  it("keeps it when the rule now fires outside any resource", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: "aws_security_group.a", file: "main.tf" }],
        current: [
          { key: "K", site: "aws_security_group.b" },
          { key: "K", site: null },
        ],
        firstSites: first,
        declared,
      }),
    ).toEqual([]);
  });

  it("keeps it when the run never recorded where the rule first fired", () => {
    expect(
      resolvedAtSite({
        requested: [{ id: "a", key: "K", site: "aws_security_group.a", file: "main.tf" }],
        current: [{ key: "K", site: "aws_security_group.b" }],
        firstSites: new Map(),
        declared,
      }),
    ).toEqual([]);
  });
});

describe("a finding's site and a file's declared addresses", () => {
  it("are spelled alike, so a site still declared is recognised as one", () => {
    const hcl = [
      'resource "aws_s3_bucket" "logs" {',
      '  dynamic "rule" {',
      "    for_each = var.rules",
      "  }",
      "}",
      'data "aws_iam_policy_document" "p" {',
      "  statement {}",
      "}",
      'module "net" {',
      '  source = "./net"',
      "}",
    ].join("\n");
    const declared = new Set(declaredAddresses(hcl));
    const sites = [1, 3, 7].map((line) => resourceAddressAt(hcl, line));
    expect(sites).toEqual([
      "aws_s3_bucket.logs",
      "aws_s3_bucket.logs",
      "data.aws_iam_policy_document.p",
    ]);
    for (const site of sites) expect(declared.has(site as string)).toBe(true);
  });
});
