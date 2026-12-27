// REF-37: every shape a "fix" can paste a literal secret in, against the built-in scan the push gate
// always runs. Complements secretScan.test.ts (key matching) with whole-diff shapes, including the
// ones a line scan cannot see, and the lookalikes that must stay quiet. Every value here is an
// obviously fake literal, so the file itself is not a finding for secret scanning.
import { describe, expect, it } from "vitest";
import { scanDiffForSecrets } from "#app/mcp/guardrails";
import type { SecretHit } from "#app/mcp/guardrails/secretScan";

/** the unified diff of a file whose new content is `lines` */
function addDiff(file: string, lines: string[]): string {
  return (
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n` +
    lines.map((l) => `+${l}`).join("\n") +
    "\n"
  );
}

// the start of a Terraform template, spelled so the literal is not read as a JavaScript one
const T = "$" + "{";

const refused: [string, string, string[]][] = [
  ["RDS cluster master_password", "main.tf", ['master_password = "x"']],
  [
    "azurerm_mssql_server administrator_login_password",
    "main.tf",
    ['administrator_login_password = "x"'],
  ],
  ["admin_password", "main.tf", ['admin_password = "Pa55w0rd!"']],
  ["db_password", "main.tf", ['db_password = "x"']],
  ["token", "main.tf", ['token = "abc123"']],
  ["tfvars.json password", "prod.tfvars.json", ['  "password": "x",']],
  [
    "Azure storage key",
    "main.tf",
    ['primary_access_key = "q1w2e3r4t5y6u7i8o9p0abcdEFGH1234567890abcdEFGH1234567890ab=="'],
  ],
  [
    "GCP service-account private_key",
    "sa.tf",
    ['  "private_key": "-----BEGIN PRIVATE KEY-----\\nMIIE"'],
  ],
  [
    "secret inside jsonencode",
    "main.tf",
    ['secret_string = jsonencode({ username = "u", password = "hunter2" })'],
  ],
  ["environment map", "main.tf", ['environment = { DB_PASSWORD = "hunter2" }']],
  ["SAS token", "main.tf", ['sas_token = "?sv=2020&sig=abc"']],
  // REF-37: the shapes the line scan used to miss
  [
    'variable "db_password" { default = "hunter2" }',
    "variables.tf",
    ['variable "db_password" {', "  type    = string", '  default = "hunter2"', "}"],
  ],
  [
    "variable default on one line",
    "variables.tf",
    ['variable "db_password" { default = "hunter2" }'],
  ],
  [
    "variable default, tight spacing",
    "variables.tf",
    ['variable "admin_password" {', 'default="hunter2"', "}"],
  ],
  [
    "variable default, camelCase name",
    "variables.tf",
    ['variable "adminPassword" {', '  default = "hunter2"', "}"],
  ],
  [
    "variable default, api token",
    "variables.tf",
    ['variable "api_token" {', '  default = "abc123"', "}"],
  ],
  [
    "variable default named pass",
    "variables.tf",
    ['variable "pass" {', '  default = "hunter2"', "}"],
  ],
  [
    "tf.json default literal on one line",
    "variables.tf.json",
    ['"db_password": {"default": "hunter2"}'],
  ],
  [
    "tf.json default literal over lines",
    "variables.tf.json",
    ['    "db_password": {', '      "type": "string",', '      "default": "hunter2"', "    }"],
  ],
  [
    "credentials inside a connection URL",
    "main.tf",
    ['database_url = "postgres://u:hunter2@db.example.invalid/db"'],
  ],
  [
    "credentials in an https URL",
    "main.tf",
    ['  repo = "https://deploy:hunter2@git.example.invalid/x.git"'],
  ],
  [
    "secret in a heredoc (export)",
    "main.tf",
    ["user_data = <<-EOT", "  export DB_PASSWORD=hunter2", "EOT"],
  ],
  [
    "secret in a heredoc (yaml)",
    "main.tf",
    ["content = <<EOT", "db:", "  password: hunter2", "EOT"],
  ],
  [
    "secret in a heredoc (flag)",
    "main.tf",
    ["user_data = <<-EOT", "  mysql --password=hunter2 -h db", "EOT"],
  ],
  [
    "secret in a quoted heredoc",
    "main.tf",
    ["user_data = <<-'EOT'", '  DB_PASSWORD="hunter2"', "EOT"],
  ],
  // a `$` in quoted HCL / JSON or a URL is a literal, not a shell reference; only a whole template is not
  [
    "default starting with $",
    "variables.tf",
    ['variable "db_password" { default = "$ecretLiteral1" }'],
  ],
  [
    "json default starting with $",
    "variables.tf.json",
    ['"db_password": {"default": "$ecretLiteral1"}'],
  ],
  [
    "URL password starting with $",
    "main.tf",
    ['url = "postgres://u:$ecretpw@db.example.invalid/db"'],
  ],
  [
    "default with literal text next to a template",
    "variables.tf",
    [`variable "db_password" { default = "hunter${T}var.x}" }`],
  ],
  [
    "URL password with literal text next to a template",
    "main.tf",
    [`url = "postgres://u:hunter${T}var.x}@h/db"`],
  ],
  ["key pass", "main.tf", ['pass = "hunter2"']],
  ["key pwd", "main.tf", ['pwd = "hunter2"']],
  ["key db_pwd in json", "x.tfvars.json", ['  "db_pwd": "hunter2"']],
  // REF-37: the same literal wrapped in a collection or a fallback, or named by a sibling
  [
    "variable default list",
    "variables.tf",
    ['variable "db_password" {', '  default = ["hunter2"]', "}"],
  ],
  [
    "variable default map",
    "variables.tf",
    ['variable "db_password" {', "  default = {", '    prod = "hunter2"', "  }", "}"],
  ],
  ["coalesce fallback", "main.tf", ['password = coalesce(var.x, "hunter2")']],
  ["try fallback", "main.tf", ['password = try(var.x, "hunter2")']],
  ["name/value pair", "main.tf", ['environment = [{ name = "DB_PASSWORD", value = "hunter2" }]']],
  [
    "name/value pair inside jsonencode",
    "main.tf",
    [
      "container_definitions = jsonencode([{",
      '  environment = [{ name = "API_TOKEN", value = "hunter2" }]',
      "}])",
    ],
  ],
  [
    "Key Vault secret value",
    "main.tf",
    ['resource "azurerm_key_vault_secret" "db" {', '  value = "hunter2"', "}"],
  ],
  [
    "SSM SecureString value",
    "main.tf",
    ['resource "aws_ssm_parameter" "db" {', '  type  = "SecureString"', '  value = "hunter2"', "}"],
  ],
  // a label inside a secret resource's value must not be lost to the outer one, or hide it
  [
    "secret name inside a plain SSM value",
    "main.tf",
    [
      'resource "aws_ssm_parameter" "r" {',
      '  name  = "cfg"',
      '  value = jsonencode([{ name = "DB_PASSWORD", value = "hunter2" }])',
      "}",
    ],
  ],
  [
    "plain name inside a Key Vault secret value",
    "main.tf",
    [
      'resource "azurerm_key_vault_secret" "db" {',
      '  value = jsonencode({ name = "svc", value = "hunter2" })',
      "}",
    ],
  ],
  [
    "Key Vault write-only value",
    "main.tf",
    ['resource "azurerm_key_vault_secret" "db" {', '  value_wo = "hunter2"', "}"],
  ],
  [
    "SSM write-only SecureString value",
    "main.tf",
    [
      'resource "aws_ssm_parameter" "db" {',
      '  type     = "SecureString"',
      '  value_wo = "hunter2"',
      "}",
    ],
  ],
  ["upper around a fallback", "main.tf", ['password = upper(coalesce(var.x, "hunter2"))']],
  ["a fallback in a lone template", "main.tf", [`password = "${T}coalesce(var.x, "hunter2")}"`]],
  [
    "a fallback in a lone template, unescaped",
    "main.tf",
    [`password = "${T}try(var.x, "hunter2")}"`],
  ],
  [
    "tf.json variable default list",
    "variables.tf.json",
    ['{"variable": {"db_password": {"default": ["hunter2"]}}}'],
  ],
  [
    "tf.json variable default map, array-wrapped",
    "variables.tf.json",
    ['{"variable": [{"db_password": [{"default": {"prod": "hunter2"}}]}]}'],
  ],
  [
    "tf.json fallback",
    "main.tf.json",
    [`{"locals": {"password": "${T}coalesce(var.x, \\"hunter2\\")}"}}`],
  ],
  [
    "tf.json name/value pair",
    "main.tf.json",
    ['{"locals": {"env": [{"name": "DB_PASSWORD", "value": "hunter2"}]}}'],
  ],
  [
    "tf.json Key Vault secret value",
    "main.tf.json",
    ['{"resource": {"azurerm_key_vault_secret": {"db": {"value": "hunter2"}}}}'],
  ],
  [
    "tf.json SSM SecureString, array-wrapped",
    "main.tf.json",
    [
      '{"resource": [{"aws_ssm_parameter": [{"db": [{"type": "SecureString", "value_wo": "hunter2"}]}]}]}',
    ],
  ],
];

// controls: what must keep passing
const passed: [string, string, string[]][] = [
  ["a variable reference", "main.tf", ["password = var.x"]],
  [
    "a sensitive variable with no default",
    "main.tf",
    ['variable "db_password" {', "  type = string", "  sensitive = true", "}"],
  ],
  ["a KMS key id", "main.tf", ['kms_key_id = "alias/aws/s3"']],
  ["an empty default", "variables.tf", ['variable "db_password" {', '  default = ""', "}"]],
  ["a null default", "variables.tf", ['variable "db_password" {', "  default = null", "}"]],
  [
    "a reference default",
    "variables.tf",
    ['variable "db_password" {', "  default = var.other", "}"],
  ],
  [
    "a default that is an interpolation",
    "variables.tf",
    ['variable "db_password" {', '  default = "$' + '{var.other}"', "}"],
  ],
  [
    "a default with a placeholder in angle brackets",
    "variables.tf",
    ['variable "db_password" {', '  default = "<set me>"', "}"],
  ],
  [
    "a non-secret variable default",
    "variables.tf",
    ['variable "region" {', '  default = "eu-west-1"', "}"],
  ],
  [
    "password_policy default",
    "variables.tf",
    ['variable "password_policy" {', '  default = "strict"', "}"],
  ],
  ["token_type default", "variables.tf", ['variable "token_type" {', '  default = "Bearer"', "}"]],
  ["bypass default", "variables.tf", ['variable "bypass" {', '  default = "yes"', "}"]],
  ["a bypass attribute", "main.tf", ['bypass = "AzureServices"']],
  ["a compass attribute", "main.tf", ['compass = "north"']],
  [
    "a boolean string on a secret-named variable",
    "variables.tf",
    ['variable "use_password" {', '  default = "true"', "}"],
  ],
  [
    "a default of a variable that ended before",
    "variables.tf",
    ['variable "db_password" {', "}", "", 'variable "region" {', '  default = "eu-west-1"', "}"],
  ],
  [
    "a default made of two whole templates",
    "variables.tf",
    [`variable "db_password" { default = "${T}var.a}${T}var.b}" }`],
  ],
  ["a URL without credentials", "main.tf", ['url = "https://example.invalid/path"']],
  ["a URL with a user and no password", "main.tf", ['url = "ssh://git@example.invalid/x.git"']],
  ["a URL with a port, not a password", "main.tf", ['url = "http://example.invalid:8080/a@b"']],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation fixture
  ["a URL whose password is an interpolation", "main.tf", ['url = "postgres://u:${var.pw}@h/db"']],
  ["a URL whose password is a placeholder", "main.tf", ['url = "postgres://u:<password>@h/db"']],
  [
    "a heredoc without secrets",
    "main.tf",
    ["user_data = <<-EOT", "  echo hello", "  export REGION=eu-west-1", "EOT"],
  ],
  [
    "a heredoc that reads the secret from the environment",
    "main.tf",
    [
      "user_data = <<-EOT",
      "  export DB_PASSWORD=$DB_PASSWORD",
      "  mysql --password=$DB_PASSWORD",
      "EOT",
    ],
  ],
  [
    "a heredoc that reads it from a command",
    "main.tf",
    ["user_data = <<-EOT", "  DB_PASSWORD=$(aws ssm get-parameter --name x)", "EOT"],
  ],
  [
    "a heredoc template interpolation",
    "main.tf",
    ["user_data = <<-EOT", `  DB_PASSWORD=${T}var.db_password}`, "EOT"],
  ],
  [
    "a heredoc password policy line",
    "main.tf",
    ["user_data = <<-EOT", "  password_policy: strict", "EOT"],
  ],
  [
    "the same assignment outside a heredoc after it closed",
    "main.tf",
    ["x = <<-EOT", "  hello", "EOT", 'region = "eu-west-1"'],
  ],
  [
    "a list default of a variable that is not secret",
    "variables.tf",
    ['variable "zones" {', '  default = ["eu-west-1a"]', "}"],
  ],
  [
    "a map default of a secret-named variable holding only a user name",
    "variables.tf",
    ['variable "db_credentials" {', '  default = { username = "admin" }', "}"],
  ],
  ["an empty list default", "variables.tf", ['variable "api_token" {', "  default = []", "}"]],
  ["coalesce of references", "main.tf", ['password = coalesce(var.a, var.b, "")']],
  ["try of a lookup", "main.tf", ['password = try(jsondecode(data.x.y.z)["password"], null)']],
  [
    "a name/value pair that is no secret",
    "main.tf",
    ['x = [{ name = "REGION", value = "eu-west-1" }]'],
  ],
  [
    "a name/value pair read from elsewhere",
    "main.tf",
    ['x = [{ name = "DB_PASSWORD", value = var.db_password }]'],
  ],
  [
    "a Key Vault secret from a reference",
    "main.tf",
    ['resource "azurerm_key_vault_secret" "db" {', "  value = random_password.db.result", "}"],
  ],
  [
    "a plain SSM parameter",
    "main.tf",
    ['resource "aws_ssm_parameter" "r" {', '  type  = "String"', '  value = "eu-west-1"', "}"],
  ],
  [
    "a tf.json list default of a variable that is not secret",
    "variables.tf.json",
    ['{"variable": {"zones": {"default": ["eu-west-1a"]}}}'],
  ],
  [
    "a plain tf.json SSM parameter",
    "main.tf.json",
    ['{"resource": {"aws_ssm_parameter": {"r": {"type": "String", "value": "eu-west-1"}}}}'],
  ],
  [
    "a wrapped fallback to nothing",
    "main.tf",
    [`password = "${T}try(var.x, "")}"`, "token = trimspace(coalesce(var.a, var.b))"],
  ],
];

const rules = (hits: SecretHit[]) => hits.map((h) => h.rule);

describe("REF-37 secret shapes, built-in scan", () => {
  it.each(refused)("refuses: %s", (_name, file, lines) => {
    expect(scanDiffForSecrets(addDiff(file, lines)).length).toBeGreaterThan(0);
  });

  it.each(passed)("lets through: %s", (_name, file, lines) => {
    expect(scanDiffForSecrets(addDiff(file, lines))).toEqual([]);
  });

  it("never prints the secret: a hit holds only file, line and rule", () => {
    for (const [, file, lines] of refused) {
      const text = JSON.stringify(scanDiffForSecrets(addDiff(file, lines)));
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("abc123");
    }
  });

  it("names the rule and the line of a variable default", () => {
    const hits = scanDiffForSecrets(
      addDiff("variables.tf", [
        'variable "db_password" {',
        "  type = string",
        '  default = "hunter2"',
        "}",
      ]),
    );
    expect(hits).toEqual([{ file: "variables.tf", line: 3, rule: "hardcoded-secret-default" }]);
  });

  it("knows the variable from the hunk header when the block opens above the hunk", () => {
    const d = [
      "+++ b/variables.tf",
      '@@ -20,3 +20,4 @@ variable "db_password" {',
      '   description = "x"',
      '+  default     = "hunter2"',
      "   sensitive   = true",
    ].join("\n");
    expect(rules(scanDiffForSecrets(d))).toEqual(["hardcoded-secret-default"]);
  });

  it("refuses a literal default whose block cannot be told, rather than reading it as harmless", () => {
    const d = ["+++ b/variables.tf", "@@ -20,3 +20,4 @@", '+  default = "hunter2"'].join("\n");
    expect(rules(scanDiffForSecrets(d))).toEqual(["hardcoded-secret-default"]);
    // a known non-variable block, or a variable that is not secret, is not refused
    const known = [
      "+++ b/variables.tf",
      '@@ -20,3 +20,4 @@ variable "region" {',
      '+  default = "x"',
    ].join("\n");
    expect(scanDiffForSecrets(known)).toEqual([]);
    const other = [
      "+++ b/main.tf",
      '@@ -20,3 +20,4 @@ resource "x" "y" {',
      '+  default = "x"',
    ].join("\n");
    expect(scanDiffForSecrets(other)).toEqual([]);
    // an empty or reference default is not a literal either way
    const ref = ["+++ b/variables.tf", "@@ -20,3 +20,4 @@", "+  default = var.x"].join("\n");
    expect(scanDiffForSecrets(ref)).toEqual([]);
  });

  it("does not take a default for secret when the hunk header names another block", () => {
    const d = [
      "+++ b/variables.tf",
      '@@ -20,3 +20,4 @@ variable "region" {',
      '+  default = "hunter2"',
    ].join("\n");
    expect(scanDiffForSecrets(d)).toEqual([]);
  });

  it("does not refuse a newer-shape secret that was already on the line before the change", () => {
    const reformatted = [
      "+++ b/variables.tf",
      "@@ -2,1 +2,1 @@",
      '-default="hunter2"',
      '+  default = "hunter2"',
    ].join("\n");
    const d = ["+++ b/variables.tf", "@@ -1,3 +1,3 @@", ' variable "db_password" {'].join("\n");
    expect(scanDiffForSecrets(`${d}\n${reformatted.split("\n").slice(1).join("\n")}`)).toEqual([]);
    const url = [
      "+++ b/main.tf",
      "@@ -1,1 +1,1 @@",
      '-url="postgres://u:hunter2@h/db"',
      '+url = "postgres://u:hunter2@h/db"',
    ].join("\n");
    expect(scanDiffForSecrets(url)).toEqual([]);
    const pass = [
      "+++ b/main.tf",
      "@@ -1,1 +1,1 @@",
      '-pass="hunter2"',
      '+  pass = "hunter2"',
    ].join("\n");
    expect(scanDiffForSecrets(pass)).toEqual([]);
  });

  it("still refuses a changed secret on a line that had another one", () => {
    const d = ["+++ b/main.tf", "@@ -1,1 +1,1 @@", '-pass = "old"', '+pass = "hunter2"'].join("\n");
    expect(rules(scanDiffForSecrets(d))).toEqual(["hardcoded-secret-assignment"]);
  });

  it("keeps refusing an old-style key even when the line was already there", () => {
    const d = [
      "+++ b/main.tf",
      "@@ -1,1 +1,1 @@",
      '-password="hunter2"',
      '+password = "hunter2"',
    ].join("\n");
    expect(rules(scanDiffForSecrets(d))).toEqual(["hardcoded-secret-assignment"]);
  });
});
