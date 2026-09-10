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
    // `true` and `false` are not string literals, so this is NOT CHECKED rather
    // than a claimed mismatch — the conservative direction.
    const forced = result.value_substitutions?.find((s) => s.argument === "force_destroy");
    expect(forced?.match).toBeNull();
    expect(forced?.not_checked).toContain("bare `var.<name>`");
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

  it("declines an interpolated template rather than guessing what it renders", () => {
    // The Refactor mode forbids folding per-environment values into a template;
    // this is the check refusing to bless one either way.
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
    expect(bucket?.match).toBeNull();
    expect(bucket?.not_checked).toContain("without evaluating it");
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

  it("stops NOT CHECKED at a mid-chain value that is not a bare var", () => {
    // `"${var.name}"` at the INTERMEDIATE call is written in the outer module's
    // scope, not the root's. Returning it would compare expressions from two
    // different scopes — here textually identical to the root's own value, which
    // would have read as a verified match while nothing was actually verified.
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
    expect(row).toMatchObject({ match: null, after_resolved: null });
    expect(row?.not_checked).toMatch(/intermediate module call/);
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
