import { isPathAllowed } from "@infraweaver-io/sandbox/glob";
import { describe, expect, it } from "vitest";
import { DEFAULT_ALLOWED_PATHS } from "#app/mcp/guardrails";
import * as tfquery from "#app/mcp/terraform/tfquery";
import { isQueryFile, parseQueryFile, TFQUERY_SUFFIX } from "#app/mcp/terraform/tfquery";
import { isTerraformFile } from "#app/mcp/terraform/types";

const QUERY = [
  `list "google_compute_instance" "europe" {`,
  `  provider         = google.europe`,
  `  include_resource = true`,
  `  limit            = 50`,
  `  config {`,
  `    zone = "europe-west1-b"`,
  `  }`,
  `}`,
  ``,
  `list "aws_s3_bucket" "legacy" {`,
  `  provider = aws`,
  `}`,
  ``,
].join("\n");

describe("parseQueryFile", () => {
  it("reads each list block's type, name, provider and options", () => {
    const lists = parseQueryFile(QUERY);
    expect(lists).toHaveLength(2);
    expect(lists[0]).toEqual({
      resourceType: "google_compute_instance",
      name: "europe",
      provider: "google.europe",
      limit: "50",
      includeResource: true,
      line: 1,
    });
    expect(lists[1]).toMatchObject({
      resourceType: "aws_s3_bucket",
      name: "legacy",
      provider: "aws",
      // Terraform's own default is 100; reporting null instead of inventing that
      // number keeps "what the file says" separate from "what Terraform will do".
      limit: null,
      includeResource: false,
      line: 10,
    });
  });

  it("is not fooled by a `config` sub-block or by the word `list` in a string", () => {
    const hcl = `list "aws_instance" "a" {\n  provider = aws\n  config {\n    filter = "list \\"x\\" \\"y\\" {"\n  }\n}\n`;
    expect(parseQueryFile(hcl)).toHaveLength(1);
  });

  it("returns nothing for a file with no list blocks", () => {
    expect(parseQueryFile(`resource "aws_s3_bucket" "b" {}\n`)).toEqual([]);
  });
});

describe("isQueryFile", () => {
  it("matches the reserved extension, case-insensitively", () => {
    expect(isQueryFile("infra/discover.tfquery.hcl")).toBe(true);
    expect(isQueryFile("Discover.TFQuery.HCL")).toBe(true);
  });

  it("does not match ordinary Terraform or a bare .hcl", () => {
    expect(isQueryFile("main.tf")).toBe(false);
    expect(isQueryFile("terragrunt.hcl")).toBe(false);
  });
});

// The hard rule from the Phase-3 plan: query results NEVER reach remediation.
// Each assertion below covers one independent barrier, so no single refactor can
// quietly remove the guarantee.
describe("query files can never reach remediation", () => {
  it("barrier 1: the module exposes no way to turn a query into a finding", () => {
    // Every other rule module here ships a `*ToConcerns` builder. This one must
    // not — the absence is the design, so it is asserted rather than assumed.
    const exported = Object.keys(tfquery);
    expect(exported.filter((k) => /concern/i.test(k))).toEqual([]);
  });

  it("barrier 2: a query file is not a Terraform file, so the fix loop drops it", () => {
    // `buildConcernResult` filters on this, and every fixer-feeding surface
    // routes through it.
    expect(isTerraformFile(`discover${TFQUERY_SUFFIX}`)).toBe(false);
  });

  it("barrier 3: the push guardrail refuses to write one", () => {
    expect(isPathAllowed(`discover${TFQUERY_SUFFIX}`, [...DEFAULT_ALLOWED_PATHS])).toBe(false);
    expect(isPathAllowed(`infra/discover${TFQUERY_SUFFIX}`, [...DEFAULT_ALLOWED_PATHS])).toBe(
      false,
    );
    // control: an ordinary Terraform file IS writable, so the check above is
    // testing the extension and not a broken glob.
    expect(isPathAllowed("infra/main.tf", [...DEFAULT_ALLOWED_PATHS])).toBe(true);
  });
});
