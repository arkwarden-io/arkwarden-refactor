// Table tests for the built-in secret scan: real provider attribute names (AWS, Azure, GCP) in HCL
// and JSON, and the lookalikes that must stay quiet. Pure, no git, no binary.
import { describe, expect, it } from "vitest";
import { isSecretKey, scanDiffForSecrets } from "#app/mcp/guardrails/secretScan";
import { VERIFICATION_STATUS_LABEL } from "#app/mcp/terraform/verification";

const added = (...lines: string[]) =>
  ["+++ b/main.tf", `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n");
const rules = (...lines: string[]) => scanDiffForSecrets(added(...lines)).map((h) => h.rule);

// [provider resource, attribute]
const SECRET_ATTRIBUTES: ReadonlyArray<readonly [string, string]> = [
  // AWS
  ["aws_db_instance", "password"],
  ["aws_rds_cluster", "master_password"],
  ["aws_redshift_cluster", "master_password"],
  ["aws_docdb_cluster", "master_password"],
  ["aws_secretsmanager_secret_version", "secret_string"],
  ["aws provider", "secret_key"],
  ["aws provider", "secret_access_key"],
  ["aws provider", "access_key"],
  ["aws_mq_user", "password"],
  ["aws_cognito_user_pool_client", "client_secret"],
  ["env map", "AWS_SECRET_ACCESS_KEY"],
  ["aws_amplify_app", "access_token"],
  ["aws_apprunner_connection", "token"],
  // Azure
  ["azurerm_mssql_server", "administrator_login_password"],
  ["azurerm_postgresql_flexible_server", "administrator_password"],
  ["azurerm_linux_virtual_machine", "admin_password"],
  ["azurerm_windows_virtual_machine", "admin_password"],
  ["azurerm_storage_account", "primary_access_key"],
  ["azurerm_storage_account", "secondary_access_key"],
  ["azurerm_servicebus_namespace_authorization_rule", "shared_access_key"],
  ["azurerm_eventhub", "primary_connection_string"],
  ["azurerm_app_service", "connection_string"],
  ["azurerm_storage_account_sas", "sas_token"],
  ["azurerm provider", "client_secret"],
  ["azurerm_container_registry", "admin_password"],
  // GCP
  ["google_sql_user", "password"],
  ["google_secret_manager_secret_version", "secret_data"],
  ["google provider", "credentials"],
  ["google_service_account_key", "private_key"],
  ["google_sql_database_instance", "root_password"],
  ["google_cloud_run env", "API_KEY"],
  ["google_storage_hmac_key", "secret"],
  // write-only variants of a secret attribute are still secrets
  ["aws_db_instance", "password_wo"],
  ["azurerm_mssql_server", "administrator_login_password_wo"],
];

describe("secret scan: provider attribute names", () => {
  it.each(SECRET_ATTRIBUTES)('HCL: %s %s = "literal"', (_resource, attr) => {
    expect(rules(`  ${attr} = "Sup3rS3cretLiteral!"`)).toContain("hardcoded-secret-assignment");
  });

  it.each(SECRET_ATTRIBUTES)('JSON / tfvars.json: %s "%s": "literal"', (_resource, attr) => {
    expect(rules(`  "${attr}": "Sup3rS3cretLiteral!"`)).toContain("hardcoded-secret-assignment");
  });

  it.each([
    ["camelCase (ARM template style)", 'adminPassword = "Sup3rS3cret!"'],
    ["PascalCase", 'AdministratorLoginPassword = "Sup3rS3cret!"'],
    ["kebab-case key", 'db-password = "Sup3rS3cret!"'],
    ["quoted HCL key", '"master_password" = "Sup3rS3cret!"'],
    ["YAML style", 'master_password: "Sup3rS3cret!"'],
    ["inside a one-line map", 'settings = { user = "admin", admin_password = "Sup3rS3cret!" }'],
    ["no spaces around =", 'password="Sup3rS3cret!"'],
    ["a literal that starts with $", 'db_password = "$ecretLiteral"'],
  ])("%s", (_name, line) => {
    expect(rules(line)).toContain("hardcoded-secret-assignment");
  });

  it("reports one hit per line with the right file:line", () => {
    const hits = scanDiffForSecrets(
      added('  user = "admin"', '  master_password = "x1", admin_password = "x2"'),
    );
    expect(hits).toEqual([{ file: "main.tf", line: 2, rule: "hardcoded-secret-assignment" }]);
  });
});

describe("secret scan: what must stay quiet", () => {
  it.each([
    ["a variable reference", "  master_password = var.master_password"],
    ["a local reference", "  admin_password = local.admin_password"],
    [
      "a data source reference",
      "  password = data.aws_secretsmanager_secret_version.db.secret_string",
    ],
    ["a resource attribute reference", "  password = random_password.db.result"],
    ["an empty string", '  password = ""'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation fixture
    ["a full interpolation", '  administrator_login_password = "${var.sql_password}"'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation fixture
    ["an interpolation inside text", '  connection_string = "Server=db;Password=${var.pw};"'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation fixture
    ["a JSON interpolation", '  "password": "${var.db_password}"'],
    ["a boolean (manage_master_user_password)", "  manage_master_user_password = true"],
    ["a number (password_wo_version)", "  password_wo_version = 1"],
    ["a quoted number on a version key", '  password_wo_version = "1"'],
    ["a block named password_policy", "  password_policy {"],
    ["a password_policy attribute", '  password_policy = "strict"'],
    ["the secret's NAME, not its value", '  secret_name = "prod/db/master"'],
    ["a Key Vault secret id", '  key_vault_secret_id = "https://kv.vault.azure.net/secrets/x"'],
    ["a KMS key id for the master secret", '  master_user_secret_kms_key_id = "alias/db"'],
    ["a secret ARN", '  secret_arn = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:db"'],
    ["a GCP secret_id", '  secret_id = "db-password"'],
    ["a state key", '  key = "terraform.tfstate"'],
    ["a password length", '  minimum_password_length = "14"'],
    ["a token type", '  token_type = "Bearer"'],
    ["an equality test", '  count = var.password == "x" ? 1 : 0'],
    ["a ternary with strings", '  name = var.enabled ? "a" : "b"'],
    ["a tag called Name", '  tags = { Name = "password-db" }'],
    ["a step-function NextToken path", '  "NextToken.$": "$.NextToken"'],
  ])("%s", (_name, line) => {
    expect(rules(line)).toEqual([]);
  });

  it("ignores a removed secret and a context line", () => {
    const d = [
      "+++ b/main.tf",
      "@@ -1,2 +1,1 @@",
      '-  master_password = "old"',
      '   admin_password = "unchanged context"',
    ].join("\n");
    expect(scanDiffForSecrets(d)).toEqual([]);
  });
});

describe("isSecretKey", () => {
  it.each([
    "password",
    "MasterPassword",
    "masterPassword",
    "administratorLoginPassword",
    "DB_PASSWORD",
    "shared_access_key",
    "SharedAccessKey",
    "apiKey",
    "apikey",
    "sas_token",
    "client-secret",
  ])("%s is a secret key", (key) => {
    expect(isSecretKey(key)).toBe(true);
  });

  it.each([
    "key",
    "name",
    "password_policy",
    "secret_id",
    "kms_key_id",
    "access_key_id",
    "keyboard",
  ])("%s is not", (key) => {
    expect(isSecretKey(key)).toBe(false);
  });
});

describe("the `pass` status in an evidence bundle's legend", () => {
  const bundle = (line: string) =>
    scanDiffForSecrets(
      ["+++ b/compliance/arkwarden-evidence.json", "@@ -0,0 +1,1 @@", `+${line}`].join("\n"),
    ).map((h) => h.rule);
  const legend = `"pass": "${VERIFICATION_STATUS_LABEL.pass}"`;

  it("is not a password", () => {
    expect(bundle(`    ${legend},`)).toEqual([]);
  });

  it("exempts neither another value nor the rest of the line", () => {
    expect(bundle('"pass": "a check ran"')).toEqual(["hardcoded-secret-assignment"]);
    expect(bundle(`"db_pass": "${VERIFICATION_STATUS_LABEL.pass}"`)).toEqual([
      "hardcoded-secret-assignment",
    ]);
    expect(bundle(`${legend}, "password": "Sup3rS3cret!"`)).toEqual([
      "hardcoded-secret-assignment",
    ]);
  });
});
