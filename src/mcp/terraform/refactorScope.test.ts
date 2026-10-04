import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isExamplePath, libraryRepoReason, reportOnly } from "#app/mcp/terraform/refactorScope";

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
