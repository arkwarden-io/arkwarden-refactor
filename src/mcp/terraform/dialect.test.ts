/**
 * TOFU-1 — dialect tolerance. The tests are shaped around the two ways this rule
 * could be WORSE than nothing: firing on a correctly dual-supported module, and
 * firing on a resource argument that merely shares a name with a meta-argument.
 */
import { describe, expect, it } from "vitest";
import {
  analyseDialect,
  dialectsDemonstrated,
  findDialectMarkers,
  findShadowPairs,
  foreignDialectIntroductions,
  scanDialect,
} from "#app/mcp/terraform/dialect";
import { CROSS_DIALECT_SYNTAX, SHADOWED_CONFIGURATION_FILE } from "#app/mcp/terraform/nativeRules";

const ENCRYPTION = `terraform {
  encryption {
    key_provider "pbkdf2" "k" {
      passphrase = var.passphrase
    }
  }
}`;

const PROVIDER_FOR_EACH = `provider "aws" {
  for_each = var.regions
  region   = each.value
}`;

const OCI_MODULE = `module "net" {
  source = "oci://registry.example.com/modules/net"
}`;

const ENABLED_META = `resource "aws_s3_bucket" "b" {
  bucket = "x"
  lifecycle {
    enabled = var.create_bucket
  }
}`;

const ACTION_BLOCK = `action "aws_lambda_invoke" "warm" {
  config {
    function_name = "warm"
  }
}`;

const ACTION_TRIGGER = `resource "aws_instance" "web" {
  ami = "ami-1"
  lifecycle {
    action_trigger {
      events  = [after_create]
      actions = [action.aws_lambda_invoke.warm]
    }
  }
}`;

describe("findDialectMarkers — OpenTofu-exclusive constructs", () => {
  it("finds state encryption inside the terraform block, with its line", () => {
    const [m] = findDialectMarkers(ENCRYPTION, "main.tf");
    expect(m?.dialect).toBe("opentofu");
    expect(m?.feature).toBe("state-encryption");
    expect(m?.line).toBe(2);
  });

  it("finds provider iteration", () => {
    const [m] = findDialectMarkers(PROVIDER_FOR_EACH, "providers.tf");
    expect(m?.dialect).toBe("opentofu");
    expect(m?.feature).toBe("provider-for-each");
  });

  it("finds an oci:// module source and never a registry or git one", () => {
    expect(findDialectMarkers(OCI_MODULE, "main.tf")[0]?.feature).toBe("oci-module-source");
    for (const source of [
      '"terraform-aws-modules/vpc/aws"',
      '"git::https://example.com/net.git"',
      '"./modules/net"',
    ]) {
      expect(findDialectMarkers(`module "n" {\n  source = ${source}\n}`, "main.tf")).toEqual([]);
    }
  });

  it("finds the enabled meta-argument only inside a lifecycle block", () => {
    expect(findDialectMarkers(ENABLED_META, "main.tf")[0]?.feature).toBe("enabled-meta-argument");
  });

  /**
   * THE false-positive that would sink this rule. OpenTofu nested `enabled`
   * inside `lifecycle` precisely because hundreds of provider arguments are
   * already called `enabled`; matching the bare form would flag valid
   * configuration in both dialects, on a huge share of real repos.
   */
  it("never fires on a resource's own `enabled` argument", () => {
    const hcl = `resource "aws_cloudtrail" "t" {
  name    = "t"
  enabled = true
}

resource "aws_config_configuration_recorder_status" "r" {
  is_enabled = true
}`;
    expect(findDialectMarkers(hcl, "main.tf")).toEqual([]);
  });

  it("is not fooled by the construct's name inside a comment or a string", () => {
    const hcl = `# encryption { } is not configured here
resource "aws_s3_bucket" "b" {
  description = "for_each = var.regions"
}`;
    expect(findDialectMarkers(hcl, "main.tf")).toEqual([]);
  });
});

describe("findDialectMarkers — Terraform-exclusive constructs", () => {
  it("finds a declared action block", () => {
    const [m] = findDialectMarkers(ACTION_BLOCK, "actions.tf");
    expect(m?.dialect).toBe("terraform");
    expect(m?.feature).toBe("provider-action");
  });

  it("finds an action_trigger on a resource lifecycle", () => {
    const [m] = findDialectMarkers(ACTION_TRIGGER, "main.tf");
    expect(m?.dialect).toBe("terraform");
    expect(m?.feature).toBe("action-trigger");
  });

  /**
   * THE false-positive for the action half. Plenty of resource bodies nest an
   * UNLABELLED `action {}` block — aws_wafv2_web_acl rules being the everyday
   * case — and a declaration is `action "<type>" "<name>" {}`, two labels.
   * Counting the nested form would flag an ordinary WAF rule as a
   * Terraform-1.14 marker and block its push into an OpenTofu-marked repo.
   */
  it("never fires on an unlabelled action block nested in a resource", () => {
    const hcl = `resource "aws_wafv2_web_acl" "acl" {
  rule {
    name     = "rate-limit"
    priority = 1
    action {
      block {}
    }
  }
}`;
    expect(findDialectMarkers(hcl, "main.tf")).toEqual([]);
  });
});

