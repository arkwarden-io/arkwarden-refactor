import { describe, expect, it } from "vitest";
import {
  findHardcodedSecrets,
  findTfvarsSecrets,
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
      "access_key",
      "secret_access_key",
      "AWS_SECRET_ACCESS_KEY",
      "primary_access_key",
      "account_key",
      "client_key",
      "shared_key",
      "preshared_key",
      "pre_shared_key",
      "master_key",
      "connection_string",
      "DB_CONNECTION_STRING",
      "db_secret",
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
      // alone, `secret` names a Secret Manager secret, not its value
      "secret",
      "SECRET",
      "connection",
      "string",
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

  it("is silent on Secret Manager references by a bare `secret` argument", () => {
    const hcl = `resource "google_cloud_run_v2_service" "api" {
  template {
    containers {
      env {
        name = "DB_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = "db-password"
            version = "latest"
          }
        }
      }
    }
  }
}
resource "google_cloudfunctions2_function" "fn" {
  service_config {
    secret_environment_variables {
      key     = "API_KEY"
      secret  = "api-key"
      version = "latest"
    }
  }
}`;
    expect(at(hcl)).toEqual([]);
  });

  it("is silent on a secret-named key whose value is a secret store reference", () => {
    const hcl = `resource "aws_apprunner_service" "svc" {
  source_configuration {
    image_repository {
      image_configuration {
        runtime_environment_secrets = {
          DB_PASSWORD = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:db-AbCdEf"
          API_TOKEN   = "arn:aws:ssm:eu-west-1:123456789012:parameter/prod/api/token"
        }
      }
    }
  }
}
locals {
  db_password     = "/prod/db/password"
  gcp_api_key     = "projects/my-proj/secrets/api-key/versions/latest"
  storage_secret  = "https://my-vault.vault.azure.net/secrets/storage-key/0123abcd"
}`;
    expect(at(hcl)).toEqual([]);
  });

  it("is silent on an enum under an `auth` name, and only there", () => {
    const hcl = `resource "aws_db_proxy" "p" {
  auth {
    auth_scheme = "SECRETS"
    iam_auth    = "DISABLED"
  }
}
resource "aws_lambda_function_url" "u" {
  auth = "NONE"
}
locals {
  a = { auth = "IAM" }
  b = { client_auth = "REQUIRED" }
  password = "HUNTER_TWO"
}`;
    expect(at(hcl)).toEqual(["password:13"]);
  });

  it("is silent on booleans, null, numbers, template directives and block comments", () => {
    const hcl = `locals {
  token    = "true"
  secret_key = "false"
  password = "null"
  api_key  = "8080"
  auth     = "%{ if var.on }on%{ endif }"
  port = 1 /* a comment opened mid-line
  password = "inside-a-comment"
  */
  client_secret = "after-the-comment-9f3a"
}`;
    expect(at(hcl)).toEqual(["client_secret:10"]);
  });

  it("finds the credentials named by the wider `<word>_key` set and connection strings", () => {
    const hcl = `provider "aws" {
  access_key = "Ak1aN0tR3al0001"
  secret_key = "wJalr-n0t-a-r3al-k3y"
}
resource "aws_vpn_connection" "v" {
  tunnel1_preshared_key = "s0me-pre-shared-k3y"
}
locals {
  account_key       = "Zm9vYmFyYmF6cXV4"
  connection_string = "Server=db;User Id=sa;Password=Pr0d!"
}`;
    expect(at(hcl)).toEqual([
      "access_key:2",
      "secret_key:3",
      "tunnel1_preshared_key:6",
      "account_key:9",
      "connection_string:10",
    ]);
  });

  it("skips only values that are wholly a dummy word, not ones that start with one", () => {
    const hcl = `locals {
  a = { password = "Test-Pr0dDbPassw0rd!" }
  b = { password = "test" }
  c = { password = "fixture" }
  d = { client_secret = "example-secret" }
  e = { token = "mock_session_token" }
  f = { api_key = "sample-Key" }
}`;
    expect(at(hcl)).toEqual(["password:2", "api_key:7"]);
  });

  it("reads a block written on one line, and keeps track of the blocks after it", () => {
    const hcl = `resource "aws_db_instance" "x" { password = "S3cr3t!" }
variable "db_password" { default = "hunter2-prod" }
output "o" { value = "not-an-argument" }
locals { creds = { api_key = "k-123456" } }
resource "aws_db_instance" "y" { identifier = "y"
  password = "An0ther-S3cret"
}
resource "aws_db_instance" "z" {}
locals {
  auth = "cg-flagshop-Pr0d!"
}`;
    expect(findHardcodedSecrets(hcl).map((h) => `${h.name}:${h.line}:${h.holder}`)).toEqual([
      'password:1:resource "aws_db_instance" "x"',
      'db_password:2:variable "db_password"',
      "api_key:4:locals",
      'password:6:resource "aws_db_instance" "y"',
      "auth:10:locals",
    ]);
  });

  it("reads a literal followed by a block comment or the braces it closes", () => {
    const hcl = `locals {
  password = "Pr0d-Db-9fK2!xQz" /* rotate me */
  token    = "Pr0d-T0ken-9fK2" // rotate
  creds    = { api_key = "k-9fK2xQz" } /* inline */
}
resource "aws_db_instance" "x" {
  nested { auth_token = "Pr0d-Auth-9fK2" }
  master_password = "Pr0d-Db-9fK2!xQz" }
resource "aws_db_instance" "y" {
  password = "Pr0d-Db-9fK2!xQz" + "x"
}`;
    expect(at(hcl)).toEqual([
      "password:2",
      "token:3",
      "api_key:4",
      "auth_token:7",
      "master_password:8",
    ]);
  });

  it("reads the value a secret store resource writes, whatever its argument is called", () => {
    const hcl = `resource "aws_secretsmanager_secret_version" "a" {
  secret_id     = aws_secretsmanager_secret.a.id
  secret_string = "Pr0d-Db-9fK2!xQz"
}
resource "google_secret_manager_secret_version" "g" {
  secret_data = "Pr0d-Db-9fK2!xQz"
}
resource "azurerm_key_vault_secret" "k" { name = "db", value = "Pr0d-Db-9fK2!xQz" }
resource "github_actions_secret" "gh" {
  plaintext_value = "Pr0d-Db-9fK2!xQz"
}
resource "aws_ssm_parameter" "p" {
  value = "not-a-secret-store-value-by-type"
}
resource "aws_secretsmanager_secret_version" "j" {
  secret_string = jsonencode({ password = "Pr0d-Db-9fK2!xQz" })
}`;
    expect(at(hcl)).toEqual([
      "secret_string:3",
      "secret_data:6",
      "value:8",
      "plaintext_value:10",
      "password:16",
    ]);
  });

  it("reads no heredoc opener or pair out of a trailing comment", () => {
    const hcl = `locals {
  password = "Pr0d-Db-9fK2!xQz" # see <<EOF
}
resource "aws_db_instance" "x" { # password = "In-A-Comment-9fK2"
  tags = { Name = "x" } # password = "In-A-Comment-9fK2"
  password = "An0ther-S3cret"
}`;
    expect(at(hcl)).toEqual(["password:2", "password:6"]);
  });

  it("reads a quoted key of any characters by its last word", () => {
    const hcl = `resource "azurerm_linux_web_app" "app" {
  app_settings = {
    "spring.datasource.password" = "Pr0d-Db-9fK2!xQz"
    "DB_PASSWORD"                = "Pr0d-Db-9fK2!xQz"
    "spring.datasource.url"      = "jdbc:postgresql://db/app"
  }
  site_config { app_settings = { "logging:api:key" = "Pr0d-K3y" } }
}`;
    expect(at(hcl)).toEqual(["spring.datasource.password:3", "DB_PASSWORD:4", "logging:api:key:7"]);
  });

  it("reads an SSM path of two or more segments as a pointer, and nothing else that starts with `/`", () => {
    // an AWS secret access key is 40 base64 characters and can start with `/`
    const awsKey = "/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKE";
    expect(awsKey).toHaveLength(40);
    const hcl = `provider "aws" {
  secret_key = "${awsKey}"
}
locals {
  db_password  = "/Pr0d-Db-9fK2.xQz"
  api_token    = "/prod/api/token"
  app_password = "/MyApp/Prod/DbPassword"
}`;
    expect(at(hcl)).toEqual(["secret_key:2", "db_password:5"]);
  });

  it("reads the credentials of a terraform block's backend and cloud blocks, and nothing else in it", () => {
    const hcl = `terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  backend "s3" {
    bucket     = "tf-state"
    access_key = "AKIAIOSFODNN7EXAMPLE"
    secret_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
    assume_role {
      role_arn = "arn:aws:iam::123456789012:role/tf"
    }
  }
  token = "not-in-a-credentials-block"
}
terraform {
  cloud {
    organization = "acme"
    token        = "atlasv1.Pr0d-T0ken-9fK2"
  }
}
terraform { backend "azurerm" { sas_token = "sv=2024&sig=Pr0dSig" } }
terraform {
  backend "gcs" {
    bucket      = "tf-state"
    credentials = "sa-key.json"
  }
}`;
    expect(findHardcodedSecrets(hcl).map((h) => `${h.name}:${h.line}:${h.holder}`)).toEqual([
      'access_key:8:terraform backend "s3"',
      'secret_key:9:terraform backend "s3"',
      "token:19:terraform cloud",
      'sas_token:22:terraform backend "azurerm"',
    ]);
  });
});

