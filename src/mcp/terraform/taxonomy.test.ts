import { describe, expect, it } from "vitest";
import {
  CANONICAL_CLASSES,
  canonicalClassOf,
  crossScannerIds,
  dedupeCrossScanner,
} from "#app/mcp/terraform/taxonomy";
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

  it("maps trivy ≥0.7x's unprefixed ids (AWS-0088, AZU-0047) to the same classes", () => {
    expect(canonicalClassOf(concern({ rule_id: "trivy:AWS-0088" }))).toBe("aws-s3-encryption");
    expect(canonicalClassOf(concern({ rule_id: "trivy:AZU-0047" }))).toBe(
      "azure-nsg-unrestricted-ingress",
    );
    const merged = dedupeCrossScanner([
      concern({ id: "t", rule_id: "trivy:AWS-0088" }),
      concern({ id: "c", source: "checkov", rule_id: "checkov:CKV_AWS_19" }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.flagged_by).toEqual(["checkov", "trivy"]);
  });

  it("returns null for an unknown rule", () => {
    expect(canonicalClassOf(concern({ rule_id: "tflint:terraform_naming" }))).toBeNull();
  });

  it("maps the Azure classes across all three naming schemes", () => {
    expect(canonicalClassOf(concern({ rule_id: "trivy:AVD-AZU-0050" }))).toBe(
      "azure-nsg-ssh-from-internet",
    );
    expect(canonicalClassOf(concern({ rule_id: "checkov:CKV_AZURE_10" }))).toBe(
      "azure-nsg-ssh-from-internet",
    );
    expect(
      canonicalClassOf(concern({ rule_id: "tfsec:azure-network-ssh-blocked-from-internet" })),
    ).toBe("azure-nsg-ssh-from-internet");
  });

  it("maps the GCP classes across all three naming schemes", () => {
    for (const rule_id of [
      "trivy:AVD-GCP-0071",
      "trivy:GCP-0071",
      "checkov:CKV_GCP_2",
      "tfsec:google-compute-restrict-ssh-access",
    ]) {
      expect(canonicalClassOf(concern({ rule_id }))).toBe("gcp-firewall-ssh-from-internet");
    }
    expect(canonicalClassOf(concern({ rule_id: "checkov:CKV_GCP_60" }))).toBe(
      "gcp-sql-public-access",
    );
  });

  it("keeps the excluded GCP and Kubernetes checks OUT of the table", () => {
    for (const rule_id of [
      "checkov:CKV_GCP_114",
      "trivy:GCP-0072",
      "checkov:CKV_GCP_13",
      "trivy:KUBE-0001",
      "checkov:CKV_K8S_21",
    ]) {
      expect(canonicalClassOf(concern({ rule_id }))).toBeNull();
    }
  });

  it("gives every rule id exactly one class", () => {
    const seen = new Map<string, string>();
    for (const c of CANONICAL_CLASSES) {
      for (const r of c.rules) {
        expect(seen.get(r), `${r} is in ${seen.get(r)} and ${c.id}`).toBeUndefined();
        seen.set(r, c.id);
      }
    }
  });

  it("keeps the deliberately-excluded near-duplicates OUT of the table", () => {
    // ckv_azure_59 changed meaning across checkov versions; ckv2_azure_34 has
    // OPPOSITE semantics to avd-azu-0029 on the "allow Azure services" rule.
    // Their absence is a decision (see the table's comment), not an omission.
    expect(canonicalClassOf(concern({ rule_id: "checkov:CKV_AZURE_59" }))).toBeNull();
    expect(canonicalClassOf(concern({ rule_id: "checkov:CKV2_AZURE_34" }))).toBeNull();
    expect(canonicalClassOf(concern({ rule_id: "checkov:CKV_AZURE_160" }))).toBeNull();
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

  it("stands down when two tools each flag TWO same-class resources in one file", () => {
    // Two unencrypted buckets in one file, both caught by both tools. Without a
    // resource address there is no way to pair trivy's finding on bucket 1 with
    // checkov's on bucket 1 rather than bucket 2 — a merge here would collapse
    // two real defects into one. The repeated (source, rule) pair is the proof
    // the bucket spans several resources, so nothing merges.
    const out = dedupeCrossScanner([
      concern({
        id: "t1",
        source: "trivy",
        rule_id: "trivy:AVD-AWS-0088",
        location: { file: "s3.tf", line: 1 },
      }),
      concern({
        id: "t2",
        source: "trivy",
        rule_id: "trivy:AVD-AWS-0088",
        location: { file: "s3.tf", line: 40 },
      }),
      concern({
        id: "c1",
        source: "checkov",
        rule_id: "checkov:CKV_AWS_19",
        location: { file: "s3.tf", line: 2 },
      }),
      concern({
        id: "c2",
        source: "checkov",
        rule_id: "checkov:CKV_AWS_19",
        location: { file: "s3.tf", line: 41 },
      }),
    ]);
    expect(out).toHaveLength(4);
    expect(out.every((c) => c.canonical_class === "aws-s3-encryption")).toBe(true);
    expect(out.every((c) => c.flagged_by?.length === 1)).toBe(true);
  });

  it("still merges a multi-rule class on ONE resource — several same-tool rules are not several resources", () => {
    // One bucket missing its public-access block trips four DISTINCT trivy rules
    // and several distinct checkov rules. Distinct rules from one tool are the
    // normal shape of a single resource in a multi-rule class; only a REPEATED
    // (source, rule) pair signals a second resource.
    const out = dedupeCrossScanner([
      concern({
        id: "t1",
        source: "trivy",
        rule_id: "trivy:AVD-AWS-0086",
        location: { file: "s3.tf", line: 3 },
      }),
      concern({
        id: "t2",
        source: "trivy",
        rule_id: "trivy:AVD-AWS-0087",
        location: { file: "s3.tf", line: 3 },
      }),
      concern({
        id: "c1",
        source: "checkov",
        rule_id: "checkov:CKV_AWS_53",
        location: { file: "s3.tf", line: 3 },
      }),
      concern({
        id: "c2",
        source: "checkov",
        rule_id: "checkov:CKV_AWS_54",
        location: { file: "s3.tf", line: 3 },
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.canonical_class).toBe("aws-s3-public-access");
    expect(out[0]?.flagged_by).toEqual(["checkov", "trivy"]);
  });

  it("merges an Azure misconfig flagged by trivy and checkov", () => {
    const out = dedupeCrossScanner([
      concern({
        id: "t",
        source: "trivy",
        rule_id: "trivy:AVD-AZU-0022",
        severity: "medium",
        location: { file: "sql.tf", line: 4 },
      }),
      concern({
        id: "c",
        source: "checkov",
        rule_id: "checkov:CKV_AZURE_113",
        severity: "high",
        location: { file: "sql.tf", line: 4 },
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.canonical_class).toBe("azure-sql-public-network-access");
    expect(out[0]?.severity).toBe("high");
    expect(out[0]?.evidence).toBe("Database server allows public network access");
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

describe("crossScannerIds", () => {
  it("names a merged concern by the id of the one the dedupe kept, and every other by its own", () => {
    const trivy = concern({ id: "t", severity: "high" });
    const checkov = concern({
      id: "c",
      source: "checkov",
      rule_id: "checkov:CKV_AWS_19",
      severity: "critical",
    });
    const elsewhere = concern({ id: "e", location: { file: "other.tf", line: 1 } });
    const unclassed = concern({ id: "u", rule_id: "tflint:terraform_required_version" });
    const concerns = [trivy, checkov, elsewhere, unclassed];
    const kept = new Set(dedupeCrossScanner(concerns).map((c) => c.id));
    expect(Object.fromEntries(crossScannerIds(concerns))).toEqual({
      t: "c",
      c: "c",
      e: "e",
      u: "u",
    });
    for (const id of crossScannerIds(concerns).values()) expect(kept.has(id)).toBe(true);
  });

  it("keeps every id of a bucket that does not merge (two resources of one tool)", () => {
    const concerns = [
      concern({ id: "a", source: "checkov", rule_id: "checkov:CKV_AWS_19" }),
      concern({
        id: "b",
        source: "checkov",
        rule_id: "checkov:CKV_AWS_19",
        location: { file: "s3.tf", line: 40 },
      }),
      concern({ id: "t" }),
    ];
    expect(Object.fromEntries(crossScannerIds(concerns))).toEqual({ a: "a", b: "b", t: "t" });
  });
});
