import { describe, expect, it } from "vitest";
import { riskScore, scoreConcern, topRisks } from "#app/mcp/terraform/risk";
import type { Concern } from "#app/mcp/terraform/types";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "id1",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "medium",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 1 },
    remediation_hint: null,
    ...overrides,
  };
}

describe("risk scoring", () => {
  it("anchors the score on the severity CVSS value", () => {
    expect(scoreConcern(concern({ severity: "critical" })).factors.severity).toBe(9.5);
    expect(scoreConcern(concern({ severity: "low" })).factors.severity).toBe(2.0);
  });

  it("boosts an internet-exposed security finding", () => {
    expect(
      scoreConcern(concern({ evidence: "security group allows 0.0.0.0/0 ingress" })).factors
        .exposure,
    ).toBe(1.5);
  });

  it("does not apply the exposure bonus to non-security findings", () => {
    expect(
      scoreConcern(concern({ category: "style", evidence: "publicly readable" })).factors.exposure,
    ).toBe(0);
  });

  it("gives a fixability boost to an auto-remediable concern", () => {
    expect(scoreConcern(concern()).factors.fixability).toBe(0.5);
  });

  it("caps the score at 10", () => {
    expect(
      riskScore(concern({ severity: "critical", evidence: "0.0.0.0/0 public ingress exposed" })),
    ).toBeLessThanOrEqual(10);
  });

  it("ranks the riskiest concerns first", () => {
    const ranked = topRisks([
      concern({
        id: "low1",
        severity: "low",
        category: "style",
        rule_id: "tflint:fmt",
        evidence: "format",
      }),
      concern({ id: "crit1", severity: "critical", evidence: "0.0.0.0/0 public ingress" }),
    ]);
    expect(ranked[0]?.concern_id).toBe("crit1");
    expect(ranked).toHaveLength(2);
  });
});