describe("findShadowPairs", () => {
  it("pairs same-directory, same-basename .tf and .tofu files", () => {
    expect(findShadowPairs(["main.tf", "main.tofu", "vars.tf"])).toEqual([
      { tf: "main.tf", tofu: "main.tofu" },
    ]);
  });

  it("pairs the JSON variants on the same base name", () => {
    expect(findShadowPairs(["net.tf.json", "net.tofu.json"])).toEqual([
      { tf: "net.tf.json", tofu: "net.tofu.json" },
    ]);
  });

  it("does not pair across directories", () => {
    expect(findShadowPairs(["a/main.tf", "b/main.tofu"])).toEqual([]);
  });
});

describe("analyseDialect — conflicts are per-binary VIEW, not per tree", () => {
  /**
   * The load-bearing case. A module that ships `main.tf` for Terraform and
   * `main.tofu` for OpenTofu contains syntax from both dialects — and is
   * completely correct, because each binary loads only its own file. A
   * whole-tree "this repo mixes dialects" check fires here, on exactly the
   * people who did the compatible thing.
   */
  it("stays silent on a correctly dual-supported module", () => {
    const { conflicts } = analyseDialect([
      { path: "main.tf", hcl: ACTION_TRIGGER },
      { path: "main.tofu", hcl: ENCRYPTION },
    ]);
    expect(conflicts).toEqual([]);
  });

  it("flags OpenTofu syntax in a .tf file Terraform would load", () => {
    const { conflicts } = analyseDialect([{ path: "main.tf", hcl: ENCRYPTION }]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.binary).toBe("terraform");
  });

  it("flags Terraform syntax in a .tofu file OpenTofu loads", () => {
    const { conflicts } = analyseDialect([{ path: "main.tofu", hcl: ACTION_BLOCK }]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.binary).toBe("opentofu");
  });

  /**
   * `.tofu` shadows `.tf` for OpenTofu only. So Terraform-exclusive syntax in a
   * SHADOWED `.tf` is invisible to OpenTofu (it never reads that file) and fine
   * for Terraform (it is Terraform's own syntax) — nothing to report.
   */
  it("respects shadowing: a shadowed .tf is outside OpenTofu's view", () => {
    const { conflicts } = analyseDialect([
      { path: "main.tf", hcl: ACTION_BLOCK },
      { path: "main.tofu", hcl: 'resource "aws_s3_bucket" "b" {}' },
    ]);
    expect(conflicts).toEqual([]);
  });

  it("an UNSHADOWED .tf carrying Terraform-only syntax still breaks OpenTofu", () => {
    const { conflicts } = analyseDialect([{ path: "actions.tf", hcl: ACTION_BLOCK }]);
    expect(conflicts.map((c) => c.binary)).toEqual(["opentofu"]);
  });
});

