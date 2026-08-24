import { describe, expect, it } from "vitest";
import { mapConcernToControls } from "#app/mcp/crosswalk";
import {
  actionTriggersToConcerns,
  dynamicDestroyProtectionToConcerns,
  findActionDeclarations,
  findActionTriggers,
  findDynamicDestroyProtection,
  isStatefulResourceType,
  scanGovernanceFile,
} from "#app/mcp/terraform/governance";
import { concernVerificationStatus } from "#app/mcp/terraform/verification";

const WITH_TRIGGER = [
  `action "aws_lambda_invoke" "notify" {`,
  `  config {`,
  `    function_name = "notify"`,
  `  }`,
  `}`,
  ``,
  `resource "aws_instance" "web" {`,
  `  ami = "ami-123"`,
  ``,
  `  lifecycle {`,
  `    action_trigger {`,
  `      events  = [after_create, after_update]`,
  `      actions = [action.aws_lambda_invoke.notify]`,
  `    }`,
  `  }`,
  `}`,
  ``,
].join("\n");

describe("findActionTriggers", () => {
  it("reads the trigger's events and actions, with the owning resource", () => {
    const sites = findActionTriggers(WITH_TRIGGER);
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      resourceAddress: "aws_instance.web",
      events: ["after_create", "after_update"],
      actions: ["action.aws_lambda_invoke.notify"],
      conditional: false,
      line: 11,
    });
  });

  it("accepts either spelling of the condition argument", () => {
    // The Terraform docs use `condition` on one page and `conditions` on another;
    // reporting a conditional trigger as unconditional would understate it.
    for (const key of ["condition", "conditions"]) {
      const hcl = `resource "aws_instance" "w" {\n  lifecycle {\n    action_trigger {\n      events = [after_create]\n      ${key} = true\n      actions = [action.a.b]\n    }\n  }\n}\n`;
      expect(findActionTriggers(hcl)[0]?.conditional).toBe(true);
    }
  });

  it("does not fire on a `lifecycle` without a trigger, or on an action declaration alone", () => {
    expect(
      findActionTriggers(
        `resource "aws_instance" "w" {\n  lifecycle {\n    prevent_destroy = true\n  }\n}\n`,
      ),
    ).toEqual([]);
    expect(findActionTriggers(`action "aws_lambda_invoke" "notify" {\n  config {}\n}\n`)).toEqual(
      [],
    );
  });

  it("does not fire on the words appearing in a string or a comment", () => {
    const hcl = `resource "aws_instance" "w" {\n  # action_trigger { events = [after_create] }\n  user_data = "action_trigger { }"\n}\n`;
    expect(findActionTriggers(hcl)).toEqual([]);
  });
});

describe("findActionDeclarations", () => {
  it("inventories declared actions without treating them as findings", () => {
    // Declaring an action is inert — only invoking one has an effect.
    expect(findActionDeclarations(WITH_TRIGGER)).toEqual([
      { address: "action.aws_lambda_invoke.notify", line: 1 },
    ]);
  });

  it("ignores unlabelled action blocks nested inside resource bodies", () => {
    // A declaration is `action "<type>" "<name>" {}` — two labels. WAF rules
    // (and friends) nest a label-less `action {}` that must not be inventoried.
    const hcl = `resource "aws_wafv2_web_acl" "acl" {
  rule {
    action {
      block {}
    }
  }
}`;
    expect(findActionDeclarations(hcl)).toEqual([]);
  });
});

