import { describe, expect, it } from "vitest";
import { buildSarifReport } from "#app/mcp/terraform/findings";
import { lineageResolver } from "#app/mcp/terraform/lineage";
import { type Concern, concernKeyOf } from "#app/mcp/terraform/types";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "id",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 12 },
    remediation_hint: null,
    ...overrides,
  };
}

describe("buildSarifReport redaction (LLM02)", () => {
  it("scrubs a secret out of the whole SARIF report (message + rule description) before upload", () => {
    const secret = "ghp_0123456789abcdefghijABCDEF";
    const json = JSON.stringify(
      buildSarifReport([concern({ evidence: `provider block leaked ${secret} in plan output` })]),
    );
    expect(json).not.toContain(secret);
    expect(json).toContain("***");
  });

  it("redacts a secret-shaped suppression justification", () => {
    const secret = "AKIAIOSFODNN7EXAMPLE";
    const json = JSON.stringify(
      buildSarifReport([
        concern({
          suppression: { source: "inline", reason: `waived by ${secret}`, expires: null },
        }),
      ]),
    );
    expect(json).not.toContain(secret);
  });
});

describe("buildSarifReport lineage fingerprints", () => {
  const hcl = [
    'resource "aws_s3_bucket" "logs" {',
    "}",
    'resource "aws_s3_bucket" "data" {',
    "}",
  ].join("\n");
  const keyOf = lineageResolver((file) => (file === "main.tf" ? hcl : null));

  it("gives two resources in one file distinct, line-free fingerprints", () => {
    const report = buildSarifReport(
      [
        concern({ id: "a", location: { file: "main.tf", line: 1 } }),
        concern({ id: "b", location: { file: "main.tf", line: 3 } }),
      ],
      { lineageOf: keyOf },
    );
    const prints = report.runs?.[0]?.results?.map(
      (r) => r.partialFingerprints?.["infraweaver/lineage/v1"],
    );
    expect(prints).toHaveLength(2);
    expect(prints?.[0]).toBeTruthy();
    expect(prints?.[0]).not.toBe(prints?.[1]);
  });

  it("keeps two hits of one rule inside one resource as two alerts, stable across a line shift", () => {
    const sg = ['resource "aws_security_group" "web" {', "  ingress {}", "  ingress {}", "}"].join(
      "\n",
    );
    const prints = (pad: number) => {
      const read = lineageResolver(() => "\n".repeat(pad) + sg);
      return buildSarifReport(
        [
          // emitted out of line order: the ordinal follows the source, not the input
          concern({ id: "second", location: { file: "sg.tf", line: 3 + pad } }),
          concern({ id: "first", location: { file: "sg.tf", line: 2 + pad } }),
        ],
        { lineageOf: read },
      ).runs?.[0]?.results?.map((r) => r.partialFingerprints?.["infraweaver/lineage/v1"]);
    };
    const [second, first] = prints(0) ?? [];
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toBe(`${first}:2`);
    // lines inserted above the resource move both hits; neither fingerprint moves.
    expect(prints(5)).toEqual([second, first]);
  });

  it("marks a result the resolved ledger matches as reintroduced", () => {
    const back = concern({ id: "back" });
    const report = buildSarifReport([back, concern({ id: "new", rule_id: "trivy:OTHER" })], {
      resolved: new Map([[concernKeyOf(back), "2026-08-01"]]),
    });
    const [first, second] = report.runs?.[0]?.results ?? [];
    expect(first?.properties?.reintroduced).toEqual({ resolved_at: "2026-08-01" });
    expect(second?.properties?.reintroduced).toBeUndefined();
  });
});
