import { describe, expect, it } from "vitest";
import type { MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import {
  type SubstitutionResult,
  verifyParameterSubstitution,
} from "#app/mcp/terraform/refactor/substitution";
import type { SourceFile } from "#app/mcp/terraform/tree";

const EVALUATING = "the value cannot be established without evaluating it";
const ONE_SIDED = "set on one side only, and the provider's default is not known here";
const DYNAMIC = "a `dynamic` block whose `for_each` is not a literal collection once followed";
const REPETITION =
  "it reads the resource's repetition, which could not be shown to be the same collection on both sides";
const UNREADABLE =
  "the resource could not be read on one side — its module source did not resolve (a " +
  "registry module, or a git module nothing fetched), or the block itself was not found there";

interface Relocation {
  /** the resource's body in the root, before. */
  before: string;
  /** its body inside `module.m`, after. */
  after: string;
  /** the lines of the root's `module "m"` call, after. */
  inputs?: string;
  /** HCL beside the resource before, and beside the call after. */
  rootHcl?: string;
  /** HCL beside the moved resource inside the module. */
  moduleHcl?: string;
  /** files present in both trees. */
  shared?: SourceFile[];
  resource?: string;
  source?: string;
  moves?: MovedBlock[];
}

/** one resource relocated from the root into `module.m` (`./m`). */
function relocate({
  before,
  after,
  inputs = "",
  rootHcl = "",
  moduleHcl = "",
  shared = [],
  resource = "aws_instance.web",
  source = "./m",
  moves,
}: Relocation): SubstitutionResult {
  const [type, name] = resource.split(".");
  const block = (body: string) => `resource "${type}" "${name}" {\n${body}\n}\n`;
  return verifyParameterSubstitution(
    [...shared, { path: "main.tf", hcl: `${rootHcl}\n${block(before)}` }],
    [
      ...shared,
      { path: "main.tf", hcl: `${rootHcl}\nmodule "m" {\n  source = "${source}"\n${inputs}\n}\n` },
      { path: "m/main.tf", hcl: `${moduleHcl}\n${block(after)}` },
    ],
    moves ?? [{ from: resource, to: `module.m.${resource}` }],
  );
}

function row(result: SubstitutionResult, argument: string) {
  const found = result.value_substitutions?.find((s) => s.argument === argument);
  expect(found, argument).toBeDefined();
  return found;
}

describe("verifyParameterSubstitution — following a value", () => {
  it("follows a list element and an object field to what the call passes", () => {
    const result = relocate({
      before: `
  ami           = "ami-123"
  instance_type = "t3.micro"
  subnet_id     = "subnet-a"
  key_name      = "deployer"
  monitoring    = true`,
      after: `
  ami           = var.amis[0]
  instance_type = var.sizing.type
  subnet_id     = var.subnets[1]
  key_name      = var.keys[5]
  monitoring    = var.sizing.monitoring`,
      inputs: `
  amis    = ["ami-123", "ami-456"]
  subnets = ["subnet-a", "subnet-b"]
  keys    = ["deployer"]
  sizing  = { type = "t3.micro" }`,
    });
    expect(row(result, "ami")).toMatchObject({ match: true, after_resolved: '"ami-123"' });
    expect(row(result, "instance_type")).toMatchObject({
      match: true,
      after_resolved: '"t3.micro"',
    });
    expect(row(result, "subnet_id")).toMatchObject({ match: false, after_resolved: '"subnet-b"' });
    expect(row(result, "key_name")).toMatchObject({
      match: null,
      after_resolved: null,
      not_checked: "index 5 is out of range",
    });
    expect(row(result, "monitoring")).toMatchObject({
      match: null,
      not_checked: "the field `monitoring` is not set",
    });
  });

  it("keeps a root variable's path as its identity, and tells two of them apart", () => {
    const result = relocate({
      before: `
  subnet_id              = var.network.subnet_id
  ami                    = var.amis[0]
  key_name               = var.network.key_name
  ebs_optimized          = var.optimized
  vpc_security_group_ids = ["sg-1"]`,
      after: `
  subnet_id              = var.subnet_id
  ami                    = var.ami
  key_name               = var.key_name
  ebs_optimized          = var.ebs_optimized
  vpc_security_group_ids = [var.sg]`,
      inputs: `
  subnet_id              = var.network.subnet_id
  ami                    = var.amis[0]
  key_name               = var.network.ssh_key
  ebs_optimized          = var.optimised
  sg                     = var.sg_id`,
    });
    expect(row(result, "subnet_id")).toMatchObject({
      match: true,
      after_resolved: "var.network.subnet_id",
    });
    expect(row(result, "ami")).toMatchObject({ match: true, after_resolved: "var.amis[0]" });
    // an element that cannot be compared leaves its list unsettled too
    for (const argument of ["key_name", "ebs_optimized", "vpc_security_group_ids"]) {
      expect(row(result, argument)).toMatchObject({
        match: null,
        after_resolved: null,
        not_checked: EVALUATING,
      });
    }
  });

  it("follows a local to its definition, and through a field of it", () => {
    const result = relocate({
      before: `
  instance_type = "t3.micro"
  tags          = { Team = "platform" }
  user_data     = "boot"`,
      after: `
  instance_type = local.size
  tags          = local.defaults.tags
  user_data     = local.boot_script`,
      moduleHcl: `locals {\n  size     = "t3.micro"\n  defaults = { tags = { Team = "platform" } }\n}`,
    });
    expect(row(result, "instance_type")).toMatchObject({
      match: true,
      after_resolved: '"t3.micro"',
    });
    expect(row(result, "tags")).toMatchObject({
      match: true,
      after_resolved: '{ Team = "platform" }',
    });
    expect(row(result, "user_data")).toMatchObject({
      match: null,
      not_checked: "`local.boot_script` is not defined here",
    });
  });

  it("stops at a reference cycle rather than following it forever", () => {
    const result = relocate({
      before: `instance_type = "t3.micro"`,
      after: `instance_type = local.a`,
      moduleHcl: `locals {\n  a = local.b\n  b = local.a\n}`,
    });
    expect(row(result, "instance_type")).toMatchObject({
      match: null,
      not_checked: "the reference chain is too deep to follow",
    });
  });

  it("follows a module output to the resource or literal it returns", () => {
    const before: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `
resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
}

resource "aws_security_group" "web" {
  name   = "web"
  vpc_id = aws_vpc.main.id
}
`,
      },
    ];
    const after: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `
module "network" {
  source = "./network"
}

module "web" {
  source = "./web"
  vpc_id = module.network.vpc_id
  name   = module.network.name
}
`,
      },
      {
        path: "network/main.tf",
        hcl: `
resource "aws_vpc" "this" {
  cidr_block = "10.0.0.0/16"
}

output "vpc_id" {
  value = aws_vpc.this.id
}

output "name" {
  value = "web"
}
`,
      },
      {
        path: "web/main.tf",
        hcl: `
variable "vpc_id" {}
variable "name" {}

resource "aws_security_group" "this" {
  name   = var.name
  vpc_id = var.vpc_id
}
`,
      },
    ];
    const result = verifyParameterSubstitution(before, after, [
      { from: "aws_vpc.main", to: "module.network.aws_vpc.this" },
      { from: "aws_security_group.web", to: "module.web.aws_security_group.this" },
    ]);
    expect(result.value_mismatches).toEqual([]);
    expect(
      result.value_substitutions
        ?.filter((s) => s.resource === "aws_security_group.web")
        .map((s) => [s.argument, s.match, s.after_resolved]),
    ).toEqual([
      ["name", true, '"web"'],
      ["vpc_id", true, "aws_vpc.this.id"],
    ]);
  });

  it("keeps a reference into a module it cannot read as that reference", () => {
    // a registry call, a local module without that output, a local source with
    // no files in the tree, and a call the tree no longer declares at all
    const result = relocate({
      rootHcl: `
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.1.0"
}

module "dns" {
  source  = "terraform-aws-modules/route53/aws"
  version = "3.1.0"
}

module "labels" {
  source = "./labels"
}

module "vendored" {
  source = "./vendored"
}`,
      shared: [{ path: "labels/main.tf", hcl: `output "name" {\n  value = "web"\n}` }],
      before: `
  subnet_id         = module.vpc.private_subnets[0]
  instance_type     = module.labels.size
  key_name          = module.vendored.key_name
  ami               = module.retired.ami_id
  availability_zone = module.vpc.azs[0]`,
      after: `
  subnet_id         = var.subnet_id
  instance_type     = var.instance_type
  key_name          = var.key_name
  ami               = var.ami
  availability_zone = var.availability_zone`,
      inputs: `
  subnet_id         = module.vpc.private_subnets[0]
  instance_type     = module.labels.size
  key_name          = module.vendored.key_name
  ami               = module.retired.ami_id
  availability_zone = module.dns.azs[0]`,
    });
    expect(result.value_substitutions?.map((s) => [s.argument, s.match, s.after_resolved])).toEqual(
      [
        ["ami", true, "module.retired.ami_id"],
        ["availability_zone", null, null],
        ["instance_type", true, "module.labels.size"],
        ["key_name", true, "module.vendored.key_name"],
        ["subnet_id", true, "module.vpc.private_subnets[0]"],
      ],
    );
  });

  it("names a reference to another resource by that resource, index included", () => {
    const result = relocate({
      rootHcl: `
resource "aws_subnet" "private" {
  count      = 2
  cidr_block = "10.0.\${count.index}.0/24"
}

resource "aws_iam_instance_profile" "web" {
  name = "web"
}

resource "aws_iam_instance_profile" "batch" {
  name = "batch"
}`,
      before: `
  availability_zone    = aws_subnet.private[0].availability_zone
  subnet_id            = aws_subnet.private[0].id
  iam_instance_profile = aws_iam_instance_profile.web.name`,
      after: `
  availability_zone    = var.availability_zone
  subnet_id            = var.subnet_id
  iam_instance_profile = var.profile`,
      inputs: `
  availability_zone = aws_subnet.private[0].availability_zone
  subnet_id         = aws_subnet.private[1].id
  profile           = aws_iam_instance_profile.batch.name`,
    });
    expect(row(result, "availability_zone")).toMatchObject({
      match: true,
      after_resolved: "aws_subnet.private[0].availability_zone",
    });
    for (const argument of ["subnet_id", "iam_instance_profile"]) {
      expect(row(result, argument)).toMatchObject({ match: null, not_checked: EVALUATING });
    }
  });

  it("resolves a value written at an intermediate call in that call's own module", () => {
    // `aws_s3_bucket.data.id` is written inside `module.platform.module.storage`,
    // two hops down: it names that module's bucket, wherever the policy sits
    const before: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `
resource "aws_s3_bucket" "data" {
  bucket = "acme-data"
}

resource "aws_s3_bucket_policy" "data" {
  bucket = aws_s3_bucket.data.id
}
`,
      },
    ];
    const after: SourceFile[] = [
      { path: "main.tf", hcl: `module "platform" {\n  source = "./platform"\n}` },
      { path: "platform/main.tf", hcl: `module "storage" {\n  source = "../storage"\n}` },
      {
        path: "storage/main.tf",
        hcl: `
resource "aws_s3_bucket" "data" {
  bucket = "acme-data"
}

module "policy" {
  source = "../policy"
  bucket = aws_s3_bucket.data.id
}
`,
      },
      {
        path: "policy/main.tf",
        hcl: `
variable "bucket" {}

resource "aws_s3_bucket_policy" "this" {
  bucket = var.bucket
}
`,
      },
    ];
    const result = verifyParameterSubstitution(before, after, [
      { from: "aws_s3_bucket.data", to: "module.platform.module.storage.aws_s3_bucket.data" },
      {
        from: "aws_s3_bucket_policy.data",
        to: "module.platform.module.storage.module.policy.aws_s3_bucket_policy.this",
      },
    ]);
    expect(
      result.value_substitutions?.find(
        (s) => s.resource === "aws_s3_bucket_policy.data" && s.argument === "bucket",
      ),
    ).toMatchObject({ match: true, after_resolved: "aws_s3_bucket.data.id" });
  });

  it("scopes path.module to its directory, and path.root to none", () => {
    const policy = (name: string) => `
resource "aws_iam_policy" "${name}" {
  policy      = file("\${path.module}/policy.json")
  description = "\${path.root}/deploy"
}
`;
    const before: SourceFile[] = [{ path: "main.tf", hcl: policy("deploy") }];
    const moved = verifyParameterSubstitution(
      before,
      [
        { path: "main.tf", hcl: `module "iam" {\n  source = "./iam"\n}` },
        { path: "iam/main.tf", hcl: policy("deploy") },
      ],
      [{ from: "aws_iam_policy.deploy", to: "module.iam.aws_iam_policy.deploy" }],
    );
    expect(row(moved, "policy")).toMatchObject({ match: null, not_checked: EVALUATING });
    expect(row(moved, "description")).toMatchObject({ match: true });

    // renamed in the same directory, `path.module` is the same path
    const renamed = verifyParameterSubstitution(
      before,
      [{ path: "main.tf", hcl: policy("ci") }],
      [{ from: "aws_iam_policy.deploy", to: "aws_iam_policy.ci" }],
    );
    expect(row(renamed, "policy")).toMatchObject({ match: true });
  });

  it("follows a data source read through a local, and tells two documents apart", () => {
    const document = `
data "aws_iam_policy_document" "deploy" {
  statement {
    actions   = ["s3:PutObject"]
    resources = ["*"]
  }
}
`;
    const before: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `${document}
data "aws_ssm_parameter" "role" {
  name = "/deploy/role"
}

resource "aws_iam_policy" "deploy" {
  name        = data.aws_ssm_parameter.role.arn
  name_prefix = "deploy-"
  policy      = data.aws_iam_policy_document.deploy.json
  description = data.aws_iam_policy_document.deploy.json
}
`,
      },
    ];
    const after: SourceFile[] = [
      { path: "main.tf", hcl: `module "iam" {\n  source = "./iam"\n}` },
      {
        path: "iam/main.tf",
        hcl: `${document}
data "aws_secretsmanager_secret" "role" {
  name = "/deploy/role"
}

locals {
  document = data.aws_iam_policy_document.deploy
}

resource "aws_iam_policy" "deploy" {
  name        = data.aws_secretsmanager_secret.role.arn
  name_prefix = data.aws_caller_identity.current.account_id
  policy      = local.document.json
  description = data.aws_iam_policy_document.deploy.minified_json
}
`,
      },
    ];
    const result = verifyParameterSubstitution(before, after, [
      { from: "aws_iam_policy.deploy", to: "module.iam.aws_iam_policy.deploy" },
    ]);
    expect(row(result, "policy")).toMatchObject({
      match: true,
      after_resolved: "data.aws_iam_policy_document.deploy.json",
    });
    // the same body under another data source type, or another attribute of it
    for (const argument of ["name", "description"]) {
      expect(row(result, argument)).toMatchObject({
        match: null,
        after_resolved: null,
        not_checked: EVALUATING,
      });
    }
    expect(row(result, "name_prefix")).toMatchObject({
      match: null,
      not_checked: "`data.aws_caller_identity.current` is not declared here",
    });
  });
});

