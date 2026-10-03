import { describe, expect, it } from "vitest";
import { moduleHops } from "#app/mcp/terraform/refactor/addresses";
import type { MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import { verifyParameterSubstitution } from "#app/mcp/terraform/refactor/substitution";
import type { SourceFile } from "#app/mcp/terraform/tree";

/** the canonical duplication before tree: two environments, one copied bucket each. */
const BEFORE: SourceFile[] = [
  {
    path: "env/dev/main.tf",
    hcl: `
resource "aws_s3_bucket" "logs" {
  bucket        = "acme-dev-logs"
  force_destroy = true
}
`,
  },
  {
    path: "env/prod/main.tf",
    hcl: `
resource "aws_s3_bucket" "logs" {
  bucket        = "acme-prod-logs"
  force_destroy = true
}
`,
  },
];

const MODULE: SourceFile = {
  path: "modules/logging/main.tf",
  hcl: `
variable "bucket" {
  type = string
}

resource "aws_s3_bucket" "logs" {
  bucket        = var.bucket
  force_destroy = true
}
`,
};

function callSite(dir: string, bucket: string): SourceFile {
  return {
    path: `${dir}/main.tf`,
    hcl: `
module "logging" {
  source = "../../modules/logging"
  bucket = ${bucket}
}
`,
  };
}

const MOVES: MovedBlock[] = [
  { root: "env/dev", from: "aws_s3_bucket.logs", to: "module.logging.aws_s3_bucket.logs" },
  { root: "env/prod", from: "aws_s3_bucket.logs", to: "module.logging.aws_s3_bucket.logs" },
];

describe("verifyParameterSubstitution", () => {
  it("proves each root's own value reached its own call site", () => {
    const after = [
      MODULE,
      callSite("env/dev", '"acme-dev-logs"'),
      callSite("env/prod", '"acme-prod-logs"'),
    ];
    const result = verifyParameterSubstitution(BEFORE, after, MOVES);

    expect(result.value_mismatches).toEqual([]);
    expect(result.reasons).toEqual([]);
    const bucket = result.value_substitutions?.filter((s) => s.argument === "bucket");
    expect(bucket).toEqual([
      {
        root: "env/dev",
        resource: "aws_s3_bucket.logs",
        argument: "bucket",
        before: '"acme-dev-logs"',
        after: "var.bucket",
        after_resolved: '"acme-dev-logs"',
        match: true,
        not_checked: null,
      },
      {
        root: "env/prod",
        resource: "aws_s3_bucket.logs",
        argument: "bucket",
        before: '"acme-prod-logs"',
        after: "var.bucket",
        after_resolved: '"acme-prod-logs"',
        match: true,
        not_checked: null,
      },
    ]);
  });

  it("CATCHES swapped per-environment inputs — the hole the static proof cannot see", () => {
    // Identical resource set, identical argument names, complete `moved` blocks,
    // clean validate, clean plan. The apply destroys prod.
    const after = [
      MODULE,
      callSite("env/dev", '"acme-prod-logs"'),
      callSite("env/prod", '"acme-dev-logs"'),
    ];
    const result = verifyParameterSubstitution(BEFORE, after, MOVES);

    expect(result.value_mismatches).toHaveLength(2);
    expect(result.value_mismatches.map((m) => [m.root, m.before, m.after_resolved])).toEqual([
      ["env/dev", '"acme-dev-logs"', '"acme-prod-logs"'],
      ["env/prod", '"acme-prod-logs"', '"acme-dev-logs"'],
    ]);
    expect(result.reasons[0]).toContain("the value CHANGED");
    expect(result.reasons[0]).toContain("env/dev");
  });

  it("passes a value copied VERBATIM into the module body", () => {
    // `force_destroy = true` is identical in both roots, so consolidation keeps
    // it in the module body rather than making it a variable. Same value, no
    // substitution to follow — and it must not read as unchecked.
    const after = [
      MODULE,
      callSite("env/dev", '"acme-dev-logs"'),
      callSite("env/prod", '"acme-prod-logs"'),
    ];
    const result = verifyParameterSubstitution(BEFORE, after, MOVES);
    const forced = result.value_substitutions?.filter((s) => s.argument === "force_destroy");
    expect(forced).toHaveLength(2);
    expect(forced?.every((s) => s.match === true)).toBe(true);
  });

  it("catches a body value silently rewritten to another literal", () => {
    const after: SourceFile[] = [
      {
        path: "modules/logging/main.tf",
        hcl: `
variable "bucket" { type = string }

resource "aws_s3_bucket" "logs" {
  bucket        = var.bucket
  force_destroy = false
}
`,
      },
      callSite("env/dev", '"acme-dev-logs"'),
      callSite("env/prod", '"acme-prod-logs"'),
    ];
    const result = verifyParameterSubstitution(BEFORE, after, MOVES);
    // two literals that differ, `true` and `false` as much as two strings
    expect(
      result.value_mismatches.map((m) => [m.root, m.argument, m.before, m.after_resolved]),
    ).toEqual([
      ["env/dev", "force_destroy", "true", "false"],
      ["env/prod", "force_destroy", "true", "false"],
    ]);
  });

  it("catches a differing string literal moved into the module body", () => {
    const before: SourceFile[] = [
      { path: "env/dev/main.tf", hcl: `resource "aws_s3_bucket" "logs" { acl = "private" }` },
      { path: "env/prod/main.tf", hcl: `resource "aws_s3_bucket" "logs" { acl = "private" }` },
    ];
    const after: SourceFile[] = [
      {
        path: "modules/logging/main.tf",
        hcl: `resource "aws_s3_bucket" "logs" { acl = "public-read" }`,
      },
      {
        path: "env/dev/main.tf",
        hcl: `module "logging" { source = "../../modules/logging" }`,
      },
      {
        path: "env/prod/main.tf",
        hcl: `module "logging" { source = "../../modules/logging" }`,
      },
    ];
    const result = verifyParameterSubstitution(before, after, MOVES);
    expect(result.value_mismatches.map((m) => [m.root, m.before, m.after_resolved])).toEqual([
      ["env/dev", '"private"', '"public-read"'],
      ["env/prod", '"private"', '"public-read"'],
    ]);
  });

  it("treats a root-scoped reference as the same value on both sides", () => {
    // `var.bucket_name` in the root and `bucket_name = var.bucket_name` at the
    // call site are the SAME expression in the SAME scope. Resolution stops at
    // the root rather than guessing what tfvars sets it to.
    const before: SourceFile[] = [
      {
        path: "env/dev/main.tf",
        hcl: `resource "aws_s3_bucket" "logs" { bucket = var.bucket_name }`,
      },
    ];
    const after: SourceFile[] = [
      {
        path: "modules/logging/main.tf",
        hcl: `
variable "bucket" { type = string }
resource "aws_s3_bucket" "logs" { bucket = var.bucket }
`,
      },
      {
        path: "env/dev/main.tf",
        hcl: `
module "logging" {
  source = "../../modules/logging"
  bucket = var.bucket_name
}
`,
      },
    ];
    const result = verifyParameterSubstitution(before, after, [MOVES[0] as MovedBlock]);
    expect(result.value_mismatches).toEqual([]);
    expect(result.value_substitutions?.[0]).toMatchObject({
      after_resolved: "var.bucket_name",
      match: true,
    });
  });

  it("falls back to the module's own default when the call site omits the input", () => {
    const before: SourceFile[] = [
      { path: "env/dev/main.tf", hcl: `resource "aws_s3_bucket" "logs" { acl = "private" }` },
    ];
    const after: SourceFile[] = [
      {
        path: "modules/logging/main.tf",
        hcl: `
variable "acl" { default = "private" }
resource "aws_s3_bucket" "logs" { acl = var.acl }
`,
      },
      { path: "env/dev/main.tf", hcl: `module "logging" { source = "../../modules/logging" }` },
    ];
    const result = verifyParameterSubstitution(before, after, [MOVES[0] as MovedBlock]);
    expect(result.value_substitutions?.[0]).toMatchObject({
      after_resolved: '"private"',
      match: true,
    });
  });

  it("reports NOT CHECKED when the input is neither passed nor defaulted", () => {
    const before: SourceFile[] = [
      { path: "env/dev/main.tf", hcl: `resource "aws_s3_bucket" "logs" { acl = "private" }` },
    ];
    const after: SourceFile[] = [
      {
        path: "modules/logging/main.tf",
        hcl: `
variable "acl" { type = string }
resource "aws_s3_bucket" "logs" { acl = var.acl }
`,
      },
      { path: "env/dev/main.tf", hcl: `module "logging" { source = "../../modules/logging" }` },
    ];
    const result = verifyParameterSubstitution(before, after, [MOVES[0] as MovedBlock]);
    expect(result.value_mismatches).toEqual([]);
    expect(result.value_substitutions?.[0]).toMatchObject({
      after_resolved: null,
      match: null,
    });
    expect(result.value_substitutions?.[0]?.not_checked).toContain("declares no default");
  });

  it("joins a template whose parts all resolve to literals", () => {
    // `"acme-${var.env}-logs"` with `env = "dev"` at the call site renders the
    // dev root's own bucket name — the same value, written another way.
    const after: SourceFile[] = [
      {
        path: "modules/logging/main.tf",
        hcl: `
variable "env" { type = string }
resource "aws_s3_bucket" "logs" {
  bucket        = "acme-\${var.env}-logs"
  force_destroy = true
}
`,
      },
      {
        path: "env/dev/main.tf",
        hcl: `module "logging" { source = "../../modules/logging"\n  env = "dev" }`,
      },
    ];
    const result = verifyParameterSubstitution(BEFORE, after, [MOVES[0] as MovedBlock]);
    const bucket = result.value_substitutions?.find((s) => s.argument === "bucket");
    expect(bucket).toMatchObject({ match: true, after_resolved: '"acme-dev-logs"' });
    expect(result.value_mismatches).toEqual([]);
  });

  it("resolves through TWO module hops, and catches a swap at the outer call", () => {
    const before: SourceFile[] = [
      { path: "main.tf", hcl: `resource "aws_s3_bucket" "logs" { bucket = "acme-logs" }` },
    ];
    const after: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "outer" {\n  source = "./modules/outer"\n  name = "somebody-elses-bucket"\n}`,
      },
      {
        path: "modules/outer/main.tf",
        hcl: `
variable "name" { type = string }
module "inner" {
  source = "../inner"
  bucket = var.name
}
`,
      },
      {
        path: "modules/inner/main.tf",
        hcl: `
variable "bucket" { type = string }
resource "aws_s3_bucket" "logs" { bucket = var.bucket }
`,
      },
    ];
    const result = verifyParameterSubstitution(before, after, [
      { from: "aws_s3_bucket.logs", to: "module.outer.module.inner.aws_s3_bucket.logs" },
    ]);
    expect(result.value_mismatches).toHaveLength(1);
    expect(result.value_mismatches[0]).toMatchObject({
      root: ".",
      before: '"acme-logs"',
      after_resolved: '"somebody-elses-bucket"',
    });
  });

  it("resolves a mid-chain value in the scope it is written in", () => {
    // `"${var.name}"` at the INTERMEDIATE call is written in the outer module's
    // scope, so `var.name` is followed to the root's call of the outer module —
    // never compared as text against the root's own `var.name`.
    const before: SourceFile[] = [
      { path: "main.tf", hcl: `resource "aws_s3_bucket" "logs" { bucket = "acme-logs" }` },
    ];
    const after: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "outer" {\n  source = "./modules/outer"\n  name = "acme-logs"\n}`,
      },
      {
        path: "modules/outer/main.tf",
        hcl: `
variable "name" { type = string }
module "inner" {
  source = "../inner"
  bucket = "\${var.name}"
}
`,
      },
      {
        path: "modules/inner/main.tf",
        hcl: `
variable "bucket" { type = string }
resource "aws_s3_bucket" "logs" { bucket = var.bucket }
`,
      },
    ];
    const result = verifyParameterSubstitution(before, after, [
      { from: "aws_s3_bucket.logs", to: "module.outer.module.inner.aws_s3_bucket.logs" },
    ]);
    expect(result.value_mismatches).toEqual([]);
    const row = result.value_substitutions?.find((s) => s.argument === "bucket");
    expect(row).toMatchObject({ match: true, after_resolved: '"acme-logs"' });

    const suffixed = after.map((f) =>
      f.path === "modules/outer/main.tf"
        ? { ...f, hcl: f.hcl.replace("var.name}", "var.name}-x") }
        : f,
    );
    const changed = verifyParameterSubstitution(before, suffixed, [
      { from: "aws_s3_bucket.logs", to: "module.outer.module.inner.aws_s3_bucket.logs" },
    ]);
    expect(changed.value_mismatches.map((m) => m.after_resolved)).toEqual(['"acme-logs-x"']);
  });

  it("reports NOT CHECKED when the module directory does not resolve", () => {
    const after: SourceFile[] = [
      {
        path: "env/dev/main.tf",
        hcl: `module "logging" {\n  source = "terraform-aws-modules/s3-bucket/aws"\n  version = "4.1.0"\n}`,
      },
    ];
    const result = verifyParameterSubstitution(BEFORE, after, [MOVES[0] as MovedBlock]);
    expect(result.value_mismatches).toEqual([]);
    expect(result.value_substitutions?.[0]).toMatchObject({ argument: "*", match: null });
  });

  it("resolves a git-sourced module through the content init fetched", () => {
    const after: SourceFile[] = [
      {
        path: "env/dev/main.tf",
        hcl: `
module "logging" {
  source = "git::https://github.com/acme/tf.git//logging?ref=v1.2.0"
  bucket = "acme-dev-logs"
}
`,
      },
      {
        path: "env/dev/.terraform/modules/logging/main.tf",
        hcl: `
variable "bucket" { type = string }
resource "aws_s3_bucket" "logs" { bucket = var.bucket }
`,
      },
    ];
    const result = verifyParameterSubstitution(BEFORE, after, [MOVES[0] as MovedBlock], {
      fetchedBySource: new Map([
        [
          "git::https://github.com/acme/tf.git//logging?ref=v1.2.0",
          "env/dev/.terraform/modules/logging",
        ],
      ]),
    });
    expect(result.value_substitutions?.[0]).toMatchObject({
      after_resolved: '"acme-dev-logs"',
      match: true,
    });
  });

  it("returns NOT CHECKED (null) when no relocation enters a module", () => {
    // A plain rename inside one directory parameterises nothing, and `null` says
    // the question did not arise — distinct from `[]`, "we looked and found none".
    const result = verifyParameterSubstitution(BEFORE, BEFORE, [
      { root: "env/dev", from: "aws_s3_bucket.logs", to: "aws_s3_bucket.audit" },
    ]);
    expect(result.value_substitutions).toBeNull();
    expect(result.value_mismatches).toEqual([]);
  });

  it("says nothing about an argument only one side declares — that is arg drift", () => {
    const after: SourceFile[] = [
      {
        path: "modules/logging/main.tf",
        hcl: `
variable "bucket" { type = string }
resource "aws_s3_bucket" "logs" {
  bucket        = var.bucket
  force_destroy = true
  acl           = "private"
}
`,
      },
      callSite("env/dev", '"acme-dev-logs"'),
    ];
    const result = verifyParameterSubstitution(BEFORE, after, [MOVES[0] as MovedBlock]);
    expect(result.value_substitutions?.map((s) => s.argument)).toEqual(["bucket", "force_destroy"]);
  });

  it("is deterministic in argument order whatever order the files arrive in", () => {
    const after = [
      MODULE,
      callSite("env/dev", '"acme-dev-logs"'),
      callSite("env/prod", '"acme-prod-logs"'),
    ];
    const a = verifyParameterSubstitution(BEFORE, after, MOVES);
    const b = verifyParameterSubstitution([...BEFORE].reverse(), [...after].reverse(), MOVES);
    expect(b.value_substitutions).toEqual(a.value_substitutions);
  });
});

