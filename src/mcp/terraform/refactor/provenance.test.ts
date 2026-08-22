import { describe, expect, it } from "vitest";
import { collectModuleProvenance } from "#app/mcp/terraform/refactor/provenance";
import type { SourceFile } from "#app/mcp/terraform/tree";

describe("collectModuleProvenance", () => {
  const SHA = "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c";

  it("records external modules with their pin status and skips local modules", () => {
    const files: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.1.2"
}
module "unpinned" {
  source = "terraform-aws-modules/s3-bucket/aws"
}
module "house" {
  source = "./modules/logging"
}
module "gitmod" {
  source = "git::https://github.com/org/mod.git?ref=${SHA}"
}
`,
      },
    ];
    expect(collectModuleProvenance(files)).toEqual([
      {
        name: "vpc",
        source: "terraform-aws-modules/vpc/aws",
        version: "5.1.2",
        kind: "registry",
        ref_kind: "none",
        pinned: true,
      },
      {
        name: "unpinned",
        source: "terraform-aws-modules/s3-bucket/aws",
        version: null,
        kind: "registry",
        ref_kind: "none",
        pinned: false,
      },
      {
        name: "gitmod",
        source: `git::https://github.com/org/mod.git?ref=${SHA}`,
        version: SHA,
        kind: "git",
        ref_kind: "sha",
        pinned: true,
      },
    ]);
  });

  // The mb-02 defect, at unit level. `pinned` goes into the SIGNED evidence
  // bundle, so each of these was a bundle asserting something untrue: a branch
  // ref and a floating constraint both resolve to different module code
  // tomorrow, which is the precise thing pinning exists to prevent.
  it.each([
    ["a branch ref does not pin", `git::https://github.com/org/mod.git?ref=main`, "branch", false],
    ["a git source with no ref does not pin", "git::https://github.com/org/mod.git", "none", false],
    ["a semver tag pins", "git::https://github.com/org/mod.git?ref=v1.2.0", "tag", true],
    [
      "a component-scoped tag pins",
      "git::https://github.com/org/mod.git?ref=kms-v0.1.0",
      "tag",
      true,
    ],
    [
      "an unrecognisable ref does not pin — shape cannot settle tag vs branch",
      "git::https://github.com/org/mod.git?ref=release-2024",
      "unknown",
      false,
    ],
  ])("%s", (_label, source, refKind, pinned) => {
    const [record] = collectModuleProvenance([
      { path: "main.tf", hcl: `module "m" {\n  source = "${source}"\n}` },
    ]);
    expect(record?.ref_kind).toBe(refKind);
    expect(record?.pinned).toBe(pinned);
  });

  it("a floating registry constraint is recorded, and is not a pin", () => {
    const [record] = collectModuleProvenance([
      {
        path: "main.tf",
        hcl: `module "vpc" {\n  source = "terraform-aws-modules/vpc/aws"\n  version = "~> 5.0"\n}`,
      },
    ]);
    // the constraint is still REPORTED — a reader needs to see what was written.
    // What it must not do is claim the module is pinned.
    expect(record?.version).toBe("~> 5.0");
    expect(record?.pinned).toBe(false);
  });
});