describe("verifyParameterSubstitution — code compared as code", () => {
  it("calls a function equal only over the same name, the same text and equal arguments", () => {
    const result = relocate({
      before: `
  instance_type          = lower("T3.MICRO")
  user_data              = format("%s-boot",   var.env)
  ami                    = lower("AMI-123")
  tags                   = merge(var.tags, { Name = "web" })
  vpc_security_group_ids = [for name in ["web", "ssh"] : lower(name)]`,
      after: `
  instance_type          = lower(var.size)
  user_data              = format("%s-boot", var.env)
  ami                    = upper(var.ami)
  tags                   = merge(var.tags, { Name = var.name })
  vpc_security_group_ids = [for name in ["web", "ssh"] : lower(name)]`,
      inputs: `
  size = "T3.MICRO"
  env  = var.env
  ami  = "AMI-123"
  tags = var.tags
  name = "api"`,
    });
    expect(result.value_mismatches).toEqual([]);
    expect(row(result, "instance_type")).toMatchObject({
      match: true,
      after_resolved: 'lower("T3.MICRO")',
    });
    // whitespace inside the code is not part of its meaning
    expect(row(result, "user_data")).toMatchObject({ match: true });
    expect(row(result, "vpc_security_group_ids")).toMatchObject({ match: true });
    for (const argument of ["ami", "tags"]) {
      expect(row(result, argument)).toMatchObject({
        match: null,
        after_resolved: null,
        not_checked: EVALUATING,
      });
    }
  });

  it("declines code that reads through a splat, even beside a value it can follow", () => {
    const result = relocate({
      before: `vpc_security_group_ids = concat(var.groups[*].id, [var.extra])`,
      after: `vpc_security_group_ids = concat(var.groups[*].id, [var.extra])`,
      inputs: `  groups = var.groups\n  extra  = var.extra`,
    });
    expect(row(result, "vpc_security_group_ids")).toMatchObject({
      match: null,
      not_checked:
        "the expression reads a value through a splat or an operator this check does not follow",
    });
  });

  it("folds a conditional only when its condition is a literal", () => {
    const result = relocate({
      before: `
  monitoring    = var.prod ? true : false
  instance_type = "t3.large"`,
      after: `
  monitoring    = var.prod ? true : false
  instance_type = var.prod ? "t3.large" : "t3.micro"`,
      inputs: `  prod = var.prod`,
    });
    expect(row(result, "monitoring")).toMatchObject({
      match: true,
      after_resolved: "var.prod ? true : false",
    });
    expect(row(result, "instance_type")).toMatchObject({
      match: null,
      after_resolved: null,
      not_checked: EVALUATING,
    });
  });

  it("reads a lone interpolation as its value, and a template over references as code", () => {
    const result = relocate({
      rootHcl: `resource "aws_iam_instance_profile" "web" {\n  name = "web"\n}`,
      before: `
  iam_instance_profile = aws_iam_instance_profile.web.name
  user_data            = "\${var.env}-boot"
  key_name             = "\${var.env}-key"`,
      after: `
  iam_instance_profile = "\${var.profile}"
  user_data            = "\${var.env}-boot"
  key_name             = "\${var.stage}-key"`,
      inputs: `
  profile = aws_iam_instance_profile.web.name
  env     = var.env
  stage   = var.stage`,
    });
    expect(row(result, "iam_instance_profile")).toMatchObject({
      match: true,
      after_resolved: "aws_iam_instance_profile.web.name",
    });
    // shown to a reviewer as the template it is, not `"var.env"-boot""`
    expect(row(result, "user_data")).toMatchObject({
      match: true,
      after_resolved: `"\${var.env}-boot"`,
    });
    expect(row(result, "key_name")).toMatchObject({ match: null, not_checked: EVALUATING });
  });

  it("does not read a template directive", () => {
    const directive = `user_data = "%{ if var.prod }prod%{ else }dev%{ endif }"`;
    const result = relocate({ before: directive, after: directive, inputs: "  prod = var.prod" });
    expect(row(result, "user_data")).toMatchObject({ match: null, not_checked: EVALUATING });
  });

  it("takes a field of computed code as code over that field", () => {
    const settings = `locals {\n  settings = merge(var.defaults, { key = "deployer" })\n}`;
    const result = relocate({
      rootHcl: settings,
      moduleHcl: settings,
      before: `
  instance_type = local.settings.size
  key_name      = local.settings.key`,
      after: `
  instance_type = local.settings.size
  key_name      = local.settings.ssh_key`,
      inputs: `  defaults = var.defaults`,
    });
    expect(row(result, "instance_type")).toMatchObject({ match: true });
    expect(row(result, "key_name")).toMatchObject({ match: null, not_checked: EVALUATING });
  });
});

