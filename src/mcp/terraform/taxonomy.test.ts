import { describe, expect, it } from "vitest";
import { canonicalClassOf, dedupeCrossScanner } from "#app/mcp/terraform/taxonomy";
import type { Concern } from "#app/mcp/terraform/types";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "id",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "evidence",
    location: { file: "s3.tf", line: 1 },
    remediation_hint: null,
    ...overrides,
  };
}

describe("canonicalClassOf", () => {
  it("maps equivalent rule IDs across scanners to one class", () => {
    expect(canonicalClassOf(concern({ rule_id: "trivy:AVD-AWS-0088" }))).toBe("aws-s3-encryption");
    expect(canonicalClassOf(concern({ rule_id: "checkov:CKV_AWS_19" }))).toBe("aws-s3-encryption");
    expect(canonicalClassOf(concern({ rule_id: "tfsec:aws-s3-enable-bucket-encryption" }))).toBe(
      "aws-s3-encryption",
    );
  });

  it("returns null for an unknown rule", () => {
    expect(canonicalClassOf(concern({ rule_id: "tflint:terraform_naming" }))).toBeNull();
  });
});

describe("dedupeCrossScanner", () => {
  it("merges the same misconfig flagged by two tools into one finding", () => {
    const trivy = concern({
      id: "t",
      source: "trivy",
      rule_id: "trivy:AVD-AWS-0088",
      severity: "high",
    });
    const checkov = concern({
      id: "c",
      source: "checkov",
      rule_id: "checkov:CKV_AWS_19",
      severity: "critical",
      location: { file: "s3.tf", line: 5 },
    });
    const out = dedupeCrossScanner([trivy, checkov]);
    expect(out).toHaveLength(1);
    expect(out[0]?.canonical_class).toBe("aws-s3-encryption");
    expect(out[0]?.flagged_by).toEqual(["checkov", "trivy"]);
    expect(out[0]?.severity).toBe("critical"); // highest severity wins
    expect(out[0]?.evidence).toBe("S3 bucket not encrypted at rest");
  });

  it("does NOT merge two distinct same-tool resources in one file", () => {
    const a = concern({ id: "a", source: "checkov", rule_id: "checkov:CKV_AWS_19" });
    const b = concern({
      id: "b",
      source: "checkov",
      rule_id: "checkov:CKV_AWS_19",
      location: { file: "s3.tf", line: 40 },
    });
    const out = dedupeCrossScanner([a, b]);
    expect(out).toHaveLength(2);
    // both still tagged with the class + their single tool
    expect(out.every((c) => c.canonical_class === "aws-s3-encryption")).toBe(true);
    expect(out.every((c) => c.flagged_by?.length === 1)).toBe(true);
  });

  it("passes through concerns with no canonical class untouched", () => {
    const style = concern({
      id: "s",
      source: "tflint",
      rule_id: "tflint:terraform_naming",
      category: "style",
    });
    const out = dedupeCrossScanner([style]);
    expect(out).toEqual([style]);
  });

  it("does not merge the same class across different files", () => {
    const a = concern({
      id: "a",
      source: "trivy",
      rule_id: "trivy:AVD-AWS-0088",
      location: { file: "a.tf", line: 1 },
    });
    const b = concern({
      id: "b",
      source: "checkov",
      rule_id: "checkov:CKV_AWS_19",
      location: { file: "b.tf", line: 1 },
    });
    expect(dedupeCrossScanner([a, b])).toHaveLength(2);
  });
});
