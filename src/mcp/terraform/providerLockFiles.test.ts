import { describe, expect, it } from "vitest";
import { LOCK_FILE_CHANGED_AFTER_BREACH } from "#app/mcp/terraform/nativeRules";
import { parseLockFile, scanProviderLockFiles } from "#app/mcp/terraform/providerLockFiles";
import type { SourceFile } from "#app/mcp/terraform/tree";

const f = (path: string, hcl: string): SourceFile => ({ path, hcl });

const aws = (version: string, hashes: string[]) => `
provider "registry.terraform.io/hashicorp/aws" {
  version     = "${version}"
  constraints = "~> 6.0"
  hashes = [
${hashes.map((h) => `    "${h}",`).join("\n")}
  ]
}
`;

const ROOT = f(
  "infra/main.tf",
  `terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.75.0"
    }
  }
}
provider "aws" {}
`,
);
const MODULE = f("modules/net/main.tf", `resource "aws_vpc" "v" {}\n`);

const MANY = ["h1:aaa=", "h1:bbb=", "zh:111", "zh:222", "zh:333"];

describe("parseLockFile", () => {
  it("reads address, version and counts the two hash kinds", () => {
    const [entry] = parseLockFile(aws("6.75.0", ["h1:aaa=", "zh:1", "zh:2", "zh:2"]));
    expect(entry).toMatchObject({
      source: "hashicorp/aws",
      version: "6.75.0",
      constraints: "~> 6.0",
      h1: 1,
      zh: 2,
    });
    expect(entry?.line).toBe(2);
  });

  it("reads several entries and ignores text that is not a provider block", () => {
    const text = `# comment\n${aws("6.75.0", MANY)}\nprovider "registry.opentofu.org/hashicorp/random" {\n  version = "3.8.0"\n  hashes = ["h1:x="]\n}\n`;
    expect(parseLockFile(text).map((e) => [e.source, e.version, e.h1])).toEqual([
      ["hashicorp/aws", "6.75.0", 2],
      ["hashicorp/random", "3.8.0", 1],
    ]);
  });

  it("returns nothing for an empty or unparseable file", () => {
    expect(parseLockFile("")).toEqual([]);
    expect(parseLockFile("not hcl {{{")).toEqual([]);
  });
});