describe("verifyParameterSubstitution — what counts as CHANGED", () => {
  const ARGS = {
    vpc_security_group_ids: ['["sg-1", "sg-2", "sg-3"]', '["sg-1", "sg-2"]'],
    secondary_private_ips: ['["10.0.0.5"]', '"10.0.0.5"'],
    subnet_id: ['"subnet-1"', '["subnet-1"]'],
    tags: ['{ Name = "web", Env = "dev" }', '{ Name = "web", Env = "prod" }'],
    volume_tags: ['{ Team = "platform" }', '{ Team = "platform", CostCentre = "42" }'],
    iam_instance_profile: ['"web"', '{ name = "web" }'],
    metadata_options: ['{ http_tokens = "required" }', '"required"'],
    key_name: ["null", '"deployer"'],
    placement_group: ['"pg-1"', "null"],
    cpu_core_count: ["2", '"2"'],
  };

  it("establishes a different length, a different type, a key or a literal changed", () => {
    const entries = Object.entries(ARGS);
    const result = relocate({
      before: entries.map(([name, [was]]) => `  ${name} = ${was}`).join("\n"),
      after: entries.map(([name]) => `  ${name} = var.${name}`).join("\n"),
      inputs: entries.map(([name, [, now]]) => `  ${name} = ${now}`).join("\n"),
    });
    expect(result.value_substitutions?.map((s) => [s.argument, s.match, s.after_resolved])).toEqual(
      [
        // `2` and `"2"` convert to one another: not established
        ["cpu_core_count", null, null],
        ["iam_instance_profile", false, '{ name = "web" }'],
        ["key_name", false, '"deployer"'],
        ["metadata_options", false, '"required"'],
        ["placement_group", false, "null"],
        ["secondary_private_ips", false, '"10.0.0.5"'],
        ["subnet_id", false, '["subnet-1"]'],
        ["tags", false, '{ Name = "web", Env = "prod" }'],
        ["volume_tags", false, '{ Team = "platform", CostCentre = "42" }'],
        ["vpc_security_group_ids", false, '["sg-1", "sg-2"]'],
      ],
    );
    expect(row(result, "cpu_core_count")?.not_checked).toBe(EVALUATING);
  });

  it("explains a value it could not read with that value's own reason", () => {
    const result = relocate({
      before: `
  ami                    = local.ami
  key_name               = "deployer"
  subnet_id              = "subnet-1"
  vpc_security_group_ids = ["sg-1"]`,
      after: `
  ami                    = "ami-123"
  key_name               = var.key_name
  subnet_id              = var.network.subnet_id
  vpc_security_group_ids = [var.sg, local.extra_sg]`,
      inputs: `  sg = "sg-1"`,
    });
    expect(row(result, "ami")?.not_checked).toBe("`local.ami` is not defined here");
    expect(row(result, "key_name")?.not_checked).toBe(
      "the module input `key_name` is not set at the call site and the module declares no default",
    );
    expect(row(result, "subnet_id")?.not_checked).toBe(
      "the module input `network` is not set at the call site and the module declares no default",
    );
    // a length that differs is established, whatever the unread element holds
    expect(row(result, "vpc_security_group_ids")).toMatchObject({
      match: false,
      after_resolved: '["sg-1", (not read)]',
    });
  });

  it("refuses a value whose brackets never close", () => {
    const result = relocate({
      before: `  vpc_security_group_ids = ["sg-1"`,
      after: `  vpc_security_group_ids = ["sg-1"]`,
    });
    expect(row(result, "vpc_security_group_ids")).toMatchObject({
      match: null,
      not_checked: "the value did not parse",
    });
  });

  it("shows a value spread over lines on one line", () => {
    const result = relocate({
      before: `
  vpc_security_group_ids = [
    "sg-1",
    "sg-2",
  ]`,
      after: `  vpc_security_group_ids = var.groups`,
      inputs: `  groups = ["sg-1", "sg-2"]`,
    });
    expect(row(result, "vpc_security_group_ids")).toMatchObject({
      match: true,
      before: '[ "sg-1", "sg-2", ]',
    });
  });

  it("compares every argument of a resource, `source` included — only a call's is its identity", () => {
    const result = relocate({
      resource: "aws_s3_object.index",
      before: `
  bucket = "site"
  key    = "index.html"
  source = "dist/index.html"`,
      after: `
  bucket = "site"
  key    = "index.html"
  source = var.file`,
      inputs: `  file = "dist/index.v2.html"`,
    });
    expect(result.value_mismatches.map((m) => [m.argument, m.after_resolved])).toEqual([
      ["source", '"dist/index.v2.html"'],
    ]);
    expect(result.opaque_module_changes).toEqual([]);
  });

  it("words a mismatch in the root module without naming a root", () => {
    const result = relocate({
      before: `  instance_type = "t3.micro"`,
      after: `  instance_type = "t3.large"`,
      // an empty root is the root module, like an absent one
      moves: [{ root: "", from: "aws_instance.web", to: "module.m.aws_instance.web" }],
    });
    expect(result.reasons).toEqual([
      'aws_instance.web.instance_type: the value CHANGED — was "t3.micro", the refactor resolves it ' +
        'to "t3.large". A refactor must keep every value; relocating a resource, each root\'s own ' +
        "value goes to its own call site, and a shared module's body changes every caller.",
    ]);
  });
});

