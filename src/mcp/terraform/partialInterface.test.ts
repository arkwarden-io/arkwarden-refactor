import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isModuleDir } from "#app/mcp/modules";
import {
  describePartialInterface,
  findModuleDirs,
  findPartialInterfaces,
  unmappedArguments,
} from "#app/mcp/terraform/partialInterface";

const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

/** materialise a repo-shaped tree of `path → hcl` and return its root. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "infraweaver-partial-"));
  scratch.push(root);
  for (const [rel, hcl] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, hcl);
  }
  return root;
}

const MODULE_S3 = {
  "modules/s3/main.tf": `resource "aws_s3_bucket" "this" {
  bucket = var.bucket_name
  tags   = var.tags
}`,
  "modules/s3/variables.tf": `variable "bucket_name" {
  type = string
}
variable "tags" {
  type    = map(string)
  default = {}
}`,
};

const ROOT_HEADER = `terraform {
  required_version = ">= 1.9.0"
}

provider "aws" {
  region = "eu-west-2"
}
`;

describe("unmappedArguments", () => {
  const moduleResources = [{ type: "aws_s3_bucket", argNames: ["bucket", "tags"] }];

  it("reports the arguments the module's resource does not set", () => {
    const unmapped = unmappedArguments(
      {
        type: "aws_s3_bucket",
        name: "data",
        argNames: ["bucket", "force_destroy", "object_lock_enabled", "tags"],
      },
      moduleResources,
    );
    expect(unmapped.map((u) => u.name)).toEqual(["force_destroy", "object_lock_enabled"]);
    expect(unmapped[0]?.address).toBe("aws_s3_bucket.data");
  });

  it("reports nothing when the module carries every argument", () => {
    // ma-01, the case the engine EXISTS to convert. A check that fired here
    // would decline the primary use case, which is a worse failure than the one
    // it is trying to prevent.
    expect(
      unmappedArguments(
        { type: "aws_s3_bucket", name: "data", argNames: ["bucket", "tags"] },
        moduleResources,
      ),
    ).toEqual([]);
  });

  it("matches by TYPE, so the module renaming its resource costs nothing", () => {
    // modules name their resource `this`; the root calls it `data`. Pairing by
    // name would report every argument lost on a perfectly good module.
    expect(
      unmappedArguments(
        { type: "aws_s3_bucket", name: "anything_at_all", argNames: ["bucket"] },
        moduleResources,
      ),
    ).toEqual([]);
  });

  it("counts an argument set by ANY resource of the type", () => {
    // the provider v4 S3 split makes one-resource-becomes-several the normal
    // shape; demanding a single resource carry everything would manufacture a
    // loss out of a module that is doing the right thing.
    expect(
      unmappedArguments({ type: "aws_s3_bucket", name: "data", argNames: ["bucket", "tags"] }, [
        { type: "aws_s3_bucket", argNames: ["bucket"] },
        { type: "aws_s3_bucket", argNames: ["tags"] },
      ]),
    ).toEqual([]);
  });

  it("says nothing about a module that has no resource of the type at all", () => {
    // that is the WRONG MODULE, not a partial interface, and reporting every
    // argument as unmapped would be a confusing way to say so.
    expect(
      unmappedArguments({ type: "aws_s3_bucket", name: "data", argNames: ["bucket"] }, [
        { type: "aws_dynamodb_table", argNames: ["name"] },
      ]),
    ).toEqual([]);
  });
});

describe("isModuleDir", () => {
  it("a parameterised dir with resources and no provider is a module", () => {
    expect(isModuleDir(`variable "x" { type = string }\nresource "aws_s3_bucket" "this" {}`)).toBe(
      true,
    );
  });

  it("a dir that configures a provider is a ROOT, not a module", () => {
    expect(
      isModuleDir(
        `provider "aws" { region = "eu-west-2" }\nvariable "x" { type = string }\nresource "aws_s3_bucket" "a" {}`,
      ),
    ).toBe(false);
  });

  it("a dir with no variables is not a module — a module has an interface", () => {
    expect(isModuleDir(`resource "aws_s3_bucket" "this" {}`)).toBe(false);
  });

  it("a dir with no resources is not a module", () => {
    expect(isModuleDir(`variable "x" { type = string }`)).toBe(false);
  });
});

describe("findModuleDirs", () => {
  it("finds a module NOTHING calls yet", () => {
    // the whole point: "standardise onto the house module" starts with the
    // module sitting there uncalled. A call-graph-derived discovery cannot see
    // it, and a check that cannot see the target module is no check at all.
    const root = tree({
      ...MODULE_S3,
      "env/dev/main.tf": `${ROOT_HEADER}resource "aws_s3_bucket" "data" { bucket = "b" }`,
    });
    expect(findModuleDirs(root).map((m) => m.dir)).toEqual(["modules/s3"]);
  });

  it("carries each module resource's arguments", () => {
    const root = tree(MODULE_S3);
    expect(findModuleDirs(root)[0]?.resources).toEqual([
      { type: "aws_s3_bucket", argNames: ["bucket", "tags"] },
    ]);
  });
});

describe("findPartialInterfaces", () => {
  it("flags a conversion that would drop arguments", () => {
    const root = tree({
      ...MODULE_S3,
      "env/dev/main.tf": `${ROOT_HEADER}resource "aws_s3_bucket" "data" {
  bucket              = "b"
  force_destroy       = true
  object_lock_enabled = true
  tags                = {}
}`,
    });
    const findings = findPartialInterfaces(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.module).toBe("modules/s3");
    expect(findings[0]?.unmapped.map((u) => u.name)).toEqual([
      "force_destroy",
      "object_lock_enabled",
    ]);
  });

  it("is silent when the module carries everything", () => {
    const root = tree({
      ...MODULE_S3,
      "env/dev/main.tf": `${ROOT_HEADER}resource "aws_s3_bucket" "data" {
  bucket = "b"
  tags   = {}
}`,
    });
    expect(findPartialInterfaces(root)).toEqual([]);
  });

  it("never flags the module's own resources against itself", () => {
    // the resources inside `modules/s3` ARE the module. Comparing them to it
    // would be comparing a thing to itself and would fire on every repo.
    const root = tree(MODULE_S3);
    expect(findPartialInterfaces(root)).toEqual([]);
  });

  it("a PARTIAL fix does not clear the finding", () => {
    // ma-03's contract names this as the variant worth having: the module gains
    // `force_destroy` but still not `object_lock_enabled`. Half an interface is
    // still a partial interface, and the remaining argument is the one that
    // cannot be set after creation — so this must not flip to a clean result.
    const root = tree({
      "modules/s3/main.tf": `resource "aws_s3_bucket" "this" {
  bucket        = var.bucket_name
  force_destroy = var.force_destroy
  tags          = var.tags
}`,
      "modules/s3/variables.tf": `variable "bucket_name" { type = string }
variable "force_destroy" { type = bool }
variable "tags" { type = map(string) }`,
      "env/dev/main.tf": `${ROOT_HEADER}resource "aws_s3_bucket" "data" {
  bucket              = "b"
  force_destroy       = true
  object_lock_enabled = true
  tags                = {}
}`,
    });
    const findings = findPartialInterfaces(root);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.unmapped.map((u) => u.name)).toEqual(["object_lock_enabled"]);
  });

  it("is silent on a repo with no house modules", () => {
    const root = tree({
      "main.tf": `${ROOT_HEADER}resource "aws_s3_bucket" "data" { bucket = "b" }`,
    });
    expect(findPartialInterfaces(root)).toEqual([]);
  });

  it("ignores meta-arguments, which never travel as module inputs", () => {
    // `for_each` moves onto the module CALL in a correct extraction, so
    // demanding the module's resource carry it would reject the very shape a
    // good refactor produces (the same trap G4 fell into).
    const root = tree({
      ...MODULE_S3,
      "env/dev/main.tf": `${ROOT_HEADER}resource "aws_s3_bucket" "data" {
  for_each = toset(["a", "b"])
  bucket   = each.key
  tags     = {}
}`,
    });
    expect(findPartialInterfaces(root)).toEqual([]);
  });
});

describe("describePartialInterface", () => {
  it("names the module and what it does not expose", () => {
    const message = describePartialInterface({
      file: "env/dev/main.tf",
      module: "modules/s3",
      unmapped: [
        { address: "aws_s3_bucket.data", name: "force_destroy" },
        { address: "aws_s3_bucket.data", name: "object_lock_enabled" },
      ],
    });
    // phrased around the MODULE's gap, not the resource's argument: the
    // actionable fix is extending the module, and "force_destroy would be
    // lost" invites the opposite reading — deleting it.
    expect(message).toContain("./modules/s3 does not expose");
    expect(message).toContain("force_destroy, object_lock_enabled");
    expect(message).toContain("silently drop them");
  });

  it("reads correctly for a single argument", () => {
    expect(
      describePartialInterface({
        file: "main.tf",
        module: "modules/s3",
        unmapped: [{ address: "aws_s3_bucket.data", name: "force_destroy" }],
      }),
    ).toContain("silently drop it");
  });
});