describe("moduleHops", () => {
  it("returns the call names outermost first, instance keys dropped", () => {
    expect(moduleHops('module.env["eu.west"].module.data.aws_s3_bucket.this')).toEqual([
      "env",
      "data",
    ]);
    expect(moduleHops("aws_s3_bucket.logs")).toEqual([]);
  });
});

describe("verifyParameterSubstitution — every value the change can reach", () => {
  const S3_MODULE: SourceFile = {
    path: "modules/s3/main.tf",
    hcl: `
variable "bucket_name" { type = string }
variable "versioning_enabled" {
  type    = bool
  default = true
}

resource "aws_s3_bucket" "this" {
  bucket = var.bucket_name
}

resource "aws_s3_bucket_versioning" "this" {
  bucket = aws_s3_bucket.this.id

  versioning_configuration {
    status = var.versioning_enabled ? "Enabled" : "Suspended"
  }
}
`,
  };
  const call = (env: string, extra = "") => `
module "data" {
  source             = "../../modules/s3"
  bucket_name        = "acme-${env}-data"
  ${extra}
}
`;
  const INLINE_DEV: SourceFile = {
    path: "env/dev/main.tf",
    hcl: `
resource "aws_s3_bucket" "data" {
  bucket = "acme-dev-data"
}

resource "aws_s3_bucket_versioning" "data" {
  bucket = aws_s3_bucket.data.id

  versioning_configuration {
    status = "Enabled"
  }
}
`,
  };
  const PROD: SourceFile = { path: "env/prod/main.tf", hcl: call("prod") };
  const BEFORE_TREE = [S3_MODULE, PROD, INLINE_DEV];
  const DEV_MOVES: MovedBlock[] = [
    { root: "env/dev", from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" },
    {
      root: "env/dev",
      from: "aws_s3_bucket_versioning.data",
      to: "module.data.aws_s3_bucket_versioning.this",
    },
  ];
  const afterTree = (devCall = call("dev"), module = S3_MODULE, prod = PROD) => [
    module,
    prod,
    { path: "env/dev/main.tf", hcl: devCall },
  ];
  const changed = (r: ReturnType<typeof verifyParameterSubstitution>) =>
    r.value_mismatches.map(
      (m) => `${m.root} ${m.resource}.${m.argument}: ${m.before} -> ${m.after_resolved}`,
    );

  it("proves a nested block's value through a conditional on a call input", () => {
    const result = verifyParameterSubstitution(BEFORE_TREE, afterTree(), DEV_MOVES);
    expect(result.value_mismatches).toEqual([]);
    expect(
      result.value_substitutions?.find((s) => s.argument === "versioning_configuration[0].status"),
    ).toMatchObject({ root: "env/dev", match: true, after_resolved: '"Enabled"' });
    // a reference to the moved sibling is the same identity on both sides
    expect(
      result.value_substitutions?.find(
        (s) => s.resource === "aws_s3_bucket_versioning.data" && s.argument === "bucket",
      ),
    ).toMatchObject({ match: true });
  });

  it("CATCHES a nested block value turned off through the call", () => {
    const result = verifyParameterSubstitution(
      BEFORE_TREE,
      afterTree(call("dev", "versioning_enabled = false")),
      DEV_MOVES,
    );
    expect(changed(result)).toEqual([
      'env/dev aws_s3_bucket_versioning.data.versioning_configuration[0].status: "Enabled" -> "Suspended"',
    ]);
  });

  it("CATCHES a value changed at an UNMOVED call site", () => {
    const result = verifyParameterSubstitution(
      BEFORE_TREE,
      afterTree(call("dev"), S3_MODULE, { path: "env/prod/main.tf", hcl: call("other") }),
      DEV_MOVES,
    );
    expect(changed(result)).toEqual([
      'env/prod module.data.aws_s3_bucket.this.bucket: var.bucket_name -> "acme-other-data"',
    ]);
  });

  it("CATCHES a shared module's body edited on the way, for every caller", () => {
    const edited = { ...S3_MODULE, hcl: S3_MODULE.hcl.replace('? "Enabled"', '? "On"') };
    const result = verifyParameterSubstitution(
      BEFORE_TREE,
      afterTree(call("dev"), edited),
      DEV_MOVES,
    );
    expect(changed(result)).toEqual([
      'env/dev aws_s3_bucket_versioning.data.versioning_configuration[0].status: "Enabled" -> "On"',
      'env/prod module.data.aws_s3_bucket_versioning.this.versioning_configuration[0].status: var.versioning_enabled ? "Enabled" : "Suspended" -> "On"',
    ]);
  });

  it("leaves an unmoved, unchanged tree with nothing to say", () => {
    const result = verifyParameterSubstitution(BEFORE_TREE, BEFORE_TREE, []);
    expect(result.value_substitutions).toBeNull();
    expect(result.value_mismatches).toEqual([]);
  });

  const SG_MODULE: SourceFile = {
    path: "modules/sg/main.tf",
    hcl: `
variable "rules" {
  type    = list(object({ port = number, cidr = string }))
  default = []
}

resource "aws_security_group" "this" {
  name = "web"

  dynamic "ingress" {
    for_each = var.rules
    content {
      from_port   = ingress.value.port
      to_port     = ingress.value.port
      cidr_blocks = [ingress.value.cidr]
    }
  }
}
`,
  };
  const INLINE_SG: SourceFile = {
    path: "main.tf",
    hcl: `
resource "aws_security_group" "web" {
  name = "web"

  ingress {
    from_port   = 443
    to_port     = 443
    cidr_blocks = ["10.0.0.0/16"]
  }

  ingress {
    from_port   = 80
    to_port     = 80
    cidr_blocks = ["10.0.0.0/16"]
  }
}
`,
  };
  const SG_MOVE: MovedBlock[] = [
    { from: "aws_security_group.web", to: "module.web.aws_security_group.this" },
  ];
  const sgCall = (rules: string): SourceFile => ({
    path: "main.tf",
    hcl: `module "web" {\n  source = "./modules/sg"\n  rules  = ${rules}\n}`,
  });
  const BOTH_RULES = `[
    { port = 443, cidr = "10.0.0.0/16" },
    { port = 80, cidr = "10.0.0.0/16" },
  ]`;

  it("expands a dynamic block fed a literal list and proves each block", () => {
    const result = verifyParameterSubstitution(
      [INLINE_SG],
      [SG_MODULE, sgCall(BOTH_RULES)],
      SG_MOVE,
    );
    expect(result.value_mismatches).toEqual([]);
    const blocks = result.value_substitutions?.filter((s) => s.argument.startsWith("ingress["));
    expect(blocks).toHaveLength(6);
    expect(blocks?.every((s) => s.match === true)).toBe(true);
  });

  it("CATCHES a dynamic block fed one rule fewer", () => {
    const result = verifyParameterSubstitution(
      [INLINE_SG],
      [SG_MODULE, sgCall('[{ port = 443, cidr = "10.0.0.0/16" }]')],
      SG_MOVE,
    );
    expect(changed(result)).toEqual([". aws_security_group.web.ingress: 2 block(s) -> 1 block(s)"]);
  });

  it("CATCHES a rule whose port changed", () => {
    const result = verifyParameterSubstitution(
      [INLINE_SG],
      [SG_MODULE, sgCall(BOTH_RULES.replace("port = 80,", "port = 8080,"))],
      SG_MOVE,
    );
    expect(changed(result)).toEqual([
      ". aws_security_group.web.ingress[1].from_port: 80 -> 8080",
      ". aws_security_group.web.ingress[1].to_port: 80 -> 8080",
    ]);
  });

  it("does not claim a change for the same blocks in another order", () => {
    const swapped = `[
    { port = 80, cidr = "10.0.0.0/16" },
    { port = 443, cidr = "10.0.0.0/16" },
  ]`;
    const result = verifyParameterSubstitution([INLINE_SG], [SG_MODULE, sgCall(swapped)], SG_MOVE);
    expect(result.value_mismatches).toEqual([]);
    expect(result.value_substitutions?.find((s) => s.argument === "ingress")?.not_checked).toMatch(
      /different order/,
    );
  });

  it("reports NOT CHECKED for a dynamic block over a computed collection", () => {
    const result = verifyParameterSubstitution(
      [INLINE_SG],
      [SG_MODULE, sgCall("concat(local.a, local.b)")],
      SG_MOVE,
    );
    expect(result.value_mismatches).toEqual([]);
    expect(result.value_substitutions?.find((s) => s.argument === "ingress")).toMatchObject({
      match: null,
    });
  });

  const policy = (actions: string, bucket: string) => `
data "aws_iam_policy_document" "tls" {
  statement {
    effect    = "Deny"
    actions   = [${actions}]
    resources = ["\${${bucket}.arn}/*"]
  }
}
`;
  const INLINE_POLICY: SourceFile = {
    path: "main.tf",
    hcl: `
resource "aws_s3_bucket" "data" { bucket = "acme" }
${policy('"s3:*"', "aws_s3_bucket.data")}
resource "aws_s3_bucket_policy" "data" {
  bucket = aws_s3_bucket.data.id
  policy = data.aws_iam_policy_document.tls.json
}
`,
  };
  const policyModule = (actions: string): SourceFile => ({
    path: "modules/s3/main.tf",
    hcl: `
variable "name" { type = string }
resource "aws_s3_bucket" "this" { bucket = var.name }
${policy(actions, "aws_s3_bucket.this")}
resource "aws_s3_bucket_policy" "this" {
  bucket = aws_s3_bucket.this.id
  policy = data.aws_iam_policy_document.tls.json
}
`,
  });
  const POLICY_CALL: SourceFile = {
    path: "main.tf",
    hcl: `module "data" {\n  source = "./modules/s3"\n  name   = "acme"\n}`,
  };
  const POLICY_MOVES: MovedBlock[] = [
    { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" },
    { from: "aws_s3_bucket_policy.data", to: "module.data.aws_s3_bucket_policy.this" },
  ];

  it("reads the data source a moved resource renders its value from", () => {
    const result = verifyParameterSubstitution(
      [INLINE_POLICY],
      [policyModule('"s3:*"'), POLICY_CALL],
      POLICY_MOVES,
    );
    expect(result.value_mismatches).toEqual([]);
    expect(result.value_substitutions?.find((s) => s.argument === "policy")).toMatchObject({
      match: true,
    });
  });

  it("CATCHES a data source whose document changed on the way", () => {
    const result = verifyParameterSubstitution(
      [INLINE_POLICY],
      [policyModule('"s3:GetObject"'), POLICY_CALL],
      POLICY_MOVES,
    );
    expect(changed(result)).toEqual([
      ". aws_s3_bucket_policy.data.policy: data.aws_iam_policy_document.tls.json -> data.aws_iam_policy_document.tls.json",
    ]);
  });

  it("compares a registry module call's inputs, and leaves its version to the version guard", () => {
    const registry = (version: string, name: string): SourceFile => ({
      path: "main.tf",
      hcl: `module "b" {\n  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "${version}"\n  bucket  = "${name}"\n}`,
    });
    expect(
      verifyParameterSubstitution([registry("4.1.2", "a")], [registry("4.2.0", "a")], [])
        .value_mismatches,
    ).toEqual([]);
    expect(
      changed(verifyParameterSubstitution([registry("4.1.2", "a")], [registry("4.1.2", "b")], [])),
    ).toEqual(['. module.b.bucket: "a" -> "b"']);
  });

  it("never calls scope-dependent text equal across a module boundary", () => {
    // each case: the root's text and the module's text are identical, but the
    // call feeds the module something other than what the root read
    const relocate = (rootArgs: string, rootVars: string, callInput: string, body: string) =>
      verifyParameterSubstitution(
        [
          {
            path: "main.tf",
            hcl: `${rootVars}\nresource "aws_thing" "x" {\n${rootArgs}${body}\n}`,
          },
        ],
        [
          { path: "main.tf", hcl: `${rootVars}\nmodule "m" {\n  source = "./m"\n${callInput}\n}` },
          {
            path: "m/main.tf",
            hcl: `${rootVars}\nresource "aws_thing" "x" {\n${rootArgs}${body}\n}`,
          },
        ],
        [{ from: "aws_thing.x", to: "module.m.aws_thing.x" }],
      ).value_substitutions ?? [];
    const matchOf = (rows: ReturnType<typeof relocate>, argument: string) => {
      const row = rows.find((r) => r.argument === argument);
      expect(row, argument).toBeDefined();
      return row?.match;
    };

    // the module iterates the one-element set the call passes, not the root's names
    const each = relocate(
      "  for_each = var.names\n",
      'variable "names" {\n  default = ["a", "b"]\n}',
      '  names = ["only-this-one"]',
      "  label = each.value",
    );
    expect(matchOf(each, "label")).not.toBe(true);

    const splat = relocate(
      "",
      'variable "subnets" {\n  default = [{ id = "s-1" }]\n}',
      '  subnets = [{ id = "s-2" }]',
      "  subnet_ids = var.subnets[*].id",
    );
    expect(matchOf(splat, "subnet_ids")).not.toBe(true);

    const negated = relocate(
      "",
      'variable "n" {\n  default = 1\n}',
      "  n = 2",
      "  offset = -var.n",
    );
    expect(matchOf(negated, "offset")).not.toBe(true);
  });

  it("never proves a registry call that is removed, added, or renamed without a moved block", () => {
    const call = (name: string): SourceFile => ({
      path: "main.tf",
      hcl: `module "${name}" {\n  source  = "terraform-aws-modules/vpc/aws"\n  version = "5.1.0"\n}`,
    });
    const empty: SourceFile = { path: "main.tf", hcl: "" };
    const opaque = (before: SourceFile[], after: SourceFile[], moves: MovedBlock[] = []) =>
      verifyParameterSubstitution(before, after, moves).opaque_module_changes.map(
        (o) => `${o.call}: ${o.before} -> ${o.after}`,
      );
    const vpc = `"terraform-aws-modules/vpc/aws" @ "5.1.0"`;

    expect(opaque([call("vpc")], [empty])).toEqual([`module.vpc: ${vpc} -> (removed)`]);
    expect(opaque([empty], [call("vpc")])).toEqual([`module.vpc: (absent) -> ${vpc}`]);
    expect(opaque([call("vpc")], [call("network")])).toEqual([
      `module.vpc: ${vpc} -> (removed)`,
      `module.network: (absent) -> ${vpc}`,
    ]);
    // the same rename WITH its moved block keeps every resource: nothing opaque
    expect(
      opaque([call("vpc")], [call("network")], [{ from: "module.vpc", to: "module.network" }]),
    ).toEqual([]);
  });

  it("claims no change it cannot establish: a function over different values is NOT CHECKED", () => {
    const tree = (expr: string): SourceFile[] => [
      { path: "main.tf", hcl: `resource "aws_s3_bucket" "b" {\n  tags = ${expr}\n}` },
    ];
    const same = 'merge(var.tags, { Name = "b" })';
    expect(verifyParameterSubstitution(tree(same), tree(same), []).value_substitutions).toBeNull();
    expect(
      verifyParameterSubstitution(tree(same), tree('merge(var.tags, { Name = "c" })'), [])
        .value_mismatches,
    ).toEqual([]);
  });
});