describe("verifyParameterSubstitution — nested blocks", () => {
  it("lists only the blocks that differ, and a one-sided nested argument as NOT CHECKED", () => {
    const result = relocate({
      resource: "aws_security_group.web",
      before: `
  name = "web"

  ingress {
    from_port = 443
    to_port   = 443
    protocol  = "tcp"
  }

  ingress {
    from_port = 80
    to_port   = 80
    protocol  = "tcp"
  }`,
      after: `
  name = "web"

  ingress {
    from_port = 443
    to_port   = 443
    protocol  = "tcp"
  }

  ingress {
    from_port   = 8080
    to_port     = 80
    description = "alt"
  }`,
    });
    expect(result.value_substitutions?.filter((s) => s.argument.startsWith("ingress"))).toEqual([
      {
        root: ".",
        resource: "aws_security_group.web",
        argument: "ingress[1].description",
        before: "(not set)",
        after: '"alt"',
        after_resolved: null,
        match: null,
        not_checked: ONE_SIDED,
      },
      {
        root: ".",
        resource: "aws_security_group.web",
        argument: "ingress[1].from_port",
        before: "80",
        after: "8080",
        after_resolved: "8080",
        match: false,
        not_checked: null,
      },
      {
        root: ".",
        resource: "aws_security_group.web",
        argument: "ingress[1].protocol",
        before: '"tcp"',
        after: "(not set)",
        after_resolved: null,
        match: null,
        not_checked: ONE_SIDED,
      },
      {
        root: ".",
        resource: "aws_security_group.web",
        argument: "ingress[1].to_port",
        before: "80",
        after: "80",
        after_resolved: "80",
        match: true,
        not_checked: null,
      },
    ]);
  });

  it("orders arguments then block types by name, and counts a block type one side lacks", () => {
    const result = relocate({
      resource: "aws_security_group.web",
      before: `
  vpc_id = "vpc-1"
  name   = "web"

  ingress {
    from_port = 443
    to_port   = 443
  }

  egress {
    from_port = 0
    to_port   = 0
  }`,
      after: `
  vpc_id = "vpc-1"
  name   = "web"

  ingress {
    from_port = 443
    to_port   = 443
  }

  timeouts {
    delete = "15m"
  }`,
    });
    expect(result.value_substitutions?.map((s) => s.argument)).toEqual([
      "name",
      "vpc_id",
      "egress",
      "ingress[0].from_port",
      "ingress[0].to_port",
      "timeouts",
    ]);
    expect(result.value_mismatches.map((m) => [m.argument, m.before, m.after])).toEqual([
      ["egress", "1 block(s)", "0 block(s)"],
      ["timeouts", "0 block(s)", "1 block(s)"],
    ]);
  });
});

