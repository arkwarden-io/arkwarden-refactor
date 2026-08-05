import { describe, expect, it } from "vitest";
import { mapConcernToControls } from "#app/mcp/crosswalk";
import {
  DEPRECATED_STATE_LOCKING,
  nativeRuleOf,
} from "#app/mcp/terraform/nativeRules";
import {
  deprecatedStateLockingToConcerns,
  findDeprecatedStateLocking,
} from "#app/mcp/terraform/stateLocking";

const withDynamo = `
terraform {
  required_version = ">= 1.5"
  backend "s3" {
    bucket         = "acme-tfstate"
    key            = "prod/terraform.tfstate"
    region         = "eu-west-2"
    dynamodb_table = "acme-tflock"
    encrypt        = true
  }
}
`;

describe("findDeprecatedStateLocking", () => {
  it("fires on an s3 backend locking through DynamoDB alone", () => {
    const sites = findDeprecatedStateLocking(withDynamo);
    expect(sites).toHaveLength(1);
    expect(sites[0]?.table).toBe('"acme-tflock"');
    // the backend header line, so the finding anchors where the fix goes
    expect(sites[0]?.line).toBe(4);
  });

  /** The documented migration is to run both — `use_lockfile` for current
   *  Terraform, `dynamodb_table` for colleagues still on an older one. A repo
   *  that has done this is finished, not half-done. */
  it("stays silent once use_lockfile is on, even with dynamodb_table still set", () => {
    const migrated = withDynamo.replace(
      "encrypt        = true",
      "use_lockfile   = true\n    encrypt        = true",
    );
    expect(findDeprecatedStateLocking(migrated)).toEqual([]);
  });

  it("still fires when use_lockfile is present but not enabled", () => {
    for (const value of ["false", "var.use_native_locking"]) {
      const hcl = withDynamo.replace(
        "encrypt        = true",
        `use_lockfile   = ${value}\n    encrypt        = true`,
      );
      expect(
        findDeprecatedStateLocking(hcl),
        `use_lockfile = ${value}`,
      ).toHaveLength(1);
    }
  });

  it("ignores a backend with no DynamoDB locking at all", () => {
    const clean = withDynamo.replace(
      '    dynamodb_table = "acme-tflock"\n',
      "",
    );
    expect(findDeprecatedStateLocking(clean)).toEqual([]);
  });

  it("ignores non-s3 backends", () => {
    const azure = withDynamo.replace('backend "s3"', 'backend "azurerm"');
    expect(findDeprecatedStateLocking(azure)).toEqual([]);
  });

  /**
   * THE FALSE POSITIVE THAT MATTERS. `dynamodb_table` as a resource type, a
   * variable name or a module input is ordinary; a currency finding fabricated
   * from one would be indistinguishable from a real one in the report.
   */
  it("never fires on dynamodb_table outside a terraform→backend block", () => {
    const decoys = `
resource "aws_dynamodb_table" "locks" {
  name         = "acme-tflock"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"
}

variable "dynamodb_table" {
  type = string
}

module "state" {
  source         = "./modules/state"
  dynamodb_table = "acme-tflock"
}
`;
    expect(findDeprecatedStateLocking(decoys)).toEqual([]);
  });

  it("finds a backend in each of several root modules in one file", () => {
    expect(
      findDeprecatedStateLocking(`${withDynamo}\n${withDynamo}`),
    ).toHaveLength(2);
  });

  it("survives an unterminated block rather than throwing", () => {
    expect(() =>
      findDeprecatedStateLocking('terraform {\n  backend "s3" {\n'),
    ).not.toThrow();
  });
});

describe("deprecatedStateLockingToConcerns", () => {
  const concerns = deprecatedStateLockingToConcerns(
    findDeprecatedStateLocking(withDynamo),
    "main.tf",
  );

  it("reports in the advisory band — a working mechanism with an end date", () => {
    expect(concerns).toHaveLength(1);
    const c = concerns[0];
    expect(c?.rule_id).toBe(`infraweaver:${DEPRECATED_STATE_LOCKING}`);
    expect(nativeRuleOf(c?.rule_id ?? "")?.band).toBe("advisory");
    expect(c?.severity).toBe("low");
  });

  /**
   * A backend change needs `terraform init -migrate-state` against real state.
   * An automated PR that edits it breaks `init` for everyone until someone runs
   * that by hand, so the hint has to say so out loud.
   */
  it("tells the reader this is not a code-only fix", () => {
    expect(concerns[0]?.remediation_hint).toContain("init -migrate-state");
    expect(concerns[0]?.remediation_hint).toContain("use_lockfile = true");
    // and that keeping dynamodb_table during migration is correct, not sloppy
    expect(concerns[0]?.remediation_hint).toMatch(/keep .*dynamodb_table/i);
  });

  /**
   * No version floor in the prose: the backend docs do not pin which release
   * introduced `use_lockfile`, and a wrong minimum would send someone to
   * upgrade for the wrong reason. `terraform init` enforces it exactly.
   */
  it("makes no claim about which Terraform version is required", () => {
    const text = `${concerns[0]?.evidence} ${concerns[0]?.remediation_hint}`;
    expect(text).not.toMatch(/\b1\.\d+\b/);
  });

  it("crosswalks to patch-currency, and cannot present as a failed control", () => {
    const { themes } = mapConcernToControls({
      rule_id: concerns[0]?.rule_id ?? "",
      evidence: concerns[0]?.evidence ?? "",
    });
    expect(themes).toContain("patch-currency");
    // the band, not the theme, decides what the verdict may claim
    expect(nativeRuleOf(concerns[0]?.rule_id ?? "")?.band).not.toBe("verified");
  });
});