describe("findTfvarsSecrets", () => {
  it("finds secret-named assignments in a tfvars file, with the same skips", () => {
    const tfvars = `region      = "eu-west-1"
db_password = "hunter2-prod"
api_token   = "test"
secret      = "db-password"
db_secret   = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:db"
app_settings = {
  STRIPE_API_KEY = "stripe-n0t-a-real-k3y"
}
# admin_password = "commented-out"
`;
    expect(
      findTfvarsSecrets(tfvars, "envs/prod.tfvars").map((h) => `${h.name}:${h.line}:${h.holder}`),
    ).toEqual([
      "db_password:2:tfvars input envs/prod.tfvars",
      "STRIPE_API_KEY:7:tfvars input envs/prod.tfvars",
    ]);
  });

  it("reads a `.tfvars.json` file as JSON pairs, minified or not, with the same skips", () => {
    const json = `{"region":"eu-west-1","db_password":"hunter2-prod","api_token":"test",
  "app_settings": { "STRIPE_API_KEY": "stripe-n0t-a-real-k3y", "db_secret": "arn:aws:ssm:x" },
  "note": "password: \\"not a key\\""}`;
    expect(findTfvarsSecrets(json, "prod.tfvars.json").map((h) => `${h.name}:${h.line}`)).toEqual([
      "db_password:1",
      "STRIPE_API_KEY:2",
    ]);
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

  it("reports a tfvars input by its file, without quoting the value", () => {
    const concerns = scanHardcodedSecrets(
      [],
      [{ path: "envs/prod.auto.tfvars", hcl: `db_password = "T2kVB3zgeN3YbrKS"\n` }],
    );
    expect(concerns).toHaveLength(1);
    expect(concerns[0]).toMatchObject({ location: { file: "envs/prod.auto.tfvars", line: 1 } });
    expect(concerns[0]?.evidence).toContain("tfvars input envs/prod.auto.tfvars");
    expect(JSON.stringify(concerns[0])).not.toContain("T2kVB3zgeN3YbrKS");
  });
});