describe("scanDialect — the emitted concerns", () => {
  /**
   * The rule's whole claim: when each binary is excluded by the other's syntax,
   * NOTHING can apply the tree — which is true without knowing the runner, and
   * is why this one may carry a `verified` band at all.
   */
  it("emits a concern per marker when NEITHER binary can apply the tree", () => {
    const concerns = scanDialect([
      { path: "a.tf", hcl: ENCRYPTION },
      { path: "b.tofu", hcl: ACTION_BLOCK },
    ]);
    expect(concerns).toHaveLength(2);
    expect(concerns[0]?.rule_id).toBe(`infraweaver:${CROSS_DIALECT_SYNTAX}`);
    expect(concerns[0]?.severity).toBe("medium");
    expect(concerns[0]?.location).toEqual({ file: "a.tf", line: 2 });
    for (const c of concerns) expect(c.evidence).toContain("NEITHER");
  });

  /**
   * The judgement call, pinned. A repo of `.tf` files using OpenTofu-exclusive
   * syntax excludes Terraform — and is a perfectly normal OpenTofu repo, since
   * OpenTofu reads `.tf` natively. Reporting it would tell a happy OpenTofu user
   * that a binary they do not run cannot parse the code they meant to write.
   */
  it("stays silent when only ONE binary is excluded, in either direction", () => {
    expect(scanDialect([{ path: "main.tf", hcl: ENCRYPTION }])).toEqual([]);
    expect(scanDialect([{ path: "actions.tf", hcl: ACTION_BLOCK }])).toEqual([]);
  });

  it("emits an advisory shadow concern that declines to call the pair a mistake", () => {
    const concerns = scanDialect([
      { path: "main.tf", hcl: 'resource "aws_s3_bucket" "b" {}' },
      { path: "main.tofu", hcl: 'resource "aws_s3_bucket" "b" {}' },
    ]);
    const shadow = concerns.find((c) => c.rule_id === `infraweaver:${SHADOWED_CONFIGURATION_FILE}`);
    expect(shadow?.severity).toBe("low");
    expect(shadow?.location).toEqual({ file: "main.tf", line: null });
    expect(shadow?.remediation_hint).toContain("If this pair is intentional");
  });

  it("is silent on a tree that uses no dialect-exclusive syntax at all", () => {
    expect(scanDialect([{ path: "main.tf", hcl: 'resource "aws_s3_bucket" "b" {}' }])).toEqual([]);
  });

  it("caps the conflict wall at 20 findings", () => {
    const files = [
      ...Array.from({ length: 40 }, (_, i) => ({ path: `m${i}.tf`, hcl: ENCRYPTION })),
      { path: "actions.tofu", hcl: ACTION_BLOCK },
    ];
    const conflicts = scanDialect(files).filter(
      (c) => c.rule_id === `infraweaver:${CROSS_DIALECT_SYNTAX}`,
    );
    expect(conflicts).toHaveLength(20);
  });

  it("ignores JSON configuration for SYNTAX while still pairing it for shadowing", () => {
    // the block scanner reads HCL, not JSON — parsing it badly would be worse
    // than not parsing it, but the shadow rule is a path fact and still holds.
    const concerns = scanDialect([
      { path: "net.tf.json", hcl: '{"terraform": {"encryption": {}}}' },
      { path: "net.tofu.json", hcl: "{}" },
    ]);
    expect(concerns.map((c) => c.rule_id)).toEqual([`infraweaver:${SHADOWED_CONFIGURATION_FILE}`]);
  });
});

describe("foreignDialectIntroductions — what THIS RUN may emit", () => {
  const clean = 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}';

  it("blocks a dialect the repo shows no sign of using", () => {
    const introduced = foreignDialectIntroductions(
      [{ file: "main.tf", before: clean, after: ENCRYPTION }],
      [],
    );
    expect(introduced.map((m) => m.feature)).toEqual(["state-encryption"]);
  });

  /**
   * The rule is RELATIVE, not absolute. A repo whose untouched files already
   * carry OpenTofu-exclusive syntax is demonstrably an OpenTofu repo; refusing
   * to write more of the language it is written in would be a guardrail against
   * doing the job.
   */
  it("allows a dialect the untouched tree already demonstrates", () => {
    const established = findDialectMarkers(PROVIDER_FOR_EACH, "providers.tf");
    expect(
      foreignDialectIntroductions(
        [{ file: "main.tf", before: clean, after: ENABLED_META }],
        established,
      ),
    ).toEqual([]);
  });

  it("allows a dialect the changed file itself already used before the run", () => {
    expect(
      foreignDialectIntroductions(
        [{ file: "main.tf", before: ENCRYPTION, after: `${ENCRYPTION}\n\n${ENABLED_META}` }],
        [],
      ),
    ).toEqual([]);
  });

  it("does not count a construct that merely moved lines as an introduction", () => {
    expect(
      foreignDialectIntroductions(
        [
          {
            file: "main.tf",
            before: `${clean}\n\n${ACTION_BLOCK}`,
            after: `${ACTION_BLOCK}\n\n${clean}`,
          },
        ],
        [],
      ),
    ).toEqual([]);
  });

  it("treats a file the run created as having no prior content", () => {
    const introduced = foreignDialectIntroductions(
      [{ file: "new.tf", before: "", after: ACTION_BLOCK }],
      [],
    );
    expect(introduced.map((m) => m.feature)).toEqual(["provider-action"]);
  });

  it("is silent when the change introduces nothing dialect-exclusive", () => {
    expect(
      foreignDialectIntroductions([{ file: "main.tf", before: clean, after: `${clean}\n` }], []),
    ).toEqual([]);
  });
});

describe("dialectsDemonstrated", () => {
  it("reports each dialect the tree actually evidences, and nothing for a plain tree", () => {
    expect([...dialectsDemonstrated([["main.tf", ENCRYPTION]])]).toEqual(["opentofu"]);
    expect([...dialectsDemonstrated([["a.tf", ACTION_BLOCK]])]).toEqual(["terraform"]);
    expect([...dialectsDemonstrated([["main.tf", 'resource "aws_s3_bucket" "b" {}']])]).toEqual([]);
  });
});
