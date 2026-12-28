import { describe, expect, it } from "vitest";
import { recoveryOfDir, recoveryWeakened } from "#app/mcp/guardrails/recoveryGuard";

/** what changing one resource's body from `was` to `now` is said to weaken */
function change(type: string, was: string, now: string): string[] {
  const address = `${type}.main`;
  const of = (body: string) =>
    recoveryOfDir([{ path: "main.tf", hcl: `resource "${type}" "main" {\n${body}\n}\n` }]).get(
      address,
    ) ?? new Map();
  return recoveryWeakened(address, of(was), of(now));
}

describe("recoveryWeakened", () => {
  it.each([
    ["aws_db_instance", "backup_retention_period = 30", "backup_retention_period = 7"],
    ["aws_db_instance", "backup_retention_period = 7", ""],
    ["aws_db_instance", "multi_az = true", "multi_az = false"],
    ["aws_db_instance", "", "skip_final_snapshot = true"],
    ["aws_secretsmanager_secret", "", "recovery_window_in_days = 0"],
    ["aws_dynamodb_table", "point_in_time_recovery {\n enabled = true\n}", ""],
    [
      "aws_s3_bucket_versioning",
      'versioning_configuration {\n status = "Enabled"\n}',
      'versioning_configuration {\n status = "Suspended"\n}',
    ],
    ["google_sql_database_instance", "", "deletion_protection = false"],
    [
      "google_sql_database_instance",
      "settings {\n backup_configuration {\n enabled = true\n}\n}",
      "settings {\n tier = 1\n}",
    ],
    [
      "azurerm_storage_account",
      "blob_properties {\n delete_retention_policy {\n days = 30\n}\n}",
      "blob_properties {\n delete_retention_policy {\n days = 7\n}\n}",
    ],
  ])("%s: `%s` to `%s` is weaker", (type, was, now) => {
    expect(change(type, was, now)).toHaveLength(1);
  });

  it.each([
    ["aws_db_instance", "backup_retention_period = 7", "backup_retention_period = 30"],
    ["aws_db_instance", "skip_final_snapshot = true", "skip_final_snapshot = false"],
    ["aws_db_instance", "skip_final_snapshot = false", ""],
    ["aws_db_instance", 'backup_retention_period = "7"', "backup_retention_period = 7"],
    ["aws_db_instance", "backup_retention_period = 0", "backup_retention_period = var.days"],
    ["aws_db_instance", "backup_retention_period = var.days", "backup_retention_period = var.days"],
    // the provider's own default is what an absent line means
    ["aws_rds_cluster", "backup_retention_period = 1", ""],
    ["google_sql_database_instance", "deletion_protection = true", ""],
    ["aws_db_instance", 'identifier = "a"', 'identifier = "b"'],
  ])("%s: `%s` to `%s` is not", (type, was, now) => {
    expect(change(type, was, now)).toEqual([]);
  });

  it("says that an expression cannot be compared", () => {
    expect(
      change("aws_db_instance", "backup_retention_period = 30", "backup_retention_period = var.d"),
    ).toEqual(["backup_retention_period: 30 is now var.d, which cannot be compared"]);
    expect(
      change("aws_db_instance", "backup_retention_period = var.a", "backup_retention_period = 7"),
    ).toHaveLength(1);
  });

  it("compares the default of a variable, and a local, that both sides use", () => {
    const through = (definition: string, use: string) =>
      recoveryOfDir([
        { path: "db.tf", hcl: `resource "aws_db_instance" "main" {\n multi_az = ${use}\n}` },
        { path: "variables.tf", hcl: definition },
      ]).get("aws_db_instance.main") ?? new Map();
    const variable = (value: string) =>
      through(`variable "ha" {\n type = bool\n default = ${value}\n}`, "var.ha");
    const local = (value: string) => through(`locals {\n ha = ${value}\n}`, "local.ha");
    const address = "aws_db_instance.main";
    expect(recoveryWeakened(address, variable("true"), variable("false"))).toEqual([
      "multi_az: true is now false (through var.ha)",
    ]);
    expect(recoveryWeakened(address, variable("false"), variable("true"))).toEqual([]);
    expect(recoveryWeakened(address, variable("true"), variable("true"))).toEqual([]);
    expect(recoveryWeakened(address, local("true"), local("false"))).toHaveLength(1);
    const required = through('variable "ha" {\n type = bool\n}', "var.ha");
    expect(recoveryWeakened(address, variable("true"), required)).toEqual([
      "multi_az: the default of var.ha changed, which cannot be compared",
    ]);
  });

  it("follows a reference through other locals and variables, and into an expression", () => {
    const db = (use: string, definitions: string) =>
      recoveryOfDir([
        {
          path: "main.tf",
          hcl: `resource "aws_db_instance" "main" {\n backup_retention_period = ${use}\n}\n${definitions}`,
        },
      ]).get("aws_db_instance.main") ?? new Map();
    const chain = (days: number) =>
      `locals {\n days = var.days\n}\nvariable "days" {\n default = ${days}\n}\n`;
    const changed = (use: string, was: number, now: number) =>
      recoveryWeakened("aws_db_instance.main", db(use, chain(was)), db(use, chain(now)));
    expect(changed("local.days", 30, 7)).toEqual([
      "backup_retention_period: 30 is now 7 (through local.days)",
    ]);
    expect(changed("local.days", 7, 30)).toEqual([]);
    expect(changed(`"\${local.days}"`, 30, 7)).toHaveLength(1);
    expect(changed("min(local.days, 35)", 30, 7)[0]).toMatch(/which cannot be compared$/);
    expect(changed("min(local.days, 35)", 30, 30)).toEqual([]);
    const loop = "locals {\n a = local.b\n b = local.a\n}\n";
    expect(
      recoveryWeakened("aws_db_instance.main", db("local.a", loop), db("local.a", loop)),
    ).toEqual([]);
  });

  it("drops the settings of a block that an override file replaces", () => {
    const sql = (path: string, body: string) => ({
      path,
      hcl: `resource "google_sql_database_instance" "main" {\n${body}\n}`,
    });
    const base = sql("main.tf", "settings {\n backup_configuration {\n enabled = true\n}\n}");
    const address = "google_sql_database_instance.main";
    const weaker = (over: string) =>
      recoveryWeakened(
        address,
        recoveryOfDir([base]).get(address) ?? new Map(),
        recoveryOfDir([base, sql("override.tf", over)]).get(address) ?? new Map(),
      );
    expect(weaker("settings {\n tier = 1\n}")).toEqual([
      "settings.backup_configuration.enabled: true is now not set",
    ]);
    expect(weaker("name = 1")).toEqual([]);
  });

  it("reads an override file as Terraform merges it", () => {
    const base = {
      path: "main.tf",
      hcl: 'resource "aws_db_instance" "main" {\n multi_az = true\n}',
    };
    const over = {
      path: "override.tf",
      hcl: 'resource "aws_db_instance" "main" {\n multi_az = false\n}',
    };
    const address = "aws_db_instance.main";
    const [was, now] = [recoveryOfDir([base]), recoveryOfDir([base, over])];
    expect(
      recoveryWeakened(address, was.get(address) ?? new Map(), now.get(address) ?? new Map()),
    ).toEqual(["multi_az: true is now false"]);
  });
});
