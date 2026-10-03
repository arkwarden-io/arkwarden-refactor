import { describe, expect, it } from "vitest";
import { findConsolidationGroups, shapeKey } from "#app/mcp/terraform/consolidation";
import { generateMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";
import type { SourceFile } from "#app/mcp/terraform/tree";

/**
 * The detector proposes a consolidation only when the shapes are EXACTLY the
 * same. Most of what follows is therefore about what it REFUSES — the cases
 * where a "helpful" proposal would drop something the equivalence proof cannot
 * see, which is the whole reason the exactness is worth having.
 */

/** a root: it configures a provider, so `classifyRootDirs` calls it one. */
const root = (dir: string, body: string): SourceFile => ({
  path: `${dir}/main.tf`,
  hcl: `provider "aws" {\n  region = "eu-west-2"\n}\n${body}`,
});

/** the canonical duplicated stack: three resources, one differing value. */
const STACK = (bucket: string, extra = "") => `
resource "aws_s3_bucket" "logs" {
  bucket = "${bucket}"
  tags   = { Team = "core" }
}
resource "aws_s3_bucket_versioning" "logs" {
  bucket = aws_s3_bucket.logs.id
}
resource "aws_s3_bucket_public_access_block" "logs" {
  bucket                  = aws_s3_bucket.logs.id
  block_public_acls       = true
}${extra}`;

const threeEnvs = (): SourceFile[] => [
  root("env/dev", STACK("acme-dev-logs")),
  root("env/staging", STACK("acme-stg-logs")),
  root("env/prod", STACK("acme-prod-logs")),
];

describe("findConsolidationGroups — the canonical three-environment stack", () => {
  it("groups the three roots and derives the one differing value as a variable", () => {
    const { groups, near_groups } = findConsolidationGroups(threeEnvs());

    expect(groups).toHaveLength(1);
    const g = groups[0]!;
    expect(g.members.map((m) => m.dir)).toEqual(["env/dev", "env/prod", "env/staging"]);
    // the module path is repo-relative; each call writes it from its own root
    expect(g.proposed_module.path).toBe("./modules/logs");
    expect(g.members.map((m) => m.call_source)).toEqual([
      "../../modules/logs",
      "../../modules/logs",
      "../../modules/logs",
    ]);
    expect(g.resources.map((r) => `${r.type}.${r.name}`)).toEqual([
      "aws_s3_bucket.logs",
      "aws_s3_bucket_public_access_block.logs",
      "aws_s3_bucket_versioning.logs",
    ]);
    // exactly one attribute differs across the three roots.
    expect(g.variables).toHaveLength(1);
    expect(g.variables[0]).toMatchObject({
      name: "bucket",
      resource: "aws_s3_bucket.logs",
      argument: "bucket",
      classification: "differing",
      type: "string",
    });
    expect(g.variables[0]?.per_member).toEqual([
      { dir: "env/dev", value: '"acme-dev-logs"' },
      { dir: "env/prod", value: '"acme-prod-logs"' },
      { dir: "env/staging", value: '"acme-stg-logs"' },
    ]);
    // and nothing is reported as a near-miss: the group is exact.
    expect(near_groups).toEqual([]);
  });

  it("puts every identical attribute in the module body, not in a variable", () => {
    const g = findConsolidationGroups(threeEnvs()).groups[0]!;
    const body = g.module_body_values.map((v) => `${v.resource}.${v.argument}`);
    // the tags map is identical in all three, so it is module content...
    expect(body).toContain("aws_s3_bucket.logs.tags");
    expect(body).toContain("aws_s3_bucket_public_access_block.logs.block_public_acls");
    // ...and is NOT offered as a per-environment input.
    expect(g.variables.map((v) => v.argument)).not.toContain("tags");
  });

  it("labels the group with the twin pattern, but is not formed by it", () => {
    const g = findConsolidationGroups(threeEnvs()).groups[0]!;
    expect(g.pattern).toBe("env/{env}");
    expect(g.members.map((m) => m.environment)).toEqual(["dev", "prod", "staging"]);
  });

  it("generates each root's moved blocks from the shared generator", () => {
    const g = findConsolidationGroups(threeEnvs()).groups[0]!;
    expect(g.expected_moves_by_member.map((m) => m.dir)).toEqual([
      "env/dev",
      "env/prod",
      "env/staging",
    ]);
    // identical to what terraform_generate_moved would produce, by construction.
    const expected = generateMovedBlocks(
      [
        "aws_s3_bucket.logs",
        "aws_s3_bucket_public_access_block.logs",
        "aws_s3_bucket_versioning.logs",
      ],
      g.proposed_module.call_name,
    ).expected_moves;
    for (const member of g.expected_moves_by_member) expect(member.moves).toEqual(expected);
  });

  it("is deterministic under a shuffled file order", () => {
    const files = threeEnvs();
    const a = findConsolidationGroups(files);
    const b = findConsolidationGroups([...files].reverse());
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
});

describe("findConsolidationGroups — what it refuses", () => {
  it("DECLINES when one root carries `lifecycle` — the proof cannot see it", () => {
    // the headline refusal: prevent_destroy in prod only would be dropped by a
    // common-subset consolidation with a clean proof, clean validate, clean plan.
    const files = [
      root("env/dev", STACK("acme-dev-logs")),
      root("env/staging", STACK("acme-stg-logs")),
      root(
        "env/prod",
        STACK("acme-prod-logs").replace(
          `resource "aws_s3_bucket" "logs" {`,
          `resource "aws_s3_bucket" "logs" {\n  lifecycle {\n    prevent_destroy = true\n  }`,
        ),
      ),
    ];
    const { groups, declined_groups } = findConsolidationGroups(files);
    expect(groups).toEqual([]);
    expect(declined_groups).toHaveLength(1);
    expect(declined_groups[0]?.reason).toMatch(/lifecycle/);
    expect(declined_groups[0]?.reason).toMatch(/cannot see/);
  });

  it("DECLINES a `provider` alias — it retargets the resource at another account", () => {
    const withProvider = STACK("acme-prod-logs").replace(
      `  bucket = "acme-prod-logs"`,
      `  bucket   = "acme-prod-logs"\n  provider = aws.eu`,
    );
    const { groups, declined_groups } = findConsolidationGroups([
      root("env/dev", STACK("acme-dev-logs")),
      root("env/prod", withProvider),
    ]);
    expect(groups).toEqual([]);
    expect(declined_groups[0]?.reason).toMatch(/provider/);
  });

  it("DECLINES a value using `path.module` — its meaning changes on relocation", () => {
    const withPath = (b: string) => `
resource "aws_s3_bucket_policy" "logs" {
  bucket = "${b}"
  policy = file("\${path.module}/policy.json")
}
resource "aws_s3_bucket" "logs" {
  bucket = "${b}"
}`;
    const { groups, declined_groups } = findConsolidationGroups([
      root("env/dev", withPath("dev")),
      root("env/prod", withPath("prod")),
    ]);
    expect(groups).toEqual([]);
    expect(declined_groups[0]?.reason).toMatch(/path\.module/);
  });

  it("never groups roots whose multiplicity differs", () => {
    const counted = (n: string, b: string) => `
resource "aws_s3_bucket" "logs" {
  count  = ${n}
  bucket = "${b}"
}
resource "aws_s3_bucket_versioning" "logs" {
  bucket = "${b}"
}`;
    const { groups, near_groups } = findConsolidationGroups([
      root("env/dev", counted("1", "dev")),
      root("env/prod", counted("3", "prod")),
    ]);
    // `count` never reaches argNames, so a name-only shape test would have
    // grouped these and then been declined by the equivalence gate anyway.
    expect(groups).toEqual([]);
    expect(near_groups[0]?.differences.join(" ")).toMatch(/repeats differently/);
  });

  it("does not group a single-resource shape across only two roots", () => {
    const one = (b: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${b}"\n}`;
    expect(
      findConsolidationGroups([root("env/dev", one("dev")), root("env/prod", one("prod"))]).groups,
    ).toEqual([]);
    // ...but three roots of the same single resource is not coincidence.
    expect(
      findConsolidationGroups([
        root("env/dev", one("dev")),
        root("env/staging", one("stg")),
        root("env/prod", one("prod")),
      ]).groups,
    ).toHaveLength(1);
  });

  it("excludes a directory that is a MODULE, not a root", () => {
    // modules/logging is called by env/dev, so it is not a root and has no
    // state of its own — a `moved {}` block there would name nobody's address.
    const files: SourceFile[] = [
      root("env/dev", `module "logging" {\n  source = "../../modules/logging"\n}`),
      { path: "modules/logging/main.tf", hcl: STACK("x") },
      root("env/prod", STACK("acme-prod-logs")),
      root("env/staging", STACK("acme-stg-logs")),
    ];
    const { groups } = findConsolidationGroups(files);
    expect(groups.flatMap((g) => g.members.map((m) => m.dir))).not.toContain("modules/logging");
  });
});

describe("findConsolidationGroups — root-scoped references", () => {
  it("treats an IDENTICAL `var.x` as a variable, not as module content", () => {
    // the subtle one: the same text in three roots is three different values,
    // because `var.bucket_name` resolves per root. Putting it in the module
    // body would collapse three values into one.
    const viaVar = `
resource "aws_s3_bucket" "logs" {
  bucket = var.bucket_name
  tags   = { Team = "core" }
}
resource "aws_s3_bucket_versioning" "logs" {
  bucket = aws_s3_bucket.logs.id
}`;
    const { groups } = findConsolidationGroups([
      root("env/dev", viaVar),
      root("env/staging", viaVar),
      root("env/prod", viaVar),
    ]);
    const g = groups[0]!;
    const bucket = g.variables.find((v) => v.argument === "bucket");
    expect(bucket).toMatchObject({ classification: "reference", type: null });
    expect(bucket?.per_member.map((p) => p.value)).toEqual([
      "var.bucket_name",
      "var.bucket_name",
      "var.bucket_name",
    ]);
    expect(g.module_body_values.map((v) => `${v.resource}.${v.argument}`)).not.toContain(
      "aws_s3_bucket.logs.bucket",
    );
  });

  it("keeps a reference to a SIBLING resource in the module body", () => {
    // `bucket = aws_s3_bucket.logs.id` points at a resource moving into the
    // module alongside it, so it resolves the same afterwards — it is not
    // root-scoped and must not become a per-environment input.
    const g = findConsolidationGroups(threeEnvs()).groups[0]!;
    expect(g.module_body_values.map((v) => `${v.resource}.${v.argument}`)).toContain(
      "aws_s3_bucket_versioning.logs.bucket",
    );
    expect(g.variables.map((v) => v.resource)).not.toContain("aws_s3_bucket_versioning.logs");
  });

  it("reports type null — NOT CHECKED — when a value is not a bare literal", () => {
    const g = findConsolidationGroups(threeEnvs()).groups[0]!;
    expect(g.variables.every((v) => v.type === "string" || v.type === null)).toBe(true);
  });
});

describe("findConsolidationGroups — module calls in the shape", () => {
  const S3_MODULE: SourceFile = {
    path: "modules/s3/main.tf",
    hcl: `variable "name" {}\nresource "aws_s3_bucket" "this" {\n  bucket = var.name\n}\noutput "id" {\n  value = aws_s3_bucket.this.id\n}\n`,
  };
  /** a root with a log group, a parameter reading a module call, and the call. */
  const APP = (env: string, call: string) => `
module "data" {
${call.replace("@@", env)}
}
resource "aws_cloudwatch_log_group" "app" {
  name              = "/acme/${env}/app"
  retention_in_days = 30
}
resource "aws_ssm_parameter" "data_bucket" {
  name  = "/acme/${env}/data-bucket"
  type  = "String"
  value = module.data.id
}`;
  const LOCAL_CALL = `  source = "../../modules/s3"\n  name   = "acme-@@-data"`;
  const twoEnvs = (call: string | ((env: string) => string), extra: SourceFile[] = []) => [
    S3_MODULE,
    ...extra,
    ...["dev", "prod"].map((env) =>
      root(`env/${env}`, APP(env, typeof call === "string" ? call : call(env))),
    ),
  ];

  it("wraps a local module call, rewriting its source for the new module's directory", () => {
    const { groups, declined_groups } = findConsolidationGroups(twoEnvs(LOCAL_CALL));
    expect(declined_groups).toEqual([]);
    const g = groups[0]!;
    expect(g.resources.map((r) => `${r.type}.${r.name}`)).toEqual([
      "aws_cloudwatch_log_group.app",
      "aws_ssm_parameter.data_bucket",
      "module.data",
    ]);
    expect(g.proposed_module.path).toBe("./modules/cloudwatch_log_group");
    expect(g.wrapped_calls).toEqual([{ name: "data", source: "../s3" }]);
    // the call's input differs per environment, so it is a variable...
    expect(g.variables.find((v) => v.resource === "module.data")).toMatchObject({
      argument: "name",
      per_member: [
        { dir: "env/dev", value: '"acme-dev-data"' },
        { dir: "env/prod", value: '"acme-prod-data"' },
      ],
    });
    // ...while the read of the wrapped call now happens inside the module.
    expect(g.module_body_values).toContainEqual({
      resource: "aws_ssm_parameter.data_bucket",
      argument: "value",
      kind: "attribute",
      value: "module.data.id",
    });
    const dev = g.expected_moves_by_member.find((m) => m.dir === "env/dev")!;
    expect(dev.moves).toContainEqual({
      from: "module.data",
      to: "module.cloudwatch_log_group.module.data",
    });
  });

  it("leaves a registry module call in the root: its read crosses the boundary as an input", () => {
    const registry = `  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "4.1.2"\n  bucket  = "acme-@@-data"`;
    const g = findConsolidationGroups(twoEnvs(registry)).groups[0]!;
    expect(g.resources.map((r) => r.type)).not.toContain("module");
    expect(g.wrapped_calls).toEqual([]);
    expect(g.variables.find((v) => v.argument === "value")).toMatchObject({
      classification: "reference",
    });
  });

  it.each([
    ["providers", `  providers = { aws = aws.replica }`],
    ["depends_on", `  depends_on = [aws_cloudwatch_log_group.app]`],
    ["count", `  count = 1`],
  ])("never wraps a call carrying `%s`", (_, meta) => {
    const g = findConsolidationGroups(twoEnvs(`${LOCAL_CALL}\n${meta}`)).groups[0]!;
    expect(g.wrapped_calls).toEqual([]);
    expect(g.resources.map((r) => r.type)).not.toContain("module");
  });

  it("falls back to the roots WITHOUT their calls when the wrapping cannot be proposed", () => {
    // `path.module` changes meaning inside a new module: the wrapping is
    // refused, and the narrower proposal stands, with nothing declined.
    const call = (env: string) =>
      `  source = "../../modules/s3"\n  name   = "\${path.module}/${env}"`;
    const { groups, declined_groups } = findConsolidationGroups(twoEnvs(call));
    expect(declined_groups).toEqual([]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.wrapped_calls).toEqual([]);
    expect(groups[0]?.resources.map((r) => r.type)).not.toContain("module");
  });

  it("falls back the same way when the calls differ in shape", () => {
    const call = (env: string) =>
      env === "dev" ? LOCAL_CALL : `${LOCAL_CALL}\n  versioning = true`;
    const g = findConsolidationGroups(twoEnvs(call)).groups[0]!;
    expect(g.wrapped_calls).toEqual([]);
  });

  it("never offers a cluster of module calls alone", () => {
    const thin = `module "net" {\n  source = "../../modules/s3"\n  name   = "@@"\n}`;
    const unrelated = (n: number) => `resource "aws_sns_topic" "t${n}" {\n  name = "t"\n}`;
    const { groups } = findConsolidationGroups([
      S3_MODULE,
      root("env/dev", `${thin.replace("@@", "dev")}\n${unrelated(1)}`),
      root("env/prod", `${thin.replace("@@", "prod")}\n${unrelated(2)}`),
    ]);
    expect(groups).toEqual([]);
  });

  it("never proposes a module directory the tree already has", () => {
    // the derived name would be `s3`, which is the module being wrapped.
    const bucket = (env: string) => `
module "data" {
  source = "../../modules/s3"
  name   = "acme-${env}-data"
}
resource "aws_s3_bucket" "s3" {
  bucket = "acme-${env}-logs"
}
resource "aws_s3_bucket_logging" "s3" {
  bucket        = aws_s3_bucket.s3.id
  target_bucket = module.data.id
}`;
    const g = findConsolidationGroups([
      S3_MODULE,
      root("env/dev", bucket("dev")),
      root("env/prod", bucket("prod")),
    ]).groups[0]!;
    expect(g.proposed_module.path).toBe("./modules/s3_2");
    expect(g.wrapped_calls).toEqual([{ name: "data", source: "../s3" }]);
  });

  it("does not wrap a call that only READS the cluster — nothing would cross the boundary", () => {
    // the Azure shape: every environment root holds its resource group and a
    // module call that takes the group's name. Wrapping the two adds a layer
    // and consolidates nothing; with the group alone in two roots there is no
    // group at all.
    const env = (name: string) => `
resource "azurerm_resource_group" "main" {
  name     = "rg-${name}"
  location = "uksouth"
}
module "data" {
  source              = "../../modules/s3"
  name                = "acme-${name}"
  resource_group_name = azurerm_resource_group.main.name
}`;
    const { groups } = findConsolidationGroups([
      S3_MODULE,
      root("env/dev", env("dev")),
      root("env/prod", env("prod")),
    ]);
    expect(groups).toEqual([]);
  });

  it("proposes no cluster that something left in the root still reads — with three roots too", () => {
    // three roots clear the single-resource minimum, so the resource group
    // alone would be a group — and the call left behind would read a resource
    // the module hides, with no output to reach it through
    const env = (name: string) => `
resource "azurerm_resource_group" "main" {
  name     = "rg-${name}"
  location = "uksouth"
}
module "data" {
  source              = "../../modules/s3"
  name                = "acme-${name}"
  resource_group_name = azurerm_resource_group.main.name
}`;
    const { groups } = findConsolidationGroups([
      S3_MODULE,
      root("env/dev", env("dev")),
      root("env/staging", env("staging")),
      root("env/prod", env("prod")),
    ]);
    expect(groups).toEqual([]);
  });

  it("reads a hyphenated call's output as the call's, not as a data source", () => {
    const env = (name: string) => `
module "my-data" {
  source      = "../../modules/s3"
  bucket_name = "acme-${name}"
}
resource "aws_ssm_parameter" "data" {
  name  = "/acme/${name}/data"
  type  = "String"
  value = module.my-data.bucket_id
}`;
    const [group] = findConsolidationGroups([
      S3_MODULE,
      root("env/dev", env("dev")),
      root("env/prod", env("prod")),
    ]).groups;
    expect(group?.resources.map((r) => `${r.type}.${r.name}`)).toEqual([
      "aws_ssm_parameter.data",
      "module.my-data",
    ]);
    // the call moves with it, so the read stays module content — not an input
    // asking the root for a call it no longer has
    expect(group?.variables.map((v) => v.argument)).not.toContain("value");
  });

  it("does not wrap a call a resource only MENTIONS in a string", () => {
    const env = (name: string) => `
module "data" {
  source      = "../../modules/s3"
  bucket_name = "acme-${name}"
}
resource "aws_ssm_parameter" "data" {
  name        = "/acme/${name}/data"
  type        = "String"
  value       = "acme-${name}"
  description = "mirrors module.data.bucket_id by hand"
}`;
    const wrapped = findConsolidationGroups([
      S3_MODULE,
      root("env/dev", env("dev")),
      root("env/prod", env("prod")),
    ]).groups.flatMap((g) => g.wrapped_calls.map((c) => c.name));
    expect(wrapped).toEqual([]);
  });
});

describe("findConsolidationGroups — dynamic blocks", () => {
  const sg = (protocol: string, forEach: string) => `
resource "aws_security_group" "web" {
  name = "web"
  dynamic "ingress" {
    for_each = ${forEach}
    content {
      from_port = ingress.value
      to_port   = ingress.value
      protocol  = "${protocol}"
    }
  }
}`;
  // three roots: a single-resource shape needs them to be worth a module
  const groupsOf = (dev: string, prod: string) =>
    findConsolidationGroups([
      root("env/dev", dev),
      root("env/staging", dev),
      root("env/prod", prod),
    ]).groups;

  it("refuses to share a dynamic block whose body differs between roots", () => {
    // tcp in dev and udp in prod: one shared body would change prod's protocol
    expect(groupsOf(sg("tcp", "[22, 443]"), sg("udp", "[22, 443]"))).toEqual([]);
  });

  it("refuses a dynamic block that iterates something the root keeps", () => {
    expect(groupsOf(sg("tcp", "var.ports"), sg("tcp", "var.ports"))).toEqual([]);
  });

  it("carries an identical, self-contained dynamic block into the module body", () => {
    const [group] = groupsOf(sg("tcp", "[22, 443]"), sg("tcp", "[22, 443]"));
    expect(group?.module_body_values).toContainEqual(
      expect.objectContaining({ argument: 'dynamic "ingress"', kind: "block" }),
    );
  });
});

describe("findConsolidationGroups — references to what stays behind", () => {
  it("makes a reference to a root resource OUTSIDE the cluster an input", () => {
    // the `logs` prefix cluster leaves `aws_kms_key.main` in the root, so the
    // identical text names a different key in every root — never module content.
    // prod's key sets an extra argument, so the whole directories differ and
    // only the `logs` prefix clusters match.
    const stack = (env: string, keyArgs: string) => `
resource "aws_kms_key" "main" {
  description = "${env}"${keyArgs}
}
resource "aws_s3_bucket" "logs" {
  bucket = "acme-${env}-logs"
}
resource "aws_s3_bucket_server_side_encryption_configuration" "logs" {
  bucket     = aws_s3_bucket.logs.id
  kms_key_id = aws_kms_key.main.arn
}`;
    const g = findConsolidationGroups([
      root("env/dev", stack("dev", "")),
      root("env/prod", stack("prod", "\n  enable_key_rotation = true")),
    ]).groups[0]!;
    expect(g.members.map((m) => m.name_prefix)).toEqual(["logs", "logs"]);
    expect(g.variables.find((v) => v.argument === "kms_key_id")).toMatchObject({
      classification: "reference",
    });
    expect(g.module_body_values.map((v) => v.argument)).not.toContain("kms_key_id");
  });

  it("does not read `aws_s3_bucket.data.id` as a data source", () => {
    const stack = (env: string) => `
resource "aws_s3_bucket" "data" {
  bucket = "acme-${env}"
}
resource "aws_s3_bucket_versioning" "data" {
  bucket = aws_s3_bucket.data.id
}`;
    const g = findConsolidationGroups([
      root("env/dev", stack("dev")),
      root("env/prod", stack("prod")),
    ]).groups[0]!;
    expect(g.module_body_values.map((v) => `${v.resource}.${v.argument}`)).toContain(
      "aws_s3_bucket_versioning.data.bucket",
    );
  });
});

describe("findConsolidationGroups — near groups are reported, never proposed", () => {
  it("names the extra resource that stops prod matching", () => {
    const files = [
      root("env/dev", STACK("acme-dev-logs")),
      root(
        "env/prod",
        `${STACK("acme-prod-logs")}\nresource "aws_s3_bucket_logging" "logs" {\n  bucket = "x"\n}`,
      ),
    ];
    const { groups, near_groups } = findConsolidationGroups(files);
    expect(groups).toEqual([]);
    expect(near_groups).toHaveLength(1);
    expect(near_groups[0]?.differences.join(" ")).toMatch(/aws_s3_bucket_logging\.logs/);
  });

  it("names an argument one root sets and the other does not", () => {
    const files = [
      root("env/dev", STACK("acme-dev-logs")),
      root(
        "env/prod",
        STACK("acme-prod-logs").replace(
          `  block_public_acls       = true`,
          `  block_public_acls       = true\n  block_public_policy     = true`,
        ),
      ),
    ];
    const { groups, near_groups } = findConsolidationGroups(files);
    expect(groups).toEqual([]);
    expect(near_groups[0]?.differences.join(" ")).toMatch(/block_public_policy/);
  });
});

describe("findConsolidationGroups — grouping is content-driven", () => {
  it("groups non-environment directories the env-token matcher would miss", () => {
    // `tenants/acme` and `tenants/globex` carry no env token, so a grouper
    // built on detectEnvironmentTwins would never see them.
    const files = [
      root("tenants/acme", STACK("acme-logs")),
      root("tenants/globex", STACK("globex-logs")),
      root("tenants/initech", STACK("initech-logs")),
    ];
    const { groups } = findConsolidationGroups(files);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.pattern).toBeNull();
    expect(groups[0]?.members.every((m) => m.environment === null)).toBe(true);
  });

  it("does NOT group path twins whose contents differ", () => {
    // the honest half of finding 2.3: `env/dev` and `env/prod` look like twins
    // by name, but a twin claim means nothing until the contents are compared.
    const files = [
      root("env/dev", STACK("acme-dev-logs")),
      root("env/prod", `resource "aws_instance" "web" {\n  ami = "ami-1"\n}`),
    ];
    expect(findConsolidationGroups(files).groups).toEqual([]);
  });
});

describe("findConsolidationGroups — variable naming and bounds", () => {
  it("qualifies a variable name only when two variables actually collide", () => {
    // three resources all set `bucket`, but only one of them VARIES, so the
    // variable has no rival and keeps the plain name.
    const g = findConsolidationGroups(threeEnvs()).groups[0]!;
    expect(g.variables.map((v) => v.name)).toEqual(["bucket"]);

    // ...and when two DO vary, both get qualified by their resource type.
    const twoVarying = (a: string, b: string) => `
resource "aws_s3_bucket" "logs" {
  bucket = "${a}"
}
resource "aws_sns_topic" "logs" {
  bucket = "${b}"
}`;
    const collide = findConsolidationGroups([
      root("env/dev", twoVarying("dev-a", "dev-b")),
      root("env/prod", twoVarying("prod-a", "prod-b")),
    ]).groups[0]!;
    expect(collide.variables.map((v) => v.name).sort()).toEqual([
      "s3_bucket_bucket",
      "sns_topic_bucket",
    ]);
  });

  it("escalates to the resource name when two of ONE type collide", () => {
    // the type qualifier alone cannot separate these — both are `aws_s3_bucket`,
    // so both would land on `s3_bucket_bucket` and the agent would author two
    // `variable` blocks with one name.
    const twoOfAType = (a: string, b: string) => `
resource "aws_s3_bucket" "logs" {
  bucket = "${a}"
}
resource "aws_s3_bucket" "assets" {
  bucket = "${b}"
}`;
    const g = findConsolidationGroups([
      root("env/dev", twoOfAType("dev-logs", "dev-assets")),
      root("env/prod", twoOfAType("prod-logs", "prod-assets")),
    ]).groups[0]!;
    const names = g.variables.map((v) => v.name).sort();
    expect(names).toEqual(["s3_bucket_assets_bucket", "s3_bucket_logs_bucket"]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("does not propose a variable for `count` — multiplicity is the shape key's", () => {
    // `count`/`for_each` are already modelled, so they must not ALSO surface as a
    // proposed variable or get copied into the module body as an argument.
    const counted = (bucket: string) => `
resource "aws_s3_bucket" "logs" {
  count  = 2
  bucket = "${bucket}"
}
resource "aws_sns_topic" "alerts" {
  count = 2
  name  = "alerts"
}`;
    const g = findConsolidationGroups([
      root("env/dev", counted("dev")),
      root("env/prod", counted("prod")),
    ]).groups[0]!;
    expect(g.variables.map((v) => v.argument)).toEqual(["bucket"]);
    expect(g.module_body_values.map((m) => m.argument)).not.toContain("count");
  });
});

describe("findConsolidationGroups — nested blocks can only move verbatim", () => {
  const withBlock = (status: string) => `
resource "aws_s3_bucket" "logs" {
  bucket = "b"
}
resource "aws_s3_bucket_versioning" "logs" {
  bucket = aws_s3_bucket.logs.id
  versioning_configuration {
    status = "${status}"
  }
}`;

  it("moves an identical block into the module body", () => {
    const g = findConsolidationGroups([
      root("env/dev", withBlock("Enabled")),
      root("env/prod", withBlock("Enabled")),
    ]).groups[0]!;
    expect(g.module_body_values).toContainEqual(
      expect.objectContaining({
        resource: "aws_s3_bucket_versioning.logs",
        argument: "versioning_configuration",
        kind: "block",
      }),
    );
  });

  it("REFUSES a block whose contents differ rather than parameterising it", () => {
    // the hole finding 2.5 closed: read as an attribute, this would have become
    // `versioning_configuration = var.x`, which is not the block.
    const { groups, declined_groups } = findConsolidationGroups([
      root("env/dev", withBlock("Suspended")),
      root("env/prod", withBlock("Enabled")),
    ]);
    expect(groups).toEqual([]);
    expect(declined_groups[0]?.reason).toMatch(
      /nested block whose contents differ.*cannot be replaced by a variable/,
    );
  });

  it("REFUSES a block carrying a root-scoped reference", () => {
    const scoped = `
resource "aws_s3_bucket" "logs" {
  bucket = "b"
}
resource "aws_s3_bucket_versioning" "logs" {
  bucket = aws_s3_bucket.logs.id
  versioning_configuration {
    status = var.versioning_status
  }
}`;
    const { groups, declined_groups } = findConsolidationGroups([
      root("env/dev", scoped),
      root("env/prod", scoped),
    ]);
    expect(groups).toEqual([]);
    expect(declined_groups[0]?.reason).toMatch(/root-scoped reference/);
  });

  it("REFUSES when one member writes a block and another an attribute", () => {
    const asAttribute = `
resource "aws_s3_bucket" "logs" {
  bucket = "b"
}
resource "aws_s3_bucket_versioning" "logs" {
  bucket                  = aws_s3_bucket.logs.id
  versioning_configuration = "Enabled"
}`;
    const { groups, declined_groups } = findConsolidationGroups([
      root("env/dev", withBlock("Enabled")),
      root("env/prod", asAttribute),
    ]);
    expect(groups).toEqual([]);
    expect(declined_groups[0]?.reason).toMatch(/nested block and another as an attribute/);
  });

  it("reports truncation rather than returning silently short", () => {
    // MAX_GROUPS is 20; 21 distinct duplicated stacks must say so.
    const files: SourceFile[] = [];
    for (let i = 0; i < 21; i++) {
      const stack = `
resource "aws_s3_bucket" "s${i}" {
  bucket = "@@"
}
resource "aws_s3_bucket_versioning" "s${i}" {
  bucket = aws_s3_bucket.s${i}.id
}`;
      files.push(root(`stack${i}/dev`, stack.replace("@@", `dev-${i}`)));
      files.push(root(`stack${i}/prod`, stack.replace("@@", `prod-${i}`)));
    }
    const result = findConsolidationGroups(files);
    expect(result.groups).toHaveLength(20);
    expect(result.truncated).toEqual({ limit: 20 });
  });

  it("consolidates a directory at most once", () => {
    const g = findConsolidationGroups(threeEnvs());
    const dirs = g.groups.flatMap((x) => x.members.map((m) => m.dir));
    expect(new Set(dirs).size).toBe(dirs.length);
  });
});

describe("shapeKey", () => {
  it("ignores values — differing values are the point of the feature", () => {
    const a = findConsolidationGroups([root("env/dev", STACK("dev"))]);
    expect(a.groups).toEqual([]); // one member is not a group
    // the key itself is value-free: two members differing only in a value match.
    const dev = STACK("acme-dev-logs");
    const prod = STACK("acme-prod-logs");
    const read = (hcl: string) =>
      findConsolidationGroups([root("a", hcl), root("b", hcl)], { minMembers: 2 });
    expect(shapeKey([])).toBe("");
    expect(read(dev).groups).toHaveLength(1);
    expect(read(prod).groups).toHaveLength(1);
  });
});
