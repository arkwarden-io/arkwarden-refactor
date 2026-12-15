import { redactPlanJson } from "@arkwarden/core/planRedact";
import { type } from "arktype";
import { describe, expect, it } from "vitest";
import { detectDrift, PlanDocument } from "#app/mcp/terraform/planDrift";

/** The shared redaction (`@arkwarden/core/planRedact`) is tested in its package; this pins the part Refactor depends on. */
const plan = {
  format_version: "1.2",
  terraform_version: "1.15.0",
  resource_changes: [
    {
      address: "aws_db_instance.main",
      type: "aws_db_instance",
      name: "main",
      mode: "managed",
      change: {
        actions: ["update"],
        before: { engine: "postgres", instance_class: "db.t3.small", password: "canary-pw" },
        after: { engine: "postgres", instance_class: "db.t3.large", password: "canary-pw" },
        before_sensitive: { password: true },
        after_sensitive: { password: true },
        after_unknown: {},
      },
    },
    {
      address: "aws_secretsmanager_secret_version.s",
      type: "aws_secretsmanager_secret_version",
      name: "s",
      mode: "managed",
      change: {
        actions: ["update"],
        before: { secret_string: "old-secret-value", secret_id: "id-1" },
        after: { secret_string: "new-secret-value", secret_id: "id-1" },
        before_sensitive: { secret_string: true },
        after_sensitive: { secret_string: true },
      },
    },
  ],
};

describe("a redacted plan", () => {
  it("still parses as a plan document and still shows drift", () => {
    const json = redactPlanJson(JSON.stringify(plan));
    expect(json).not.toContain("old-secret-value");
    expect(json).not.toContain("canary-pw");
    const document = PlanDocument(JSON.parse(json));
    expect(document instanceof type.errors).toBe(false);
    if (document instanceof type.errors) return;
    const drift = detectDrift(document);
    // the change that touches only a secret is still a change
    const secretOnly = drift.find((d) => d.address === "aws_secretsmanager_secret_version.s");
    expect(secretOnly?.changed_fields).toEqual(["secret_string"]);
    const main = drift.find((d) => d.address === "aws_db_instance.main");
    expect(main?.changed_fields).toEqual(["instance_class"]);
  });
});