describe("verifyParameterSubstitution — dynamic blocks", () => {
  const sg = (body: string) => `
resource "aws_security_group" "web" {
  name = "web"
${body}
}
`;
  const ingress = (port: number, extra = "") => `
  ingress {
    from_port = ${port}
    to_port   = ${port}${extra}
  }`;
  const viaModule = (inputs: string, body: string): SourceFile[] => [
    { path: "main.tf", hcl: `module "sg" {\n  source = "./sg"\n${inputs}\n}` },
    { path: "sg/main.tf", hcl: sg(body) },
  ];
  const MOVE: MovedBlock[] = [
    { from: "aws_security_group.web", to: "module.sg.aws_security_group.web" },
  ];
  const ingressRows = (r: SubstitutionResult) =>
    r.value_substitutions?.filter((s) => s.argument.startsWith("ingress")) ?? [];

  it("iterates a map in key order, under the iterator's own name", () => {
    const before = [
      {
        path: "main.tf",
        hcl: sg(
          [
            ingress(80, '\n    description = "http"'),
            ingress(443, '\n    description = "https"'),
            ingress(22, '\n    description = "ssh"'),
          ].join("\n"),
        ),
      },
    ];
    const after = viaModule(
      "  ports  = { https = 443, ssh = 22, http = 80 }",
      `
  dynamic "ingress" {
    iterator = rule
    for_each = var.ports
    content {
      description = rule.key
      from_port   = rule.value
      to_port     = rule.value
    }
  }`,
    );
    const result = verifyParameterSubstitution(before, after, MOVE);
    expect(result.value_mismatches).toEqual([]);
    expect(ingressRows(result)).toHaveLength(9);
    expect(ingressRows(result).every((s) => s.match === true)).toBe(true);
    expect(row(result, "ingress[0].description")?.after_resolved).toBe('"http"');
  });

  it("binds a list element's index as its key, under an iterator declared after for_each", () => {
    const before = [
      {
        path: "main.tf",
        hcl: sg(
          [
            ingress(443, '\n    description = "rule-0"'),
            ingress(80, '\n    description = "rule-1"'),
          ].join("\n"),
        ),
      },
    ];
    const after = viaModule(
      "  ports  = [443, 80]",
      `
  dynamic "ingress" {
    for_each = var.ports
    iterator = rule
    content {
      description = "rule-\${rule.key}"
      from_port   = rule.value
      to_port     = rule.value
    }
  }`,
    );
    const result = verifyParameterSubstitution(before, after, MOVE);
    expect(result.value_mismatches).toEqual([]);
    expect(row(result, "ingress[1].description")).toMatchObject({
      match: true,
      after_resolved: '"rule-1"',
    });
  });

  it("does not claim a change for the same generated blocks in another order", () => {
    const result = verifyParameterSubstitution(
      [{ path: "main.tf", hcl: sg(`${ingress(443)}\n${ingress(80)}`) }],
      viaModule(
        "  ports  = [80, 443]",
        `
  dynamic "ingress" {
    for_each = var.ports
    content {
      from_port = ingress.value
      to_port   = ingress.value
    }
  }`,
      ),
      MOVE,
    );
    expect(ingressRows(result)).toEqual([
      {
        root: ".",
        resource: "aws_security_group.web",
        argument: "ingress",
        before: "2 block(s)",
        after: "2 block(s)",
        after_resolved: null,
        match: null,
        not_checked:
          "the same blocks in a different order, and whether order matters for this block type is the provider's to say",
      },
    ]);
  });

  it("expands each of two dynamic blocks of one type from its own body", () => {
    const content = (cidr: string) => `
    content {
      from_port   = ingress.value
      to_port     = ingress.value
      cidr_blocks = ["${cidr}"]
    }`;
    const before = [
      {
        path: "main.tf",
        hcl: sg(
          [
            ingress(443, '\n    cidr_blocks = ["0.0.0.0/0"]'),
            ingress(5432, '\n    cidr_blocks = ["10.0.0.0/8"]'),
          ].join("\n"),
        ),
      },
    ];
    const after = viaModule(
      "  public_ports  = [443]\n  private_ports = [5432]",
      `
  dynamic "ingress" {
    for_each = var.public_ports${content("0.0.0.0/0")}
  }

  dynamic "ingress" {
    for_each = var.private_ports${content("10.0.0.0/8")}
  }`,
    );
    const result = verifyParameterSubstitution(before, after, MOVE);
    expect(result.value_mismatches).toEqual([]);
    expect(ingressRows(result)).toHaveLength(6);
    expect(ingressRows(result).every((s) => s.match === true)).toBe(true);
  });

  it("leaves a block type NOT CHECKED when a dynamic block of it cannot be expanded, on either side", () => {
    const unexpandable = `
  dynamic "ingress" {
    for_each = var.extra_rules
    content {
      from_port = ingress.value
      to_port   = ingress.value
    }
  }`;
    // a static block of the same type does not make the set known
    const afterSide = verifyParameterSubstitution(
      [{ path: "main.tf", hcl: sg(`${ingress(443)}\n${ingress(80)}`) }],
      viaModule("  extra_rules = var.extra_rules", `${unexpandable}\n${ingress(443)}`),
      MOVE,
    );
    expect(ingressRows(afterSide)).toEqual([
      {
        root: ".",
        resource: "aws_security_group.web",
        argument: "ingress",
        before: "2 block(s)",
        after: "dynamic",
        after_resolved: null,
        match: null,
        not_checked: DYNAMIC,
      },
    ]);

    const beforeSide = verifyParameterSubstitution(
      [{ path: "main.tf", hcl: sg(unexpandable) }],
      viaModule("", ingress(443)),
      MOVE,
    );
    expect(ingressRows(beforeSide)).toEqual([
      {
        root: ".",
        resource: "aws_security_group.web",
        argument: "ingress",
        before: "dynamic",
        after: "1 block(s)",
        after_resolved: null,
        match: null,
        not_checked: DYNAMIC,
      },
    ]);
  });
});