describe("action triggers → concerns", () => {
  const concern = () => actionTriggersToConcerns(findActionTriggers(WITH_TRIGGER), "main.tf")[0];

  it("lands in the review-required band, never as a code-verified violation", () => {
    const c = concern();
    if (!c) throw new Error("expected a concern");
    const verdict = concernVerificationStatus(c);
    expect(verdict.status).toBe("not-code-verifiable");
    expect(verdict.reason).toMatch(/reported for review, not as a violation/);
    expect(c.severity).toBe("medium");
    expect(c.category).toBe("correctness");
  });

  it("says what an apply actually does, which is the part the plan cannot show", () => {
    const c = concern();
    expect(c?.evidence).toContain("aws_instance.web");
    expect(c?.evidence).toContain("action.aws_lambda_invoke.notify");
    expect(c?.evidence).toMatch(/outside the resource graph/);
  });

  it("maps to the change-control theme, so it cites a control not just a severity", () => {
    const c = concern();
    if (!c) throw new Error("expected a concern");
    expect(mapConcernToControls(c).themes).toContain("change-control");
  });
});

describe("isStatefulResourceType", () => {
  it("recognises data-bearing types across providers", () => {
    for (const t of [
      "aws_db_instance",
      "azurerm_mssql_database",
      "google_sql_database_instance",
      "aws_s3_bucket",
      "azurerm_key_vault",
      "aws_ebs_volume",
    ]) {
      expect(isStatefulResourceType(t), t).toBe(true);
    }
  });

  it("excludes types whose destruction loses no data", () => {
    for (const t of ["aws_security_group", "aws_iam_role", "azurerm_subnet"]) {
      expect(isStatefulResourceType(t), t).toBe(false);
    }
  });
});

describe("findDynamicDestroyProtection", () => {
  const dynamic = (value: string, type = "aws_db_instance") =>
    `resource "${type}" "d" {\n  lifecycle {\n    prevent_destroy = ${value}\n  }\n}\n`;

  it("fires when protection is bound to an expression", () => {
    const sites = findDynamicDestroyProtection(dynamic("var.protect_data"));
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      resourceAddress: "aws_db_instance.d",
      expression: "var.protect_data",
      line: 3,
    });
  });

  it("stays silent on a literal — that value IS decidable from the code", () => {
    expect(findDynamicDestroyProtection(dynamic("true"))).toEqual([]);
    expect(findDynamicDestroyProtection(dynamic("false"))).toEqual([]);
  });

  it("ignores a trailing comment when deciding literal-ness", () => {
    expect(findDynamicDestroyProtection(dynamic("true # keep prod safe"))).toEqual([]);
  });

  it("is scoped to stateful resources, so it stays signal", () => {
    expect(findDynamicDestroyProtection(dynamic("var.p", "aws_security_group"))).toEqual([]);
  });

  it("reports advisory and explicitly declines to call it a failure", () => {
    const c = dynamicDestroyProtectionToConcerns(
      findDynamicDestroyProtection(dynamic("var.protect_data")),
      "main.tf",
    )[0];
    if (!c) throw new Error("expected a concern");
    expect(c.severity).toBe("low");
    const verdict = concernVerificationStatus(c);
    expect(verdict.status).toBe("not-code-verifiable");
    expect(verdict.reason).toMatch(/reported as advisory, not as a violation/);
    // the legitimate multi-environment use is named, not implied
    expect(c.remediation_hint).toMatch(/multi-environment/i);
  });
});

describe("scanGovernanceFile", () => {
  it("returns both rules plus the action inventory for one file", () => {
    const hcl = `${WITH_TRIGGER}\nresource "aws_s3_bucket" "b" {\n  lifecycle {\n    prevent_destroy = var.protect\n  }\n}\n`;
    const scan = scanGovernanceFile(hcl, "main.tf");
    expect(scan.concerns.map((c) => c.rule_id).sort()).toEqual([
      "infraweaver:dynamic-destroy-protection",
      "infraweaver:imperative-action-trigger",
    ]);
    expect(scan.actionDeclarations).toHaveLength(1);
    expect(scan.actionDeclarations[0]?.file).toBe("main.tf");
  });

  it("finds nothing in ordinary Terraform", () => {
    const scan = scanGovernanceFile(
      `resource "aws_s3_bucket" "b" {\n  bucket = "x"\n  lifecycle {\n    prevent_destroy = true\n  }\n}\n`,
      "main.tf",
    );
    expect(scan.concerns).toEqual([]);
  });
});
