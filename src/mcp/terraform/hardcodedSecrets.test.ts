import { describe, expect, it } from "vitest";
import {
  findHardcodedSecrets,
  isSecretName,
  scanHardcodedSecrets,
} from "#app/mcp/terraform/hardcodedSecrets";

const at = (hcl: string) => findHardcodedSecrets(hcl).map((h) => `${h.name}:${h.line}`);

describe("isSecretName", () => {
  it("reads the last word of the name", () => {
    for (const n of [
      "password",
      "master_password",
      "db-passwd",
      "client_secret",
      "auth",
      "auth_token",
      "githubToken",
      "api_key",
      "secret_key",
      "private_key",
      "apikey",
    ]) {
      expect(isSecretName(n), n).toBe(true);
    }
  });

  it("ignores names that only mention a secret", () => {
    for (const n of [
      "password_length",
      "secret_name",
      "secret_arn",
      "token_validity_units",
      "authorization",
      "auth_type",
      "access_key",
      "kms_key",
      "key",
      "creation_token",
      "idempotency_token",
      "generate_secret_id",
    ]) {
      expect(isSecretName(n), n).toBe(false);
    }
  });
});

describe("findHardcodedSecrets", () => {
  it("finds a literal in a Lambda environment variable map", () => {
    // sandbox #199: no scanner caught this, the gate passed
    const hcl = `resource "aws_lambda_function" "charge" {
  function_name = "cache-charge"
  environment {
    variables = {
      web_url = "http://example.internal"
      auth    = "cg-flagshop-Pr0d!2026-q4-9f3a71"
    }
  }
}`;
    expect(at(hcl)).toEqual(["auth:6"]);
    expect(findHardcodedSecrets(hcl)[0]?.holder).toBe('resource "aws_lambda_function" "charge"');
  });

  it("finds a literal argument, a locals entry and a module input", () => {
    const hcl = `resource "aws_db_instance" "db" {
  username = "root"
  password = "T2kVB3zgeN3YbrKS" # set by the installer
}
locals {
  api_key = "k-123456"
}
module "app" {
  source         = "./app"
  client_secret  = "s3cr3t-value"
}`;
    expect(at(hcl)).toEqual(["password:3", "api_key:6", "client_secret:10"]);
  });

  it("finds a secret variable's literal default, not a reference or another variable's", () => {
    const hcl = `variable "db_password" {
  type      = string
  sensitive = true
  default   = "hunter2-prod"
}
variable "region" {
  default = "eu-west-1"
}
variable "api_token" {
  type = string
}`;
    expect(at(hcl)).toEqual(["db_password:4"]);
  });

  it("reads quoted keys and jsonencode objects, and skips heredoc bodies and outputs", () => {
    const hcl = `resource "aws_ecs_task_definition" "t" {
  container_definitions = jsonencode([{
    environment = { "DB_PASSWORD" = "pg-admin-2026" }
  }])
  user_data = <<-EOT
    password = "inside-a-script"
  EOT
}
output "admin_password" {
  value = "not-an-argument"
}`;
    expect(at(hcl)).toEqual(["DB_PASSWORD:3"]);
  });

  it("is silent on references, interpolations, functions and placeholders", () => {
    const hcl = `resource "aws_db_instance" "db" {
  password = var.db_password
  # password = "commented-out"
}
resource "aws_lambda_function" "f" {
  environment {
    variables = {
      auth   = "\${var.prefix}-auth"
      token  = random_password.t.result
      secret = ""
      api_key = "********"
      password = "<set me>"
    }
  }
}
resource "aws_api_gateway_method" "m" {
  authorization = "NONE"
}
resource "aws_efs_file_system" "fs" {
  creation_token = "my-efs"
}
resource "aws_cognito_user_pool_client" "c" {
  token_validity_units {
    refresh_token = "days"
    access_token  = "hours"
  }
}
provider "aws" {
  access_key = "test"
  secret_key = "test"
  token      = "mock_session_token"
}`;
    expect(at(hcl)).toEqual([]);
  });
});

describe("scanHardcodedSecrets (the native rule)", () => {
  it("emits a high security concern that never quotes the value", () => {
    const concerns = scanHardcodedSecrets([
      {
        path: "db.tf",
        hcl: `resource "aws_db_instance" "db" {\n  password = "T2kVB3zgeN3YbrKS"\n}`,
      },
    ]);
    expect(concerns).toHaveLength(1);
    expect(concerns[0]).toMatchObject({
      rule_id: "infraweaver:hardcoded-secret-argument",
      severity: "high",
      category: "security",
      location: { file: "db.tf", line: 2 },
    });
    expect(JSON.stringify(concerns[0])).not.toContain("T2kVB3zgeN3YbrKS");
    expect(concerns[0]?.remediation_hint).toMatch(/^Rotate/);
  });
});
