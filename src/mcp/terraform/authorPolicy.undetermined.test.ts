import type { PolicyRuleSpec } from "@arkwarden/policy-spec/spec";
import { describe, expect, it, vi } from "vitest";
import { PolicyAuthorTool } from "#app/mcp/terraform/tools/authorPolicy";

// A self-test fixture that runs out of time is timing-dependent, so the report is
// stubbed: `passed` stays true, as the package computes it without `undetermined`.
vi.mock("@arkwarden/policy-spec/spec", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/policy-spec/spec")>();
  return {
    ...actual,
    selfTestSpec: (spec: PolicyRuleSpec) => ({
      ...actual.selfTestSpec(spec),
      passed: true,
      undetermined: "too_slow",
    }),
  };
});

const SPEC: PolicyRuleSpec = {
  id: "bucket-naming",
  title: "Bucket names are lower-case",
  source_requirement: "Bucket names use lower-case letters, digits and hyphens.",
  resource_type: "aws_s3_bucket",
  attribute: "bucket",
  operator: "matches",
  value: "^[a-z0-9-]+$",
  when_absent: "compliant",
  severity: "medium",
  theme: "resource-governance",
  message: "bucket name must be lower-case",
  example_compliant: "my-bucket",
  example_violating: "My_Bucket",
};

describe("PolicyAuthorTool — a self-test that could not be checked", () => {
  it("refuses it with its own reason, even though `passed` is true", async () => {
    const t = PolicyAuthorTool() as { execute?: unknown };
    const exec = t.execute as (p: unknown, c: unknown) => Promise<{ content: [{ text: string }] }>;
    const text = (await exec(SPEC, {})).content[0].text;
    expect(text).toContain("code: undetermined");
    expect(text).toContain("could not be checked against its own fixtures");
    expect(text).toContain("too slow");
    expect(text).not.toContain("deny contains msg");
  });
});
