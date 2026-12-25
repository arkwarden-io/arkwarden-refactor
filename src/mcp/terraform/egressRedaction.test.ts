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

describe("snippetForEgress: values the quoted-literal rule cannot see", () => {
  const snippet = (code_snippet: string) =>
    snippetForEgress({ source: "checkov", rule_id: "checkov:CKV_AWS_16", code_snippet } as never);

  it("masks the body of a heredoc assigned to a credential-named key", () => {
    const out = snippet(
      'resource "aws_db_instance" "db" {\n  storage_encrypted = false\n  password = <<-EOT\n    hunter2hunter2\n    second line\n  EOT\n  port = 5432\n}',
    );
    expect(out).not.toContain("hunter2hunter2");
    expect(out).not.toContain("second line");
    expect(out).toContain("storage_encrypted = false");
    expect(out).toContain("port = 5432");
  });

  it("masks a heredoc body the snippet cuts off before its terminator", () => {
    const out = snippet("password = <<EOT\nhunter2hunter2\nstill secret");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("still secret");
  });

  it("does not end a plain `<<` heredoc at an indented line that merely looks like the terminator", () => {
    const out = snippet("password = <<EOT\n  EOT\nhunter2hunter2\nEOT\nregion = var.region");
    expect(out).not.toContain("hunter2hunter2");
    expect(out).toContain("region = var.region");
  });

  it("masks a short secret-named key inside jsonencode(...)", () => {
    const out = snippet(
      'value = jsonencode({ user = "admin", pw = "hunter2hunter2", nested = { token = "abc123xyz" } })',
    );
    expect(out).not.toContain("hunter2hunter2");
    expect(out).not.toContain("abc123xyz");
    expect(out).toContain('user = "admin"');
  });

  it("masks `export NAME=value` and bare NAME=value for credential-like names inside a string", () => {
    const out = snippet(
      "user_data = \"#!/bin/bash\\nexport DB_PASS=hunter2hunter2\\nAPI_TOKEN='tok3n' run-app --port 80\"",
    );
    expect(out).not.toContain("hunter2hunter2");
    expect(out).not.toContain("tok3n");
    expect(out).toContain("run-app --port 80");
  });

  it("leaves a snippet with no credential-named assignment readable", () => {
    const code =
      'resource "aws_s3_bucket" "b" {\n  bucket = "logs"\n  kms_key_id = aws_kms_key.a.arn\n  tags = { Env = "prod" }\n  user_data = "export REGION=eu-west-2"\n}';
    expect(snippet(code)).toBe(code);
  });

  it("masks a credential key whose name runs on past any length cap, in each assignment form", () => {
    const long = `password_${"x".repeat(200)}`;
    const out = snippet(
      `${long} = "hunter2hunter2"\n${long.toUpperCase()}=hunter3hunter3\n${long} = <<EOT\nhunter4hunter4\nEOT\n`,
    );
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("hunter3");
    expect(out).not.toContain("hunter4");
  });

  it("still masks a credential nested in the quoted value of an ordinary key", () => {
    const out = snippet(`value = "{ pw: 'hunter2hunter2' }"\nother = { api = "k" }`);
    expect(out).not.toContain("hunter2hunter2");
  });

  it("drops a snippet that spells a secret the masks cannot see", () => {
    expect(snippet('password = join("", ["hun", "ter2"])')).toBeNull();
    expect(snippet('x = join("", ["AKIA", "FAKEFAKEFAKE0000"])')).toBeNull();
    expect(snippet('password = join("-", [var.a, "b"])')).not.toBeNull();
  });

  it("stays linear on a long run of name characters", () => {
    const start = Date.now();
    snippet(`${"a-".repeat(100_000)}=`);
    snippet(`${"password".repeat(20_000)} "`);
    snippet(`password = <<EOT\n${"x\n".repeat(100_000)}`);
    snippet(`${"password_".repeat(20_000)}=`);
    snippet(`${"a ".repeat(100_000)}= "`);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
