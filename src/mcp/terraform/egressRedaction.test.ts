import { describe, expect, it } from "vitest";
import { isSecretFinding, snippetForEgress } from "#app/mcp/terraform/egressRedaction";

describe("isSecretFinding", () => {
  it.each([
    ["checkov", "checkov:CKV_AWS_41"],
    ["checkov", "checkov:CKV_AWS_45"],
    ["checkov", "checkov:CKV_AWS_46"],
    ["checkov", "checkov:CKV_AZURE_45"],
    ["trivy", "trivy:AVD-AWS-0036"],
    ["checkov", "checkov:CKV_SECRET_6"],
    ["betterleaks", "betterleaks:generic-api-key"],
  ])("%s %s is about a credential in the source", (source, rule_id) => {
    expect(isSecretFinding({ source, rule_id } as never)).toBe(true);
  });

  it("is not true of an ordinary encryption check", () => {
    expect(isSecretFinding({ source: "checkov", rule_id: "checkov:CKV_AWS_16" } as never)).toBe(
      false,
    );
  });
});

describe("snippetForEgress", () => {
  const concern = (code_snippet: string | null | undefined, rule_id = "checkov:CKV_AWS_16") =>
    ({ source: "checkov", rule_id, code_snippet }) as never;

  it("sends no snippet for a checkov hard-coded-secret check", () => {
    expect(snippetForEgress(concern('secret_key = "abc"', "checkov:CKV_AWS_41"))).toBeNull();
  });

  it("masks a literal password inside the snippet of an unrelated finding", () => {
    const out = snippetForEgress(
      concern(
        'resource "aws_db_instance" "db" {\n  storage_encrypted = false\n  password = "hunter2"\n}',
      ),
    );
    expect(out).toContain("storage_encrypted = false");
    expect(out).not.toContain("hunter2");
    expect(out).toContain('password = "***"');
  });

  it("masks credential-named keys in JSON and environment blocks, not references", () => {
    const out = snippetForEgress(
      concern(
        'environment { variables = { DB_PASSWORD = "p4ss", "api_key": "k3y", region = var.region, kms_key_id = aws_kms_key.a.arn } }',
      ),
    );
    expect(out).not.toContain("p4ss");
    expect(out).not.toContain("k3y");
    expect(out).toContain("region = var.region");
    expect(out).toContain("aws_kms_key.a.arn");
  });

  it("keeps null and undefined as they are", () => {
    expect(snippetForEgress(concern(null))).toBeNull();
    expect(snippetForEgress(concern(undefined))).toBeUndefined();
  });
});
