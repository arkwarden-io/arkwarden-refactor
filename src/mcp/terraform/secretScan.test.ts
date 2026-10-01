import { describe, expect, it } from "vitest";
import { parseBetterleaksReport } from "#app/mcp/terraform/secretScan";

const report = (findings: unknown[]) =>
  JSON.stringify({
    schema_version: "1",
    findings,
    scan: { state: "complete", betterleaks_version: "v2.0.0-rc.1", num_findings: findings.length },
  });

describe("parseBetterleaksReport", () => {
  it("makes each v2 finding a critical concern, relative to the scan directory", () => {
    const {
      concerns: [c],
    } = parseBetterleaksReport(
      report([
        {
          rule_id: "aws-access-token",
          description: "AWS access key",
          confidence: "high",
          location: { path: "infra/envs/prod/terraform.tfvars", start_line: 3 },
          match: { value: "REDACTED" },
          attributes: { "git.sha": "84ba3de1234567890" },
        },
      ]),
      "infra/",
    );
    expect(c).toMatchObject({
      rule_id: "betterleaks:aws-access-token",
      severity: "critical",
      location: { file: "envs/prod/terraform.tfvars", line: 3 },
      evidence: "AWS access key: a secret is added in commit 84ba3de (value redacted)",
    });
  });

  it("reports a low-confidence match without gating on it, and skips files outside the scan", () => {
    const { concerns } = parseBetterleaksReport(
      report([
        {
          rule_id: "generic-api-key",
          confidence: "low",
          location: { path: "infra/x.tf", start_line: 1 },
        },
        { rule_id: "generic-api-key", location: { path: "app/server.go", start_line: 9 } },
      ]),
      "infra/",
    );
    expect(concerns.map((c) => [c.location.file, c.severity])).toEqual([["x.tf", "medium"]]);
  });

  it("says whether the scan completed", () => {
    expect(parseBetterleaksReport(report([])).complete).toBe(true);
    const incomplete = JSON.stringify({
      schema_version: "1",
      findings: [],
      scan: { state: "incomplete" },
    });
    expect(parseBetterleaksReport(incomplete).complete).toBe(false);
  });

  it("refuses a v1 report rather than misreading it", () => {
    expect(() => parseBetterleaksReport(JSON.stringify([{ RuleID: "x", File: "a.tf" }]))).toThrow(
      /betterleaks v2 is required/,
    );
  });
});
