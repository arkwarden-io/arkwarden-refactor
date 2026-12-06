import { describe, expect, it } from "vitest";
import type { Concern } from "#app/mcp/terraform/types";
import { concernVerificationStatus } from "#app/mcp/terraform/verification";
import {
  findPersistedSecrets,
  persistedSecretsToConcerns,
  type ResourceAttributes,
  type WriteOnlySite,
  writeOnlyHint,
} from "#app/mcp/terraform/writeOnly";

/** A stand-in provider schema. The real one comes from
 *  `terraform providers schema -json`; the rule's whole contract is that it
 *  believes the schema and nothing else, so the tests inject it directly. */
function schema(map: Record<string, string[]>): ResourceAttributes {
  return (t) => (map[t] ? new Set(map[t]) : null);
}

const RDS = schema({
  aws_db_instance: ["password", "password_wo", "password_wo_version", "username", "engine"],
});

describe("findPersistedSecrets", () => {
  it("fires when the installed provider declares a write-only counterpart", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  engine   = "postgres"\n  password = var.db_password\n}\n`,
      RDS,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      resourceType: "aws_db_instance",
      resourceName: "main",
      argument: "password",
      writeOnlyArgument: "password_wo",
      versionArgument: "password_wo_version",
      line: 3,
      literal: false,
      before: "password = var.db_password",
    });
    // the transform is built from the schema's own names, so applying it can't
    // propose an argument the installed provider doesn't have.
    expect(sites[0]?.after).toBe("password_wo = var.db_password\npassword_wo_version = 1");
  });

  it("makes NO claim when the resource type is unknown to the installed providers", () => {
    // The alternative — assuming a `_wo` form exists — would propose a fix that
    // fails `plan`. Silence is the honest answer.
    const sites = findPersistedSecrets(
      `resource "acme_widget" "w" {\n  password = var.p\n}\n`,
      RDS,
    );
    expect(sites).toEqual([]);
  });

  it("makes no claim when the provider offers no write-only form for that argument", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  username = var.u\n}\n`,
      RDS,
    );
    expect(sites).toEqual([]);
  });

  it("does not flag a block that has already migrated", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  password_wo         = var.p\n  password_wo_version = 1\n}\n`,
      RDS,
    );
    expect(sites).toEqual([]);
  });

  it("stays silent when BOTH forms are set — a provider-level conflict validate reports better", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  password    = var.p\n  password_wo = var.p\n}\n`,
      RDS,
    );
    expect(sites).toEqual([]);
  });

  it("marks a hardcoded literal and offers NO mechanical rewrite for it", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  password = "hunter2"\n}\n`,
      RDS,
    );
    expect(sites[0]?.literal).toBe(true);
    // renaming the argument would move a committed secret, not remove it.
    expect(sites[0]?.after).toBe("");
  });

  it("treats an interpolated string as a reference, not a literal", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  password = "\${var.prefix}-pw"\n}\n`,
      RDS,
    );
    expect(sites[0]?.literal).toBe(false);
  });

  it("ignores an argument inside a NESTED block (it belongs to that block)", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  engine = "postgres"\n  restore_to_point_in_time {\n    password = var.p\n  }\n}\n`,
      RDS,
    );
    expect(sites).toEqual([]);
  });

  it("is not fooled by a commented-out assignment or a heredoc body", () => {
    const sites = findPersistedSecrets(
      [
        `resource "aws_db_instance" "main" {`,
        `  # password = var.old`,
        `  init_sql = <<EOF`,
        `password = not-hcl-at-all`,
        `EOF`,
        `}`,
        ``,
      ].join("\n"),
      RDS,
    );
    expect(sites).toEqual([]);
  });

  it("reports the right line in the second of two resources", () => {
    const sites = findPersistedSecrets(
      [
        `resource "aws_db_instance" "a" {`,
        `  engine = "postgres"`,
        `}`,
        ``,
        `resource "aws_db_instance" "b" {`,
        `  password = var.p`,
        `}`,
        ``,
      ].join("\n"),
      RDS,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({ resourceName: "b", line: 6 });
  });

  it("still fires on a heredoc value but offers no one-line rewrite", () => {
    // The secret is persisted either way, so silence would be wrong. A one-line
    // `after` would be wrong too — the value continues past this line, and the
    // `_wo_version` companion has to land after the closing delimiter.
    const schemaWithBlob = schema({
      acme_secret: ["data", "data_wo", "data_wo_version"],
    });
    const sites = findPersistedSecrets(
      `resource "acme_secret" "s" {\n  data = <<EOF\n{"key":"value"}\nEOF\n}\n`,
      schemaWithBlob,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      multiline: true,
      after: "",
      before: "data = <<EOF",
    });
    expect(writeOnlyHint(sites[0] as WriteOnlySite)).toMatch(/keeping the heredoc body/);
  });

  it("omits the version argument when the provider does not declare one", () => {
    const noVersion = schema({ acme_db: ["password", "password_wo"] });
    const sites = findPersistedSecrets(
      `resource "acme_db" "d" {\n  password = var.p\n}\n`,
      noVersion,
    );
    expect(sites[0]?.versionArgument).toBeNull();
    expect(sites[0]?.after).toBe("password_wo = var.p");
  });
});

describe("persistedSecretsToConcerns", () => {
  const site = (literal: boolean) =>
    findPersistedSecrets(
      `resource "aws_db_instance" "main" {\n  password = ${literal ? '"hunter2"' : "var.p"}\n}\n`,
      RDS,
    );

  it("escalates a committed literal and keeps the mechanical case auto-fixable", () => {
    // `classifyAutonomy` routes high-severity security findings to a human. That
    // is right for a secret that needs rotating and wrong for a rename, so the
    // severity split is what keeps the fix loop usable.
    expect(persistedSecretsToConcerns(site(true), "main.tf")[0]?.severity).toBe("high");
    expect(persistedSecretsToConcerns(site(false), "main.tf")[0]?.severity).toBe("medium");
  });

  it("is a code-verified fail — the evidence is the installed schema, not a guess", () => {
    const c = persistedSecretsToConcerns(site(false), "main.tf")[0] as Concern;
    expect(c.rule_id).toBe("arkwarden:secret-persisted-to-state");
    expect(concernVerificationStatus(c).status).toBe("fail");
  });

  it("carries the offending line as the snippet and the exact edit as the hint", () => {
    const c = persistedSecretsToConcerns(site(false), "main.tf")[0] as Concern;
    expect(c.code_snippet).toBe("password = var.p");
    expect(c.remediation_hint).toContain("password_wo");
    expect(c.remediation_hint).toContain("password_wo_version = 1");
  });

  it("tells a reader to rotate — not rename — when the value is committed", () => {
    const c = persistedSecretsToConcerns(site(true), "main.tf")[0] as Concern;
    expect(c.remediation_hint).toMatch(/rotate/i);
    expect(c.remediation_hint).toMatch(/renaming the argument alone/i);
  });
  it("quotes a hostile resource label as a code span in the evidence", () => {
    const sites = findPersistedSecrets(
      `resource "aws_db_instance" "m\`@octocat [a](http://e.example)" {\n  password = var.p\n}\n`,
      RDS,
    );
    const [c] = persistedSecretsToConcerns(sites, "main.tf");
    expect(c?.evidence).toContain("`aws_db_instance.m @octocat [a](http://e.example)`");
    expect(c?.evidence).not.toContain("m`@");
  });
});