describe("verifyParameterSubstitution — a resource's repetition", () => {
  const buckets = (forEach: string, tags: string) => `
resource "aws_s3_bucket" "env" {${forEach ? `\n  for_each      = ${forEach}` : ""}
  bucket        = "\${each.key}-logs"
  tags          = ${tags}
  force_destroy = true
}
`;
  const TAGS = '{ Env = each.key, Team = "platform" }';
  const BEFORE: SourceFile[] = [{ path: "main.tf", hcl: buckets('toset(["dev", "prod"])', TAGS) }];
  const consolidated = (envs: string, forEach = "var.envs", tags = TAGS): SourceFile[] => [
    { path: "main.tf", hcl: `module "logs" {\n  source = "./logs"\n  envs   = ${envs}\n}` },
    { path: "logs/main.tf", hcl: `variable "envs" {}\n${buckets(forEach, tags)}` },
  ];
  const MOVE: MovedBlock[] = [{ from: "aws_s3_bucket.env", to: "module.logs.aws_s3_bucket.env" }];
  const rows = (r: SubstitutionResult) =>
    r.value_substitutions?.map((s) => [s.argument, s.match, s.not_checked]);

  it("proves `each` text equal when both sides iterate the same collection", () => {
    const result = verifyParameterSubstitution(
      BEFORE,
      consolidated('toset(["dev", "prod"])'),
      MOVE,
    );
    expect(rows(result)).toEqual([
      ["bucket", true, null],
      ["force_destroy", true, null],
      ["tags", true, null],
    ]);
  });

  it("withholds `each` text, and only it, when the collection changed or went away", () => {
    for (const changed of [
      consolidated('toset(["dev", "staging"])'),
      consolidated('toset(["dev", "prod"])', ""),
    ]) {
      const result = verifyParameterSubstitution(BEFORE, changed, MOVE);
      expect(rows(result)).toEqual([
        ["bucket", null, REPETITION],
        ["force_destroy", true, null],
        ["tags", null, REPETITION],
      ]);
      expect(row(result, "bucket")?.after_resolved).toBeNull();
    }
  });

  it("keeps an established change that reads `each`", () => {
    const result = verifyParameterSubstitution(
      BEFORE,
      consolidated('toset(["dev", "staging"])', "var.envs", "{ Env = each.key }"),
      MOVE,
    );
    expect(result.value_mismatches.map((m) => m.argument)).toEqual(["tags"]);
  });

  it("withholds `count.index` text when the count changed", () => {
    const result = relocate({
      before: `  count = 2\n  tags  = { Name = "web-\${count.index}" }`,
      after: `  count = var.instances\n  tags  = { Name = "web-\${count.index}" }`,
      inputs: "  instances = 3",
    });
    expect(row(result, "tags")).toMatchObject({ match: null, not_checked: REPETITION });
  });
});

