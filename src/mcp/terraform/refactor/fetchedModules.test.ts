import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFetchedGitModules } from "#app/mcp/terraform/refactor/workspace";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-fetched-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

const GIT_SOURCE = "git::https://github.com/acme/terraform-modules.git//s3?ref=abc123";

function manifest(modules: Array<{ Key: string; Source: string; Dir: string }>): string {
  return JSON.stringify({ Modules: [{ Key: "", Source: "", Dir: "." }, ...modules] });
}

describe("readFetchedGitModules", () => {
  it("reads a fetched git module's files and keys them by the verbatim source", () => {
    const cwd = makeTree({
      "main.tf": `module "s3" { source = "${GIT_SOURCE}" }`,
      ".terraform/modules/modules.json": manifest([
        { Key: "s3", Source: GIT_SOURCE, Dir: ".terraform/modules/s3/s3" },
      ]),
      ".terraform/modules/s3/s3/main.tf": `resource "aws_s3_bucket" "this" {}`,
    });
    const fetched = readFetchedGitModules(cwd);
    expect(fetched.bySource.get(GIT_SOURCE)).toBe(".terraform/modules/s3/s3");
    expect(fetched.dirs).toEqual(new Set([".terraform/modules/s3/s3"]));
    expect(fetched.files).toEqual([
      { path: ".terraform/modules/s3/s3/main.tf", hcl: `resource "aws_s3_bucket" "this" {}` },
    ]);
  });

  it("ignores registry and repo-local entries — b.4 stays behaviour-altering by construction", () => {
    const cwd = makeTree({
      ".terraform/modules/modules.json": manifest([
        {
          Key: "vpc",
          Source: "registry.terraform.io/terraform-aws-modules/vpc/aws",
          Dir: ".terraform/modules/vpc",
        },
        { Key: "local", Source: "./modules/local", Dir: "modules/local" },
      ]),
      ".terraform/modules/vpc/main.tf": `resource "aws_vpc" "this" {}`,
      "modules/local/main.tf": `resource "aws_iam_role" "this" {}`,
    });
    const fetched = readFetchedGitModules(cwd);
    expect(fetched.files).toEqual([]);
    expect(fetched.bySource.size).toBe(0);
  });

  it("reads a LOCAL module nested inside a fetched git package via its own entry", () => {
    const cwd = makeTree({
      ".terraform/modules/modules.json": manifest([
        { Key: "s3", Source: GIT_SOURCE, Dir: ".terraform/modules/s3" },
        {
          Key: "s3.nested",
          Source: "./modules/nested",
          Dir: ".terraform/modules/s3/modules/nested",
        },
      ]),
      ".terraform/modules/s3/main.tf": `module "nested" { source = "./modules/nested" }`,
      ".terraform/modules/s3/modules/nested/main.tf": `resource "aws_kms_key" "this" {}`,
    });
    const fetched = readFetchedGitModules(cwd);
    expect(fetched.files.map((f) => f.path).sort()).toEqual([
      ".terraform/modules/s3/main.tf",
      ".terraform/modules/s3/modules/nested/main.tf",
    ]);
    // nested local dirs resolve by path join during attribution, never by source.
    expect([...fetched.bySource.keys()]).toEqual([GIT_SOURCE]);
    expect(fetched.dirs.has(".terraform/modules/s3/modules/nested")).toBe(true);
  });

  it("refuses a manifest Dir that escapes the root's own fetch dir", () => {
    // modules.json sits in the working tree, so its Dir values are data, not
    // trust: an entry pointing outside .terraform/modules/ must read nothing.
    const cwd = makeTree({
      ".terraform/modules/modules.json": manifest([
        { Key: "evil", Source: GIT_SOURCE, Dir: "../secrets" },
      ]),
      "main.tf": `resource "aws_s3_bucket" "real" {}`,
    });
    expect(readFetchedGitModules(cwd).files).toEqual([]);
  });

  it("returns empty when init never ran, and on a malformed manifest", () => {
    expect(readFetchedGitModules(makeTree({ "main.tf": "" })).files).toEqual([]);
    const cwd = makeTree({ ".terraform/modules/modules.json": "not json" });
    expect(readFetchedGitModules(cwd).files).toEqual([]);
  });

  it("finds manifests under nested roots and keeps paths root-relative", () => {
    const cwd = makeTree({
      "env/dev/.terraform/modules/modules.json": manifest([
        { Key: "s3", Source: GIT_SOURCE, Dir: ".terraform/modules/s3" },
      ]),
      "env/dev/.terraform/modules/s3/main.tf": `resource "aws_s3_bucket" "this" {}`,
    });
    const fetched = readFetchedGitModules(cwd);
    expect(fetched.bySource.get(GIT_SOURCE)).toBe("env/dev/.terraform/modules/s3");
    expect(fetched.files[0]?.path).toBe("env/dev/.terraform/modules/s3/main.tf");
  });

  it("reads one directory per entry, never recursing — a dir NOT in the manifest is not read", () => {
    const cwd = makeTree({
      ".terraform/modules/modules.json": manifest([
        { Key: "s3", Source: GIT_SOURCE, Dir: ".terraform/modules/s3" },
      ]),
      ".terraform/modules/s3/main.tf": `module "nested" { source = "./modules/nested" }`,
      // present on disk but NOT in the manifest — must not be read.
      ".terraform/modules/s3/modules/nested/main.tf": `resource "aws_kms_key" "this" {}`,
    });
    const fetched = readFetchedGitModules(cwd);
    expect(fetched.files.map((f) => f.path)).toEqual([".terraform/modules/s3/main.tf"]);
  });
});
