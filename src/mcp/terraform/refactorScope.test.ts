import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isExamplePath,
  libraryRepoReason,
  libraryScope,
  reportOnly,
} from "#app/mcp/terraform/refactorScope";

const dirs: string[] = [];
function repo(files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), "refactor-scope-"));
  dirs.push(cwd);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  return cwd;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const versions =
  'terraform {\n  required_providers {\n    aws = { source = "hashicorp/aws" }\n  }\n}\n';
const provider = 'provider "aws" {\n  region = "eu-west-1"\n}\n';

describe("isExamplePath", () => {
  it("matches an examples/ directory at any depth", () => {
    expect(isExamplePath("examples/complete/main.tf")).toBe(true);
    expect(isExamplePath("modules/flow-log/examples/basic/main.tf")).toBe(true);
    expect(isExamplePath("example/main.tf")).toBe(true);
    expect(isExamplePath("examples\\complete\\main.tf")).toBe(true);
  });

  it("ignores the case of the segment and normalises backslashes", () => {
    expect(isExamplePath("Examples/basic/main.tf")).toBe(true);
    expect(isExamplePath("modules\\vpc\\EXAMPLES\\basic\\main.tf")).toBe(true);
    expect(isExamplePath("Example/main.tf")).toBe(true);
  });

  it("takes a singular `example/` only at the repository root", () => {
    // a module NAMED example is real code someone calls, not documentation
    expect(isExamplePath("modules/example/main.tf")).toBe(false);
    expect(isExamplePath("env/example/main.tf")).toBe(false);
    expect(isExamplePath("my-examples/main.tf")).toBe(false);
  });

  it("leaves everything else alone", () => {
    expect(isExamplePath("main.tf")).toBe(false);
    expect(isExamplePath("env/prod/main.tf")).toBe(false);
    expect(isExamplePath("examples-of-nothing.tf")).toBe(false);
    expect(isExamplePath("modules/examples_lib/main.tf")).toBe(false);
  });
});

describe("libraryRepoReason", () => {
  it("names a module repo: no provider or backend at the root, examples that plan", () => {
    // the terraform-aws-vpc shape (sandbox #208)
    const cwd = repo({
      "main.tf": 'resource "aws_vpc" "this" {}\n',
      "versions.tf": versions,
      "examples/complete/main.tf": `${provider}module "vpc" {\n  source = "../../"\n}\n`,
    });
    expect(libraryRepoReason(cwd)).toMatch(/module other configurations call/);
    expect(reportOnly(libraryRepoReason(cwd))).toMatchObject({ report_only: true });
  });

  it("counts examples written in JSON syntax", () => {
    const cwd = repo({
      "main.tf": 'resource "aws_vpc" "this" {}\n',
      "versions.tf": versions,
      "examples/complete/main.tf.json": '{ "module": { "vpc": { "source": "../../" } } }\n',
    });
    expect(libraryRepoReason(cwd)).toMatch(/module other configurations call/);
  });

  it("is null for a deployment, which configures a provider or a backend", () => {
    const withProvider = repo({
      "main.tf": `${provider}resource "aws_vpc" "this" {}\n`,
      "examples/a/main.tf": provider,
    });
    const withBackend = repo({
      "main.tf": 'terraform {\n  backend "s3" {}\n}\n',
      "examples/a/main.tf": provider,
    });
    expect(libraryRepoReason(withProvider)).toBeNull();
    expect(libraryRepoReason(withBackend)).toBeNull();
    expect(reportOnly(null)).toEqual({});
  });

  it("sees a deployment in every form Terraform accepts", () => {
    const deployment = (files: Record<string, string>) =>
      libraryRepoReason(
        repo({
          "main.tf": 'resource "aws_vpc" "this" {}\n',
          "examples/a/main.tf": provider,
          ...files,
        }),
      );
    // HCP Terraform / Terraform Enterprise in place of a backend
    expect(
      deployment({ "terraform.tf": 'terraform {\n  cloud {\n    organization = "acme"\n  }\n}\n' }),
    ).toBeNull();
    // bare labels are valid HCL
    expect(deployment({ "providers.tf": "provider aws {\n  region = var.region\n}\n" })).toBeNull();
    expect(deployment({ "backend.tf": "terraform {\n  backend s3 {}\n}\n" })).toBeNull();
    // and so is JSON
    expect(
      deployment({ "providers.tf.json": '{"provider": {"aws": {"region": "eu-west-1"}}}' }),
    ).toBeNull();
    expect(deployment({ "backend.tf.json": '{"terraform": {"backend": {"s3": {}}}}' })).toBeNull();
    expect(
      deployment({ "cloud.tf.json": '{"terraform": [{"cloud": {"organization": "acme"}}]}' }),
    ).toBeNull();
  });

  it("does not read a nested `cloud` block or a JSON module's settings as a deployment", () => {
    const cwd = repo({
      "main.tf": 'resource "x_thing" "this" {\n  cloud {\n    name = "a"\n  }\n}\n',
      "versions.tf.json":
        '{"terraform": {"required_providers": {"aws": {"source": "hashicorp/aws"}}}}',
      "examples/a/main.tf": provider,
    });
    expect(libraryRepoReason(cwd)).toMatch(/module other configurations call/);
  });

  it("finds `Examples/` whatever its case", () => {
    const cwd = repo({
      "main.tf": 'resource "aws_vpc" "this" {}\n',
      "Examples/complete/main.tf": provider,
    });
    expect(libraryRepoReason(cwd)).toMatch(/module other configurations call/);
  });

  it("is null without examples, or with no Terraform at the root", () => {
    expect(libraryRepoReason(repo({ "main.tf": 'resource "aws_vpc" "this" {}\n' }))).toBeNull();
    expect(
      libraryRepoReason(repo({ "examples/README.md": "docs only", "main.tf": "" })),
    ).toBeNull();
    expect(
      libraryRepoReason(repo({ "env/prod/main.tf": provider, "examples/a/main.tf": provider })),
    ).toBeNull();
  });
});

describe("libraryScope", () => {
  it("reports the library's own code, and leaves a deployment root inside it actionable", () => {
    const cwd = repo({
      "main.tf": 'resource "aws_vpc" "this" {}\n',
      "versions.tf": versions,
      "modules/subnets/main.tf": 'resource "aws_subnet" "this" {}\n',
      "examples/complete/main.tf": `${provider}module "vpc" {\n  source = "../../"\n}\n`,
      "envs/prod/main.tf": `${provider}module "vpc" {\n  source = "../../"\n}\n`,
      "envs/prod/modules/glue/main.tf": 'resource "aws_route" "this" {}\n',
    });
    const scope = libraryScope(cwd);
    expect(scope("main.tf")).toMatch(/module other configurations call/);
    expect(scope("modules/subnets/main.tf")).toMatch(/module other configurations call/);
    expect(scope("envs/prod/main.tf")).toBeNull();
    expect(scope("envs/prod/modules/glue/main.tf")).toBeNull();
    // reached only under refactor_examples: an example root deploys too
    expect(scope("examples/complete/main.tf")).toBeNull();
  });

  it("reports nothing in a repository that is not a library", () => {
    const cwd = repo({
      "main.tf": `${provider}resource "aws_vpc" "this" {}\n`,
      "modules/subnets/main.tf": 'resource "aws_subnet" "this" {}\n',
      "examples/a/main.tf": provider,
    });
    const scope = libraryScope(cwd);
    expect(scope("main.tf")).toBeNull();
    expect(scope("modules/subnets/main.tf")).toBeNull();
  });
});
