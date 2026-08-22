import { describe, expect, it } from "vitest";
import type { SourceFile } from "#app/mcp/terraform/tree";
import {
  classifyConstraintChange,
  findConstraintChanges,
  guardVersionConstraints,
  majorsAdmitted,
  pinnedMajor,
  spansMajors,
} from "#app/mcp/terraform/versionGuard";

/** a one-file tree declaring `required_providers` with the given aws constraint. */
const providerTree = (version: string | null): SourceFile[] => [
  {
    path: "versions.tf",
    hcl: `terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
${version === null ? "" : `      version = "${version}"\n`}    }
  }
}`,
  },
];

const moduleTree = (version: string | null): SourceFile[] => [
  {
    path: "main.tf",
    hcl: `module "vpc" {
  source = "terraform-aws-modules/vpc/aws"
${version === null ? "" : `  version = "${version}"\n`}}`,
  },
];

describe("majorsAdmitted", () => {
  it.each([
    ["~> 5.0", [5]],
    ["~> 5", [5]],
    // the case a naive `N.0.0` probe reports as admitting NOTHING: `~> 5.1.2`
    // is >=5.1.2 <5.2.0, which contains neither 5.0.0 nor 5.9999.x. Reporting
    // [] would read as "does not float" — the guard failing open on a pin.
    ["~> 5.1.2", [5]],
    ["5.1.2", [5]],
    ["= 5.1.2", [5]],
    [">= 4.0, < 5.0", [4]],
  ])("%s is confined to %j", (constraint, expected) => {
    expect(majorsAdmitted(constraint)).toEqual(expected);
    expect(spansMajors(constraint)).toBe(false);
    expect(pinnedMajor(constraint)).toBe(expected[0]);
  });

  // A zero floor admits ONE MORE major than the probe ceiling's numeric value
  // (0 through 40 is 41 members), so a shared probe that bounds the collected
  // COUNT by that same constant drops the top of the range on exactly this
  // input — and only this input, which is why nothing else notices.
  it("probes the full range when the floor is major 0", () => {
    const wide = majorsAdmitted(">= 0.12");
    const above = majorsAdmitted(">= 1.0");
    expect(wide?.at(0)).toBe(0);
    expect(wide?.at(-1)).toBe(above?.at(-1));
    expect(wide).toEqual([...(above ?? [])].concat(0).sort((a, b) => a - b));
  });

  it.each([">= 4.0", ">= 5.1", ">= 4.0, < 6.0", "> 3.2"])("%s spans majors", (constraint) => {
    expect(spansMajors(constraint)).toBe(true);
    expect(pinnedMajor(constraint)).toBeNull();
  });

  it("returns null for an absent or unparseable constraint", () => {
    for (const c of [null, undefined, "", "   ", "latest", "not-a-version"]) {
      expect(majorsAdmitted(c)).toBeNull();
      // and an unknown constraint must not read as floating — the guard
      // refuses on what it establishes, never on what it failed to parse.
      expect(spansMajors(c)).toBe(false);
    }
  });
});

describe("classifyConstraintChange", () => {
  it.each([
    ["~> 5.0", "~> 5.2", "same-major"],
    ["~> 5.0", "~> 6.0", "crosses-major"],
    // direction is not considered: a downgrade crosses exactly as much
    // interface as the upgrade, and "it went down" is not evidence anyone looked.
    ["~> 6.0", "~> 5.0", "crosses-major"],
    ["5.1.2", "6.0.0", "crosses-major"],
    ["~> 5.0", ">= 5.0", "floats-major"],
    // removing the constraint IS the floating case — an unpinned provider
    // resolves to whatever is newest.
    ["~> 5.0", null, "floats-major"],
    [null, "~> 5.0", "added"],
    [null, ">= 4.0", "floats-major"],
    ["garbage", "~> 5.0", "unknown"],
    ["~> 5.0", "garbage", "unknown"],
  ])("%s → %s is %s", (before, after, expected) => {
    expect(classifyConstraintChange(before, after)).toBe(expected);
  });
});

describe("findConstraintChanges", () => {
  it("reports a provider constraint that moved", () => {
    const changes = findConstraintChanges(providerTree("~> 5.0"), providerTree("~> 6.0"));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: "provider",
      name: "aws",
      source: "hashicorp/aws",
      before: "~> 5.0",
      after: "~> 6.0",
      verdict: "crosses-major",
    });
  });

  it("reports a registry module constraint that moved", () => {
    const changes = findConstraintChanges(moduleTree("5.1.2"), moduleTree("6.0.0"));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "module", name: "vpc", verdict: "crosses-major" });
  });

  it("says nothing when the constraint did not change", () => {
    expect(findConstraintChanges(providerTree("~> 5.0"), providerTree("~> 5.0"))).toEqual([]);
  });

  it("says nothing about a provider that is NEW in the after tree", () => {
    // there was no constraint to move, so nothing crossed anything. Adding a
    // pinned provider is the behaviour the product encourages.
    expect(findConstraintChanges([], providerTree("~> 6.0"))).toEqual([]);
  });

  it("ignores a git module's ?ref — a ref has no major to cross", () => {
    // git modules pin through `?ref=`, which is classifyRef's job and has
    // entirely different semantics. Treating a tag as a version constraint
    // would report `kms-v0.1.0` → `kms-v0.2.0` as a version change it is not
    // equipped to judge.
    const git = (ref: string): SourceFile[] => [
      {
        path: "main.tf",
        hcl: `module "kms" {\n  source = "git::https://github.com/org/mod.git//kms?ref=${ref}"\n}`,
      },
    ];
    expect(findConstraintChanges(git("v1.0.0"), git("v2.0.0"))).toEqual([]);
  });
});

describe("guardVersionConstraints", () => {
  it("blocks a constraint that starts floating across majors", () => {
    const v = guardVersionConstraints(providerTree("~> 5.0"), providerTree(">= 5.0"));
    expect(v.blocked).toBe(true);
    expect(v.floating).toHaveLength(1);
    expect(v.reasons.join(" ")).toMatch(/more than one major/);
  });

  it("blocks a constraint that was removed entirely", () => {
    expect(guardVersionConstraints(providerTree("~> 5.0"), providerTree(null)).blocked).toBe(true);
  });

  it("flags a major crossing as needs-human, and does NOT block outright", () => {
    // the distinction the guard exists to draw: a major bump is legitimate,
    // valuable work that simply is not autonomous. Collapsing it into the
    // blocked case would make the guard obstructive and get it switched off.
    const v = guardVersionConstraints(providerTree("~> 5.0"), providerTree("~> 6.0"));
    expect(v.blocked).toBe(false);
    expect(v.needsHuman).toBe(true);
    expect(v.crossing).toHaveLength(1);
    expect(v.reasons.join(" ")).toMatch(/crosses a major/);
  });

  it("is silent on a minor bump", () => {
    const v = guardVersionConstraints(providerTree("~> 5.0"), providerTree("~> 5.2"));
    expect(v.blocked).toBe(false);
    expect(v.needsHuman).toBe(false);
    expect(v.reasons).toEqual([]);
  });

  it("is silent on a tree with no version constraints at all", () => {
    const v = guardVersionConstraints([], []);
    expect(v.blocked).toBe(false);
    expect(v.needsHuman).toBe(false);
    expect(v.changes).toEqual([]);
  });
});