describe("scanProviderLockFiles", () => {
  const run = (
    files: SourceFile[],
    locks: Record<string, string>,
    extra: Partial<Parameters<typeof scanProviderLockFiles>[0]> = {},
  ) =>
    scanProviderLockFiles({
      files,
      lockFiles: new Map(Object.entries(locks)),
      lockWalkTruncated: false,
      commitDateOf: () => null,
      ...extra,
    });
  const ids = (r: ReturnType<typeof run>) => r.concerns.map((c) => c.rule_id).sort();

  it.each([
    {
      name: "a root with a healthy lock file is clean",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.75.0", MANY) },
      expected: [],
    },
    {
      name: "a root with no lock file is reported once",
      files: [ROOT, f("infra/vars.tf", 'variable "x" {}\n')],
      locks: {},
      expected: ["arkwarden:missing-provider-lock-file"],
    },
    {
      name: "a module (not a root) needs no lock file",
      files: [ROOT, MODULE],
      locks: { "infra/.terraform.lock.hcl": aws("6.75.0", MANY) },
      expected: [],
    },
    {
      name: "a lock file elsewhere does not satisfy a root",
      files: [ROOT],
      locks: { ".terraform.lock.hcl": aws("6.75.0", MANY) },
      expected: ["arkwarden:missing-provider-lock-file"],
    },
    {
      name: "a root that uses no provider needs no lock file",
      files: [
        f(
          "only/main.tf",
          `terraform {\n  backend "local" {}\n}\nresource "terraform_data" "x" {}\n`,
        ),
      ],
      locks: {},
      expected: [],
    },
    {
      name: "one h1 hash and no zh hash is one platform",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.75.0", ["h1:aaa="]) },
      expected: ["arkwarden:single-platform-lock-file"],
    },
    {
      name: "a single zh hash is one platform too",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.75.0", ["zh:111"]) },
      expected: ["arkwarden:single-platform-lock-file"],
    },
    {
      name: "one h1 with the registry's zh hashes is the normal registry lock",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.75.0", ["h1:aaa=", "zh:1", "zh:2", "zh:3"]) },
      expected: [],
    },
    {
      name: "two h1 hashes cover two platforms",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.75.0", ["h1:aaa=", "h1:bbb="]) },
      expected: [],
    },
    {
      name: "a lock entry newer than the last pre-breach release is verified",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.76.0", MANY) },
      expected: ["arkwarden:lock-file-post-breach-release"],
    },
    {
      name: "the last pre-breach release itself is fine",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.75.0", MANY) },
      expected: [],
    },
    {
      name: "an older release is fine",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("5.31.0", MANY) },
      expected: [],
    },
    {
      name: "a prerelease above the ceiling is still after it",
      files: [ROOT],
      locks: { "infra/.terraform.lock.hcl": aws("6.76.0-rc1", MANY) },
      expected: ["arkwarden:lock-file-post-breach-release"],
    },
    {
      name: "a non-HashiCorp provider is never judged by date",
      files: [ROOT],
      locks: {
        "infra/.terraform.lock.hcl": `provider "registry.terraform.io/integrations/github" {\n  version = "9.9.9"\n  hashes = ["h1:a=", "h1:b="]\n}\n`,
      },
      expected: [],
    },
  ])("$name", ({ files, locks, expected }) => {
    expect(ids(run(files, locks))).toEqual(expected);
  });

  it("is quiet and reports a gap when the lock walk was cut short", () => {
    const r = run([ROOT], {}, { lockWalkTruncated: true });
    expect(r.concerns).toEqual([]);
    expect(r.gaps?.[0]?.check).toBe("arkwarden:missing-provider-lock-file");
  });

  it("names the provider, versions and sources on the verified finding", () => {
    const r = run([ROOT], { "infra/.terraform.lock.hcl": aws("6.76.0", MANY) });
    const c = r.concerns[0];
    expect(c).toMatchObject({
      severity: "high",
      category: "security",
      location: { file: "infra/.terraform.lock.hcl", line: 2 },
    });
    expect(c?.evidence).toMatch(/hashicorp\/aws 6\.76\.0/);
    expect(c?.evidence).toMatch(/6\.75\.0/);
    expect(c?.remediation_hint).toMatch(/aikido\.dev/);
    expect(c?.remediation_hint).toMatch(/stepsecurity\.io/);
    expect(c?.remediation_hint).toMatch(/5 December 2026/);
  });

  it("anchors a missing lock file on the root's required_providers", () => {
    const r = run([ROOT], {});
    expect(r.concerns[0]?.location).toEqual({ file: "infra/main.tf", line: 2 });
    expect(r.concerns[0]?.severity).toBe("low");
    expect(r.concerns[0]?.remediation_hint).toMatch(/terraform providers lock/);
  });

  describe("an undatable HashiCorp entry in a lock changed after the breach", () => {
    const random = `provider "registry.terraform.io/hashicorp/random" {\n  version = "3.8.1"\n  hashes = ["h1:a=", "h1:b="]\n}\n`;
    it.each([
      [
        "a commit on 5 December",
        "2026-12-05T00:00:00Z",
        [`arkwarden:${LOCK_FILE_CHANGED_AFTER_BREACH}`],
      ],
      [
        "a commit after it",
        "2026-12-20T10:00:00+00:00",
        [`arkwarden:${LOCK_FILE_CHANGED_AFTER_BREACH}`],
      ],
      ["a commit before it", "2026-12-04T23:59:59Z", []],
      ["no commit date", null, []],
      ["an unparseable date", "last week", []],
    ])("%s", (_n, date, expected) => {
      const r = run([ROOT], { "infra/.terraform.lock.hcl": random }, { commitDateOf: () => date });
      expect(r.concerns.map((c) => c.rule_id)).toEqual(expected);
    });

    it("is advisory, one finding per lock file, and lists each entry", () => {
      const lock = `${random}\nprovider "registry.terraform.io/hashicorp/null" {\n  version = "3.2.5"\n  hashes = ["h1:a=", "h1:b="]\n}\n`;
      const r = run(
        [ROOT],
        { "infra/.terraform.lock.hcl": lock },
        { commitDateOf: () => "2026-12-09T00:00:00Z" },
      );
      expect(r.concerns).toHaveLength(1);
      expect(r.concerns[0]?.severity).toBe("low");
      expect(r.concerns[0]?.evidence).toMatch(/hashicorp\/random 3\.8\.1/);
      expect(r.concerns[0]?.evidence).toMatch(/hashicorp\/null 3\.2\.5/);
    });

    it("does not date-check an entry the shipped table can already judge", () => {
      const r = run(
        [ROOT],
        { "infra/.terraform.lock.hcl": aws("6.75.0", MANY) },
        { commitDateOf: () => "2026-12-09T00:00:00Z" },
      );
      expect(r.concerns).toEqual([]);
    });
  });
});