describe("verifyParameterSubstitution — which resources are compared", () => {
  it("carries every resource under a module call a moved block renames, in that root only", () => {
    const MODULE: SourceFile = {
      path: "modules/bucket/main.tf",
      hcl: `variable "name" {}\n\nresource "aws_s3_bucket" "this" {\n  bucket = var.name\n}`,
    };
    const call = (env: string, name: string, bucket: string): SourceFile => ({
      path: `env/${env}/main.tf`,
      hcl: `module "${name}" {\n  source = "../../modules/bucket"\n  name   = "${bucket}"\n}`,
    });
    const result = verifyParameterSubstitution(
      [MODULE, call("dev", "old", "acme-dev"), call("prod", "old", "acme-prod")],
      [MODULE, call("dev", "logs", "acme-dev"), call("prod", "old", "acme-staging")],
      [{ root: "env/dev", from: "module.old", to: "module.logs" }],
    );
    expect(result.value_substitutions?.map((s) => [s.root, s.resource, s.match])).toEqual([
      ["env/dev", "module.old.aws_s3_bucket.this", true],
      ["env/prod", "module.old.aws_s3_bucket.this", false],
    ]);
  });

  it("relocates a resource named by an indexed moved block", () => {
    const result = relocate({
      before: `  count         = 1\n  instance_type = "t3.micro"`,
      after: `  count         = 1\n  instance_type = "t3.micro"`,
      moves: [{ from: "aws_instance.web[0]", to: "module.m.aws_instance.web[0]" }],
    });
    expect(result.value_substitutions).toEqual([
      {
        root: ".",
        resource: "aws_instance.web",
        argument: "instance_type",
        before: '"t3.micro"',
        after: '"t3.micro"',
        after_resolved: '"t3.micro"',
        match: true,
        not_checked: null,
      },
    ]);
  });

  it("names the root module `.` for a relocation into a module it cannot read", () => {
    const before: SourceFile[] = [
      { path: "main.tf", hcl: `resource "aws_s3_bucket" "logs" {\n  bucket = "acme-logs"\n}` },
    ];
    const after: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "logs" {\n  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "4.1.0"\n  bucket  = "acme-logs"\n}`,
      },
    ];
    const move = { from: "aws_s3_bucket.logs", to: "module.logs.aws_s3_bucket.this" };
    for (const moves of [[move], [{ ...move, root: "" }]]) {
      expect(verifyParameterSubstitution(before, after, moves).value_substitutions).toEqual([
        {
          root: ".",
          resource: "aws_s3_bucket.logs",
          argument: "*",
          before: "",
          after: "",
          after_resolved: null,
          match: null,
          not_checked: UNREADABLE,
        },
      ]);
    }
  });

  it("resolves a local source written with a trailing slash", () => {
    const result = relocate({
      source: "./m/",
      before: `  instance_type = "t3.micro"`,
      after: `  instance_type = var.size`,
      inputs: `  size = "t3.micro"`,
    });
    expect(row(result, "instance_type")).toMatchObject({ match: true });
  });

  it("answers `[]`, not null, for a relocated resource with nothing to compare", () => {
    expect(relocate({ before: "", after: "" }).value_substitutions).toEqual([]);
  });

  it("orders resources by address within a root", () => {
    const resources = (prefix: string) => `
resource "aws_s3_bucket_versioning" "${prefix}" {
  bucket = "acme"
}

resource "aws_s3_bucket" "${prefix}" {
  bucket = "acme"
}
`;
    const result = verifyParameterSubstitution(
      [{ path: "main.tf", hcl: resources("b") }],
      [
        { path: "main.tf", hcl: `module "m" {\n  source = "./m"\n}` },
        { path: "m/main.tf", hcl: resources("b") },
      ],
      [
        { from: "aws_s3_bucket_versioning.b", to: "module.m.aws_s3_bucket_versioning.b" },
        { from: "aws_s3_bucket.b", to: "module.m.aws_s3_bucket.b" },
      ],
    );
    expect(result.value_substitutions?.map((s) => s.resource)).toEqual([
      "aws_s3_bucket.b",
      "aws_s3_bucket_versioning.b",
    ]);
  });

  it("reads a shared module only through its callers, never as a root of its own", () => {
    const module = (forceDestroy: boolean): SourceFile => ({
      path: "modules/bucket/main.tf",
      hcl: `variable "name" {}\n\nresource "aws_s3_bucket" "this" {\n  bucket        = var.name\n  force_destroy = ${forceDestroy}\n}`,
    });
    const root = (env: string, version: string): SourceFile => ({
      path: `env/${env}/main.tf`,
      hcl: `
module "logs" {
  source = "../../modules/bucket"
  name   = "acme-${env}"
}

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "${version}"
}
`,
    });
    // files arrive prod first; every list still comes out in root order
    const result = verifyParameterSubstitution(
      [root("prod", "5.1.0"), root("dev", "5.1.0"), module(true)],
      [root("prod", "5.2.0"), root("dev", "5.2.0"), module(false)],
      [],
    );
    expect(result.value_mismatches.map((m) => m.root)).toEqual(["env/dev", "env/prod"]);
    expect(result.opaque_module_changes.map((o) => o.root)).toEqual(["env/dev", "env/prod"]);
    expect(result.reasons.at(-1)).toBe(
      'module.vpc in env/prod: the module changed from "terraform-aws-modules/vpc/aws" @ "5.1.0" ' +
        'to "terraform-aws-modules/vpc/aws" @ "5.2.0". Its resources come from code outside this ' +
        "tree, so this check cannot see what the change does to them — it is not proven, and only " +
        "a plan can prove it.",
    );
  });

  it("follows a module cycle once", () => {
    const tree = (name: string): SourceFile[] => [
      { path: "main.tf", hcl: `module "a" {\n  source = "./modules/a"\n}` },
      { path: "modules/a/main.tf", hcl: `module "b" {\n  source = "../b"\n}` },
      {
        path: "modules/b/main.tf",
        hcl: `module "a" {\n  source = "../a"\n}\n\nresource "aws_sns_topic" "alerts" {\n  name = "${name}"\n}`,
      },
    ];
    const result = verifyParameterSubstitution(tree("alerts"), tree("alerts-v2"), []);
    expect(result.value_mismatches.map((m) => m.resource)).toEqual([
      "module.a.module.b.aws_sns_topic.alerts",
    ]);
  });

  it("follows a chain of calls twelve modules deep, and no deeper", () => {
    const chain = (suffix: string): SourceFile[] => {
      const files: SourceFile[] = [{ path: "main.tf", hcl: `module "l1" {\n  source = "./l1"\n}` }];
      for (let level = 1; level <= 14; level++) {
        const next = `\nmodule "l${level + 1}" {\n  source = "../l${level + 1}"\n}`;
        files.push({
          path: `l${level}/main.tf`,
          hcl: `resource "aws_sns_topic" "t" {\n  name = "level-${level}${suffix}"\n}${level < 14 ? next : ""}`,
        });
      }
      return files;
    };
    const result = verifyParameterSubstitution(chain(""), chain("-v2"), []);
    expect(result.value_mismatches).toHaveLength(12);
    expect(result.value_mismatches.at(-1)?.after_resolved).toBe('"level-12-v2"');
  });

  it("treats a call whose code is not in the tree as opaque, however its source is written", () => {
    const before: SourceFile[] = [
      { path: "main.tf", hcl: `module "legacy" {\n  source = "./legacy"\n}` },
    ];
    const after: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "broken" {\n  name = "x"\n}\n\nmodule "computed" {\n  source = local.module_path\n}`,
      },
    ];
    expect(
      verifyParameterSubstitution(before, after, []).opaque_module_changes.map((o) => [
        o.call,
        o.before,
        o.after,
      ]),
    ).toEqual([
      ["module.legacy", '"./legacy"', "(removed)"],
      ["module.broken", "(absent)", ""],
      ["module.computed", "(absent)", "local.module_path"],
    ]);
  });
});
