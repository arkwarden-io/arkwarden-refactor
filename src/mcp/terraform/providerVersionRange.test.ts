import { describe, expect, it } from "vitest";
import { scanProviderVersionRanges } from "#app/mcp/terraform/providerVersionRange";
import type { SourceFile } from "#app/mcp/terraform/tree";

const f = (path: string, hcl: string): SourceFile => ({ path, hcl });

const root = (constraint: string | null, source = "hashicorp/aws", name = "aws") =>
  f(
    "main.tf",
    `terraform {
  required_providers {
    ${name} = {
      source  = "${source}"${constraint === null ? "" : `\n      version = "${constraint}"`}
    }
  }
}
provider "${name}" {}
`,
  );

const lock = (source: string) =>
  new Map([
    [
      ".terraform.lock.hcl",
      `provider "registry.terraform.io/${source}" {\n  version = "6.75.0"\n  hashes = ["h1:a=", "zh:b="]\n}\n`,
    ],
  ]);

describe("scanProviderVersionRanges", () => {
  const run = (
    files: SourceFile[],
    locks: ReadonlyMap<string, string> = new Map(),
    truncated = false,
  ) => scanProviderVersionRanges({ files, lockFiles: locks, lockWalkTruncated: truncated });

  it.each([
    ["a pessimistic range", "~> 6.0", 1],
    ["a patch-level pessimistic range", "~> 6.75.0", 1],
    ["a bounded range inside one major", ">= 6.1, < 6.5", 1],
    ["a lower bound inside the major with an upper bound", ">= 6.0, < 7.0", 1],
    ["an exact version", "6.75.0", 0],
    ["an exact version with =", "= 6.75.0", 0],
    ["an exact version with a v prefix", "=v6.75.0", 0],
    ["a prerelease pinned exactly", "6.76.0-rc1", 0],
    ["a constraint crossing a major (the unpinned-provider-version rule's)", ">= 5.0", 0],
    ["a constraint with no version at all", null, 0],
    ["a constraint that cannot be parsed", "latest", 0],
  ])("%s", (_name, constraint, expected) => {
    expect(run([root(constraint)]).length).toBe(expected);
  });

  it("covers the provider named by its own source, not its local name", () => {
    const files = [root("~> 3.0", "integrations/github", "gh")];
    expect(run(files, lock("hashicorp/aws"))).toHaveLength(1);
    expect(run(files, lock("integrations/github"))).toHaveLength(0);
  });

  it("is silent for a provider the committed lock file records", () => {
    expect(run([root("~> 6.0")], lock("hashicorp/aws"))).toEqual([]);
  });

  it("only looks at the root's own lock file", () => {
    const files = [f("env/prod/main.tf", root("~> 6.0").hcl)];
    const elsewhere = new Map([
      [".terraform.lock.hcl", lock("hashicorp/aws").get(".terraform.lock.hcl") ?? ""],
    ]);
    expect(run(files, elsewhere)).toHaveLength(1);
    const beside = new Map([
      ["env/prod/.terraform.lock.hcl", elsewhere.get(".terraform.lock.hcl") ?? ""],
    ]);
    expect(run(files, beside)).toHaveLength(0);
  });

  it("does not report child modules, which legitimately declare a supported range", () => {
    const files = [
      root("6.75.0"),
      f(
        "modules/net/versions.tf",
        `terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "~> 6.0"\n    }\n  }\n}\nresource "aws_vpc" "v" {}\n`,
      ),
    ];
    expect(run(files)).toEqual([]);
  });

  it("does not guess when the lock-file walk was cut short", () => {
    expect(run([root("~> 6.0")], new Map(), true)).toEqual([]);
  });

  it("reports one finding per provider, on the line that declares it", () => {
    const files = [
      f(
        "main.tf",
        `terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
    null = {
      source  = "hashicorp/null"
      version = "3.2.4"
    }
  }
}
provider "aws" {}
`,
      ),
    ];
    const out = run(files);
    expect(out.map((c) => [c.location.line, c.rule_id, c.severity, c.category])).toEqual([
      [3, "arkwarden:provider-version-range", "low", "security"],
      [7, "arkwarden:provider-version-range", "low", "security"],
    ]);
    expect(out[0]?.evidence).toMatch(/`aws`/);
    expect(out[0]?.evidence).toMatch(/~> 6\.0/);
    expect(out[0]?.evidence).toMatch(/no `\.terraform\.lock\.hcl` entry/);
    expect(out[0]?.remediation_hint).toMatch(/aikido\.dev/);
    expect(out[0]?.remediation_hint).toMatch(/exact/);
  });
});
