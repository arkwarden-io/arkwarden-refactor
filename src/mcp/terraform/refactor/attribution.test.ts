import { describe, expect, it } from "vitest";
import { attributeAddresses, attributePair } from "#app/mcp/terraform/refactor/attribution";
import type { SourceFile } from "#app/mcp/terraform/tree";

describe("attributeAddresses", () => {
  it("prefixes module-dir resources with their single caller, leaves root bare", () => {
    const files: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "storage" { source = "./modules/storage" }`,
      },
      {
        path: "modules/storage/main.tf",
        hcl: `resource "aws_s3_bucket" "logs" {}`,
      },
      { path: "vpc.tf", hcl: `resource "aws_vpc" "main" {}` },
    ];
    const { resources, ambiguous } = attributeAddresses(files);
    expect(ambiguous).toEqual([]);
    expect(resources.map((r) => r.address).sort()).toEqual([
      "aws_vpc.main",
      "module.storage.aws_s3_bucket.logs",
    ]);
  });

  it("expands a module ONCE PER CALLER rather than refusing to attribute it (G14)", () => {
    // Two calls of one module are two real objects at two real addresses, not an
    // ambiguity. Refusing them — the previous behaviour — made the commonest
    // shape there is (one module shared across environments) unprovable, which
    // is to say it made the primary use case unprovable.
    const files: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "a" { source = "./m" }\nmodule "b" { source = "./m" }`,
      },
      { path: "m/x.tf", hcl: `resource "aws_x" "y" {}` },
    ];
    const { resources, ambiguous } = attributeAddresses(files);
    expect(ambiguous).toEqual([]);
    expect(resources.map((r) => r.address).sort()).toEqual([
      "module.a.aws_x.y",
      "module.b.aws_x.y",
    ]);
  });

  it("scopes the address space to the ROOT MODULE, because state is scoped that way", () => {
    // The identical address string under two roots names two different objects
    // in two different state files. Flattening them would let a `moved {}` block
    // in one root appear to cover a relocation in the other.
    const files: SourceFile[] = [
      { path: "env/dev/main.tf", hcl: `module "data" { source = "../../m" }` },
      { path: "env/prod/main.tf", hcl: `module "data" { source = "../../m" }` },
      { path: "m/x.tf", hcl: `resource "aws_x" "y" {}` },
    ];
    const { resources, roots } = attributeAddresses(files);
    expect(roots).toEqual(["env/dev", "env/prod"]);
    expect(resources.map((r) => `${r.root}:${r.address}`).sort()).toEqual([
      "env/dev:module.data.aws_x.y",
      "env/prod:module.data.aws_x.y",
    ]);
  });

  it("resolves a `moved {}` block inside a module once per caller, with that caller's prefix", () => {
    const files: SourceFile[] = [
      { path: "main.tf", hcl: `module "a" { source = "./m" }\nmodule "b" { source = "./m" }` },
      {
        path: "m/x.tf",
        hcl: `resource "aws_x" "this" {}\nmoved { from = aws_x.old  to = aws_x.this }`,
      },
    ];
    expect(attributeAddresses(files).moved).toEqual([
      { root: ".", from: "module.a.aws_x.old", to: "module.a.aws_x.this" },
      { root: ".", from: "module.b.aws_x.old", to: "module.b.aws_x.this" },
    ]);
  });

  it("refuses to walk a module call cycle, and says so rather than looping", () => {
    const files: SourceFile[] = [
      { path: "main.tf", hcl: `module "a" { source = "./m" }` },
      { path: "m/x.tf", hcl: `module "back" { source = "../m2" }` },
      { path: "m2/y.tf", hcl: `module "loop" { source = "../m" }` },
    ];
    const { ambiguous } = attributeAddresses(files);
    expect(ambiguous.join(" ")).toMatch(/module call cycle/);
  });

  it("attributePair treats a directory either tree instantiates as a module in BOTH", () => {
    // ma-04 in miniature: `m/` sits in the repo uncalled before the refactor and
    // is instantiated after it. Read alone the before tree has no reason to think
    // `m/` is a module, so its resource becomes a root of its own — and the
    // refactor then reads as having DELETED it.
    const moduleFile: SourceFile = { path: "m/x.tf", hcl: `resource "aws_x" "this" {}` };
    const beforeFiles = [{ path: "main.tf", hcl: `resource "aws_x" "y" {}` }, moduleFile];
    const afterFiles = [{ path: "main.tf", hcl: `module "a" { source = "./m" }` }, moduleFile];

    expect(
      attributeAddresses(beforeFiles)
        .resources.map((r) => r.address)
        .sort(),
    ).toEqual(["aws_x.this", "aws_x.y"]);
    const { before, after } = attributePair(beforeFiles, afterFiles);
    expect(before.resources.map((r) => r.address)).toEqual(["aws_x.y"]);
    expect(before.uninstantiated).toEqual(["m"]);
    expect(after.resources.map((r) => r.address)).toEqual(["module.a.aws_x.this"]);
  });

  it("resolves a git call through fetched content, symmetrically in both trees (b.1)", () => {
    // the b.1 shape: an inline resource replaced by an org-repo `git::` module
    // call. The fetched content is injected into BOTH trees; in the before tree
    // (which does not call it) it is an excluded module dir, never a root.
    const src = "git::https://github.com/acme/mods.git//s3?ref=abc123";
    const fetchedDir = ".terraform/modules/s3/s3";
    const fetched = {
      files: [
        { path: `${fetchedDir}/main.tf`, hcl: `resource "aws_s3_bucket" "this" {}` },
      ] as SourceFile[],
      bySource: new Map([[src, fetchedDir]]),
      dirs: new Set([fetchedDir]),
    };
    const beforeFiles = [{ path: "main.tf", hcl: `resource "aws_s3_bucket" "logs" {}` }];
    const afterFiles = [{ path: "main.tf", hcl: `module "s3" { source = "${src}" }` }];

    const { before, after } = attributePair(beforeFiles, afterFiles, fetched);
    expect(before.resources.map((r) => r.address)).toEqual(["aws_s3_bucket.logs"]);
    expect(after.resources.map((r) => r.address)).toEqual(["module.s3.aws_s3_bucket.this"]);
    // fetched-but-uncalled shows as uninstantiated (the tool filters it out of
    // its report); it must never surface as a root full of "added" resources.
    expect(before.roots).toEqual(["."]);
    expect(after.roots).toEqual(["."]);
  });

  it("does NOT resolve a git call whose source string has no fetched entry (ref drift)", () => {
    // a ref change between the trees means different content; resolving either
    // side to the one fetched dir would wash a real change out as a no-op.
    const fetched = {
      files: [
        { path: ".terraform/modules/s3/main.tf", hcl: `resource "aws_x" "this" {}` },
      ] as SourceFile[],
      bySource: new Map([["git::https://h/m.git?ref=abc", ".terraform/modules/s3"]]),
      dirs: new Set([".terraform/modules/s3"]),
    };
    const files = [{ path: "main.tf", hcl: `module "s3" { source = "git::https://h/m.git?ref=OTHER" }` }];
    const { after } = attributePair([], files, fetched);
    expect(after.resources).toEqual([]);
  });
});

// --- computeEquivalence (the heart of the proof) ------------------------------
