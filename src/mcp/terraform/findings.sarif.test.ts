import { describe, expect, it } from "vitest";
import { buildSarifReport } from "#app/mcp/terraform/findings";
import type { Concern } from "#app/mcp/terraform/types";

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
