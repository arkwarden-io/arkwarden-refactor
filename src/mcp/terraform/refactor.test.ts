import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceFile } from "#app/mcp/terraform/tree";

// Unwrap the ToolResult envelope so tests assert on the raw object a tool
// returns instead of decoding the encoded MCP text content (mirrors
// moduleExtraction.test.ts).
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});

// Stub the terraform fmt/validate subprocesses so the git-backed tool tests stay
// fast and deterministic (no `terraform init` network/provider dependency). The
// structural equivalence logic under test is independent of these — they only
// affect the `validate_passed`/`fmt_clean` fields, which these tests don't assert.
vi.mock("#app/mcp/terraform/scanners", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/scanners")>();
  return {
    ...actual,
    scanFmt: () => ({ source: "terraform-fmt", ran: false, concerns: [] }),
    scanValidate: () => ({
      source: "terraform-validate",
      ran: false,
      concerns: [],
    }),
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import {
  attributeAddresses,
  attributePair,
  collectModuleProvenance,
  computeEquivalence,
  generateMovedBlocks,
  type Multiplicity,
  PROPOSED_UNPROVEN_BANNER,
  PROPOSED_UNPROVEN_LABEL,
  parseMovedBlocks,
  parseMultiplicity,
  type ResourceRef,
  sameMultiplicity,
  sameMultiplicityLevels,
} from "#app/mcp/terraform/refactor";
import { TerraformEquivalenceCheckTool } from "#app/mcp/terraform/tools/equivalenceCheck";
import { TerraformGenerateMovedTool } from "#app/mcp/terraform/tools/generateMoved";
import { initToolState } from "#app/toolState";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// `root: ""` is the single-root case these unit tests exercise. The address
// space is per-root (see ResourceRef.root); one shared empty root keeps every
// address in a single comparable namespace, exactly as a one-configuration repo
// does. Cross-root behaviour has its own tests below.
const ref = (
  address: string,
  argNames: string[] = [],
  multiplicity: Multiplicity[] = [],
  root = "",
): ResourceRef => {
  const key = address.replace(/^(?:module\.[^.]+\.)+/, "").replace(/\[[^\]]*\]$/, "");
  const [type = "", name = ""] = key.split(".");
  return { root, address, key, type, name, argNames, multiplicity };
};

// --- parseMovedBlocks ---------------------------------------------------------

describe("parseMovedBlocks", () => {
  it("parses from/to addresses (root → module)", () => {
    const hcl = `
moved {
  from = aws_s3_bucket.logs
  to   = module.storage.aws_s3_bucket.logs
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
    ]);
  });

  it("parses indexed target addresses and multiple blocks", () => {
    const hcl = `
moved { from = aws_instance.a  to = module.ec2.aws_instance.a }
moved {
  from = module.security_group.aws_security_group.sg
  to   = module.web.aws_security_group.this[0]
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([
      { from: "aws_instance.a", to: "module.ec2.aws_instance.a" },
      {
        from: "module.security_group.aws_security_group.sg",
        to: "module.web.aws_security_group.this[0]",
      },
    ]);
  });

  it("skips an incomplete block (missing to) and ignores commented braces", () => {
    const hcl = `
moved {
  from = aws_s3_bucket.logs
  # to is intentionally missing
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([]);
  });
});

// --- generateMovedBlocks ------------------------------------------------------

describe("generateMovedBlocks", () => {
  it("maps each root address into the target module, exhaustively", () => {
    const { hcl, expected_moves } = generateMovedBlocks(
      ["aws_s3_bucket.logs", "aws_s3_bucket_policy.logs"],
      "storage",
    );
    expect(expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
      {
        from: "aws_s3_bucket_policy.logs",
        to: "module.storage.aws_s3_bucket_policy.logs",
      },
    ]);
    expect(hcl).toContain("from = aws_s3_bucket.logs");
    expect(hcl).toContain("to   = module.storage.aws_s3_bucket.logs");
  });

  it("strips an existing module prefix for module→module relocation", () => {
    const { expected_moves } = generateMovedBlocks(["module.old.aws_vpc.main"], "network");
    expect(expected_moves).toEqual([
      { from: "module.old.aws_vpc.main", to: "module.network.aws_vpc.main" },
    ]);
  });
});

// --- attributeAddresses -------------------------------------------------------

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
});

// --- computeEquivalence (the heart of the proof) ------------------------------

describe("computeEquivalence", () => {
  const before = [
    ref("aws_s3_bucket.logs", ["bucket", "tags"]),
    ref("aws_s3_bucket_policy.logs", ["bucket", "policy"]),
    ref("aws_s3_bucket_versioning.logs", ["bucket"]),
  ];
  const afterMoved = [
    ref("module.storage.aws_s3_bucket.logs", ["bucket", "tags"]),
    ref("module.storage.aws_s3_bucket_policy.logs", ["bucket", "policy"]),
    ref("module.storage.aws_s3_bucket_versioning.logs", ["bucket"]),
  ];
  const fullMoves = [
    { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
    {
      from: "aws_s3_bucket_policy.logs",
      to: "module.storage.aws_s3_bucket_policy.logs",
    },
    {
      from: "aws_s3_bucket_versioning.logs",
      to: "module.storage.aws_s3_bucket_versioning.logs",
    },
  ];

  it("proves equivalence when every relocation has a moved block (the happy path)", () => {
    const r = computeEquivalence(before, afterMoved, fullMoves);
    expect(r.equivalent).toBe(true);
    expect(r.resource_set_equivalent).toBe(true);
    expect(r.arg_names_equivalent).toBe(true);
    expect(r.moves_exhaustive).toBe(true);
    expect(r.moves_detected).toBe(3);
    expect(r.uncovered_moves).toEqual([]);
    expect(r.spurious_moved_blocks).toEqual([]);
  });

  it("HARD-FAILS when a single moved block is missing (the #1 risk: silent destroy/recreate)", () => {
    const r = computeEquivalence(before, afterMoved, fullMoves.slice(0, 2));
    expect(r.moves_exhaustive).toBe(false);
    expect(r.equivalent).toBe(false);
    expect(r.uncovered_moves).toEqual([
      {
        from: "aws_s3_bucket_versioning.logs",
        to: "module.storage.aws_s3_bucket_versioning.logs",
      },
    ]);
    expect(r.reasons.join(" ")).toMatch(/DESTROY and RECREATE/);
  });

  it("flags a moved block whose `to` points at the wrong address as both uncovered and spurious", () => {
    const wrong = [
      fullMoves[0]!,
      fullMoves[1]!,
      {
        from: "aws_s3_bucket_versioning.logs",
        to: "module.WRONG.aws_s3_bucket_versioning.logs",
      },
    ];
    const r = computeEquivalence(before, afterMoved, wrong);
    expect(r.moves_exhaustive).toBe(false);
    expect(r.uncovered_moves[0]?.to).toBe("module.storage.aws_s3_bucket_versioning.logs");
    expect(r.spurious_moved_blocks[0]?.to).toBe("module.WRONG.aws_s3_bucket_versioning.logs");
    expect(r.equivalent).toBe(false);
  });

  it("rejects a refactor that GAINED a resource (b.4 'adopting a module adds a KMS key' is NOT equivalence)", () => {
    const afterPlusKms = [...afterMoved, ref("module.storage.aws_kms_key.this", ["description"])];
    const r = computeEquivalence(before, afterPlusKms, fullMoves);
    expect(r.resource_set_equivalent).toBe(false);
    expect(r.resource_set_diff.added).toEqual(["aws_kms_key.this"]);
    expect(r.equivalent).toBe(false);
  });

  it("rejects a refactor that LOST a resource (finding-laundering by deletion)", () => {
    const r = computeEquivalence(before, afterMoved.slice(0, 2), fullMoves.slice(0, 2));
    expect(r.resource_set_equivalent).toBe(false);
    expect(r.resource_set_diff.removed).toEqual(["aws_s3_bucket_versioning.logs"]);
    expect(r.equivalent).toBe(false);
  });

  it("catches per-resource argument drift", () => {
    const afterArgDrift = [
      ref("module.storage.aws_s3_bucket.logs", ["bucket"]), // dropped `tags`
      ref("module.storage.aws_s3_bucket_policy.logs", ["bucket", "policy"]),
      ref("module.storage.aws_s3_bucket_versioning.logs", ["bucket"]),
    ];
    const r = computeEquivalence(before, afterArgDrift, fullMoves);
    expect(r.arg_names_equivalent).toBe(false);
    expect(r.arg_diffs).toContainEqual({
      resource: "aws_s3_bucket.logs",
      added: [],
      removed: ["tags"],
    });
    expect(r.equivalent).toBe(false);
  });

  it("an in-place change with no relocation is vacuously equivalent (no moves, no drift)", () => {
    const r = computeEquivalence(before, before, []);
    expect(r.moves_detected).toBe(0);
    expect(r.moves_exhaustive).toBe(true);
    expect(r.equivalent).toBe(true);
  });

  it("reports ambiguous attribution as incomplete (never a false equivalence claim)", () => {
    const r = computeEquivalence(before, afterMoved, fullMoves, ["m:aws_x.y"]);
    expect(r.equivalent).toBe(false);
    expect(r.ambiguous).toEqual(["m:aws_x.y"]);
  });
});

// --- G14: the correspondence, and what the `moved` blocks are allowed to do ---

describe("computeEquivalence — moved blocks DRIVE the correspondence (G14)", () => {
  it("proves an extraction that RENAMES the resource, which a key-driven read cannot", () => {
    // The canonical M-A shape: a module names its resource `this`, so the
    // logical key changes. Pairing by key reports one resource lost, one
    // gained, and the covering block as spurious — all three wrong.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket", "tags"])],
      [ref("module.data.aws_s3_bucket.this", ["bucket", "tags"])],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" }],
    );
    expect(r.verdict).toBe("proven");
    expect(r.resource_set_diff).toEqual({ added: [], removed: [] });
    expect(r.spurious_moved_blocks).toEqual([]);
    expect(r.expected_moves).toEqual([
      { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" },
    ]);
  });

  it("still compares the arguments of a pair the blocks established — no laundering", () => {
    // The block decides WHICH resource became which. It does not excuse the
    // resource from the rest of the proof.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket", "tags"])],
      [ref("module.data.aws_s3_bucket.this", ["bucket"])],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" }],
    );
    expect(r.verdict).toBe("declined");
    expect(r.arg_diffs).toEqual([{ resource: "aws_s3_bucket.data", added: [], removed: ["tags"] }]);
  });

  it("still compares MULTIPLICITY of a pair the blocks established", () => {
    const forEach = [{ kind: "for_each" as const, expression: "local.buckets" }];
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach)],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], [])],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" }],
    );
    expect(r.multiplicity_preserved).toBe(false);
    expect(r.verdict).toBe("declined");
  });

  it("REFUSES a block that changes the resource type — that is a replacement", () => {
    // Terraform rejects this outright. Honouring it would let a bogus block
    // launder a destroy-and-create into a relocation, which is precisely the
    // failure this whole proof exists to prevent.
    const bad = { from: "aws_s3_bucket.data", to: "aws_s3_bucket_v2.data" };
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket_v2.data")],
      [bad],
    );
    expect(r.illegal_moves).toEqual([bad]);
    expect(r.verdict).toBe("declined");
    expect(r.reasons.join(" ")).toMatch(/change the resource TYPE/);
    expect(r.resource_set_diff).toEqual({
      added: ["aws_s3_bucket_v2.data"],
      removed: ["aws_s3_bucket.data"],
    });
  });

  it("carries a whole module call in one block, instead of reading it as N uncovered moves", () => {
    // Renaming a module call is the commonest refactor there is, and it is one
    // line. Read as a resource move it looked like every resource inside had
    // lost its coverage.
    const r = computeEquivalence(
      [ref("module.old.aws_s3_bucket.this"), ref("module.old.aws_s3_bucket_versioning.this")],
      [ref("module.new.aws_s3_bucket.this"), ref("module.new.aws_s3_bucket_versioning.this")],
      [{ from: "module.old", to: "module.new" }],
    );
    expect(r.verdict).toBe("proven");
    expect(r.moves_detected).toBe(2);
    expect(r.uncovered_moves).toEqual([]);
    expect(r.spurious_moved_blocks).toEqual([]);
  });

  it("follows a CHAIN of blocks to where the resource actually ends up", () => {
    // A module that keeps its historical `moved` blocks accumulates chains.
    // Stopping at the first hop would report the final address as uncovered and
    // hard-fail a correct configuration.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.a")],
      [ref("aws_s3_bucket.c")],
      [
        { from: "aws_s3_bucket.a", to: "aws_s3_bucket.b" },
        { from: "aws_s3_bucket.b", to: "aws_s3_bucket.c" },
      ],
    );
    expect(r.verdict).toBe("proven");
    expect(r.expected_moves).toEqual([{ from: "aws_s3_bucket.a", to: "aws_s3_bucket.c" }]);
  });

  it("collapses instance-keyed blocks onto the one relocation they describe", () => {
    // A `for_each` migration writes one block per key. They are not two
    // destinations for one source, and must not be read as an ambiguity.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("module.data.aws_s3_bucket.this")],
      [
        { from: 'aws_s3_bucket.data["logs"]', to: 'module.data.aws_s3_bucket.this["logs"]' },
        { from: 'aws_s3_bucket.data["docs"]', to: 'module.data.aws_s3_bucket.this["docs"]' },
      ],
    );
    expect(r.verdict).toBe("proven");
    expect(r.spurious_moved_blocks).toEqual([]);
  });

  it("is UNVERIFIABLE when two blocks claim the same source, never a pick", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket.data")],
      [
        { from: "aws_s3_bucket.data", to: "module.a.aws_s3_bucket.this" },
        { from: "aws_s3_bucket.data", to: "module.b.aws_s3_bucket.this" },
      ],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.reasons.join(" ")).toMatch(/declares 2 destinations/);
  });

  it("does not pair across ROOTS — two states are not one address space", () => {
    // Relocating a resource from one root module to another is a destroy and a
    // create. `moved {}` cannot express it, and neither can this.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], [], "env/dev")],
      [ref("aws_s3_bucket.data", ["bucket"], [], "env/prod")],
      [],
    );
    expect(r.verdict).toBe("declined");
    expect(r.resource_set_diff).toEqual({
      added: ["aws_s3_bucket.data"],
      removed: ["aws_s3_bucket.data"],
    });
  });

  it("does not report a block that was ALREADY in the before tree as spurious", () => {
    // A historical block did its work in an earlier commit and relocates
    // nothing now. Reporting every one of them on every run is noise that
    // teaches a reviewer to stop reading the field.
    const historical = { from: "aws_s3_bucket.ancient", to: "aws_s3_bucket.data" };
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket.data")],
      [historical],
      [],
      undefined,
      { priorMoved: [historical] },
    );
    expect(r.spurious_moved_blocks).toEqual([]);
    expect(r.verdict).toBe("proven");
  });

  it("reports a NEW block pointing at an address that does not exist", () => {
    const typo = { from: "aws_s3_bucket.data", to: "module.typo.aws_s3_bucket.this" };
    const r = computeEquivalence([ref("aws_s3_bucket.data")], [ref("aws_s3_bucket.data")], [typo]);
    expect(r.spurious_moved_blocks).toEqual([typo]);
  });
});

// --- module provenance (C3) ---------------------------------------------------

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

describe("proposed — unproven primitive (C4)", () => {
  it("exposes a stable label and an unmissable, honest banner", () => {
    expect(PROPOSED_UNPROVEN_LABEL).toBe("proposed-unproven");
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/\[!CAUTION\]/);
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/proposed — unproven/);
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/review the plan yourself/i);
  });
});

// --- tool integration (git-backed before-tree) -------------------------------

function git(cwd: string, args: string): void {
  try {
    // stderr captured, not discarded: these fixtures are the second of the two
    // blockers parking the Stryker job (see .github/workflows/mutation.yml) —
    // `git add -A` fails inside its sandbox and `stdio: "ignore"` meant the only
    // evidence was "Command failed", with git's own reason thrown away. Whoever
    // picks that up when Stryker supports TS 7 should get the cause, not a
    // debugging session.
    execSync(`git ${args}`, { cwd, stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string }).stderr;
    const detail = stderr ? `: ${String(stderr).trim()}` : "";
    throw new Error(`git ${args} failed in ${cwd}${detail}`);
  }
}

function makeRepo(beforeFiles: Record<string, string>): {
  dir: string;
  baseSha: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-refactor-"));
  tempDirs.push(dir);
  git(dir, "init -q");
  git(dir, "config user.email t@t.t");
  git(dir, "config user.name t");
  git(dir, "config commit.gpgsign false");
  for (const [rel, content] of Object.entries(beforeFiles)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, "add -A");
  git(dir, "commit -q -m before");
  const baseSha = execSync("git rev-parse HEAD", {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  return { dir, baseSha };
}

function writeFiles(dir: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    if (content === null) {
      rmSync(abs, { force: true });
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function localCtx(dir: string, baseSha: string): LocalToolContext {
  return {
    payload: { cwd: dir },
    toolState: {
      ...initToolState({ progressComment: undefined }),
      initialHead: { kind: "detached", sha: baseSha },
    },
    tmpdir: dir,
  } as unknown as LocalToolContext;
}

type ToolFn = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

describe("terraform_equivalence_check (tool, git-backed)", () => {
  it("records the verdict and blocks when a moved block is missing (terraform-independent)", async () => {
    // before: three S3 resources at root.
    const beforeMain = `resource "aws_s3_bucket" "logs" {}
resource "aws_s3_bucket_policy" "logs" {}
resource "aws_s3_bucket_versioning" "logs" {}
`;
    const { dir, baseSha } = makeRepo({ "main.tf": beforeMain });
    // after: all three moved into module.storage, but only TWO moved blocks.
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
moved { from = aws_s3_bucket_policy.logs  to = module.storage.aws_s3_bucket_policy.logs }
`,
      "modules/storage/main.tf": beforeMain,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    expect(out.moves_exhaustive).toBe(false);
    expect(out.equivalent).toBe(false);
    expect(out.uncovered_moves).toEqual([
      {
        // the repo's single root — an uncovered move is only actionable if you
        // know WHICH configuration it is uncovered in.
        root: ".",
        from: "aws_s3_bucket_versioning.logs",
        to: "module.storage.aws_s3_bucket_versioning.logs",
      },
    ]);
    // the verdict is recorded for the push-time guardrail.
    expect(ctx.toolState.scanSession?.refactorEquivalence?.equivalent).toBe(false);
    expect(ctx.toolState.scanSession?.refactorEquivalence?.uncovered_moves).toHaveLength(1);
  });

  it("detects a complete relocation as structurally equivalent (resource set + moves)", async () => {
    const beforeMain = `resource "aws_s3_bucket" "logs" {}
resource "aws_s3_bucket_policy" "logs" {}
`;
    const { dir, baseSha } = makeRepo({ "main.tf": beforeMain });
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
moved { from = aws_s3_bucket_policy.logs  to = module.storage.aws_s3_bucket_policy.logs }
`,
      "modules/storage/main.tf": beforeMain,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    // structural invariants hold regardless of whether terraform is installed.
    expect(out.resource_set_equivalent).toBe(true);
    expect(out.arg_names_equivalent).toBe(true);
    expect(out.moves_exhaustive).toBe(true);
    expect(out.moves_detected).toBe(2);
    expect(ctx.toolState.scanSession?.refactorEquivalence).toBeDefined();
  });

  it("degrades to a no_baseline skip when the run-start commit is unknown", async () => {
    const { dir } = makeRepo({
      "main.tf": `resource "aws_s3_bucket" "logs" {}`,
    });
    const ctx = {
      payload: { cwd: dir },
      toolState: initToolState({ progressComment: undefined }),
      tmpdir: dir,
    } as unknown as LocalToolContext;
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});
    expect(out.ok).toBe(false);
    expect(out.code).toBe("no_baseline");
  });
});

describe("terraform_equivalence_check (combined Remediate+Refactor baseline)", () => {
  it("measures the refactor against the COMMITTED fix, not the run-start commit", async () => {
    // run-start: a single bucket with no encryption.
    const before = `resource "aws_s3_bucket" "logs" {\n  bucket = "x"\n}\n`;
    const { dir, baseSha } = makeRepo({ "main.tf": before });
    // phase 1 — the remediation fix ADDS a resource (encryption), then COMMITS.
    // This committed state is the refactor's baseline; the fix is NOT the
    // refactor's concern.
    const fixed = `resource "aws_s3_bucket" "logs" {\n  bucket = "x"\n}\nresource "aws_s3_bucket_server_side_encryption_configuration" "logs" {\n  bucket = aws_s3_bucket.logs.id\n}\n`;
    writeFiles(dir, { "main.tf": fixed });
    git(dir, "add -A");
    git(dir, "commit -q -m fix");
    // phase 2 — refactor the (fixed) resources into a module, left UNCOMMITTED.
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
moved { from = aws_s3_bucket_server_side_encryption_configuration.logs  to = module.storage.aws_s3_bucket_server_side_encryption_configuration.logs }
`,
      "modules/storage/main.tf": fixed,
    });
    const ctx = localCtx(dir, baseSha);
    ctx.toolState.selectedMode = "RemediateAndRefactor";
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    // Because the baseline is the committed fix, the fix's extra resource is part
    // of `before` — so the refactor is a clean relocation (set + arg names
    // preserved, moves exhaustive). If the baseline had wrongly been the run-start
    // commit, the encryption resource would read as ADDED and this would be false.
    expect(out.resource_set_equivalent).toBe(true);
    expect(out.arg_names_equivalent).toBe(true);
    expect(out.moves_exhaustive).toBe(true);
    expect(out.moves_detected).toBe(2);
  });

  it("refuses a vacuous pass when the refactor edits are not left uncommitted", async () => {
    // committed fix == HEAD, working tree clean: there is nothing to prove yet.
    const { dir, baseSha } = makeRepo({
      "main.tf": `resource "aws_s3_bucket" "logs" {}\n`,
    });
    const ctx = localCtx(dir, baseSha);
    ctx.toolState.selectedMode = "RemediateAndRefactor";
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});
    expect(out.ok).toBe(false);
    expect(out.code).toBe("refactor_uncommitted_required");
  });
});

describe("terraform_generate_moved (tool)", () => {
  it("returns the exhaustive mapping and ready-to-paste HCL", async () => {
    const ctx = {
      payload: {},
      toolState: initToolState({ progressComment: undefined }),
      tmpdir: ".",
    } as unknown as LocalToolContext;
    const fn = TerraformGenerateMovedTool(ctx).execute as unknown as ToolFn;
    const out = await fn({
      resources: ["aws_s3_bucket.logs"],
      to_module: "storage",
    });
    expect(out.ok).toBe(true);
    expect(out.count).toBe(1);
    expect(out.expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
    ]);
  });
});
describe("computeEquivalence — the four-value verdict (G3)", () => {
  const ref = (address: string, argNames: string[] = ["bucket"]) => ({
    root: "",
    address,
    key: address.replace(/^(?:module\.[^.]+\.)+/, ""),
    type: address.split(".").at(-2) ?? "",
    name: address.split(".").at(-1) ?? "",
    argNames,
    multiplicity: [],
  });

  it("proven: a clean relocation with its moved block", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("module.data.aws_s3_bucket.data")],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.data" }],
    );
    expect(r.verdict).toBe("proven");
    expect(r.equivalent).toBe(true);
    expect(r.plan_corroborated).toBe(false);
  });

  it("declined: an uncovered relocation is a violation we ESTABLISHED", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("module.data.aws_s3_bucket.data")],
      [],
    );
    expect(r.verdict).toBe("declined");
    expect(r.equivalent).toBe(false);
  });

  it("unverifiable: an unattributable address is NOT the same claim as declined", () => {
    // this is the whole point of G3 — the gate blocks either way, but only
    // `declined` asserts anything about the customer's infrastructure.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket.data")],
      [],
      ["module.multi[0].aws_s3_bucket.data"],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.equivalent).toBe(false);
  });

  it("a POSITIVE violation outranks unsettled evidence", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("module.data.aws_s3_bucket.data")],
      [],
      ["module.multi[0].aws_s3_bucket.x"],
    );
    expect(r.verdict).toBe("declined");
  });

  it("a clean plan corroborates without changing the verdict", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("module.data.aws_s3_bucket.data")],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.data" }],
      [],
      { moves: [], ambiguous: [], unmatchedCreates: [], unmatchedDeletes: [] },
    );
    expect(r.verdict).toBe("proven");
    expect(r.plan_corroborated).toBe(true);
    expect(r.plan_diagnosis).toEqual([]);
  });

  it("a plan-visible uncovered move declines a statically-clean refactor", () => {
    // the static check saw nothing wrong; the plan did. Defence in depth.
    const r = computeEquivalence([ref("aws_s3_bucket.data")], [ref("aws_s3_bucket.data")], [], [], {
      moves: [
        { from: "aws_s3_bucket.data", to: "module.d.aws_s3_bucket.this", unknownAttributes: [] },
      ],
      ambiguous: [],
      unmatchedCreates: [],
      unmatchedDeletes: [],
    });
    expect(r.verdict).toBe("declined");
    expect(r.plan_diagnosis[0]).toContain("missing `moved {");
  });

  it("an ambiguous plan pairing is unverifiable, never a guess", () => {
    const r = computeEquivalence([ref("aws_s3_bucket.data")], [ref("aws_s3_bucket.data")], [], [], {
      moves: [],
      ambiguous: [{ address: "aws_s3_bucket.data", candidates: ["a", "b"], reason: "two match" }],
      unmatchedCreates: [],
      unmatchedDeletes: [],
    });
    expect(r.verdict).toBe("unverifiable");
    expect(r.reasons.join(" ")).toContain("cannot be paired uniquely");
  });

  it("a real deletion in the plan is declined, not unverifiable", () => {
    const r = computeEquivalence([ref("aws_s3_bucket.data")], [ref("aws_s3_bucket.data")], [], [], {
      moves: [],
      ambiguous: [],
      unmatchedCreates: [],
      unmatchedDeletes: ["aws_s3_bucket.gone"],
    });
    expect(r.verdict).toBe("declined");
  });
});

describe("G15 — the repetition's LEVEL, not just its size", () => {
  const forEach = (at: "module" | "resource") => [
    { kind: "for_each" as const, expression: "local.buckets", at },
  ];

  it("DECLINES an unindexed block when the repetition moved onto the module call", () => {
    // The failure this exists for, and note how invisible it is elsewhere: the
    // instance count is unchanged, the arguments are unchanged, and even a
    // no-state plan is unchanged. Only the instance key's POSITION moved — and
    // `module.data.aws_s3_bucket.this` is then not an address that exists, so
    // Terraform destroys and recreates every instance. Measured against real
    // state in ma-04's must_reject-unkeyed-move tree.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach("resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], forEach("module"))],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" }],
    );
    expect(r.verdict).toBe("declined");
    expect(r.multiplicity_preserved).toBe(true); // the count really is the same
    expect(r.relevelled_repetitions).toEqual([
      {
        resource: "aws_s3_bucket.data",
        from: "aws_s3_bucket.data",
        to: "module.data.aws_s3_bucket.this",
        keyed: false,
      },
    ]);
    expect(r.reasons.join(" ")).toMatch(/DESTROY and RECREATE every instance/);
  });

  it("is UNVERIFIABLE with per-key blocks — right shape, unprovable key set", () => {
    // Per-key blocks are the only form that works, and Terraform confirms it:
    // ma-04's after/ tree plans as two no-ops against real state. What cannot be
    // proven WITHOUT evaluating `local.buckets` is that a block exists for every
    // key, and evaluating HCL is not something this floor does.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach("resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], forEach("module"))],
      [
        { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' },
        {
          from: 'aws_s3_bucket.data["artifacts"]',
          to: 'module.data["artifacts"].aws_s3_bucket.this',
        },
      ],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.relevelled_repetitions[0]?.keyed).toBe(true);
    expect(r.reasons.join(" ")).toMatch(/Corroborate with a plan/);
  });

  it("says nothing when the repetition stays at the same level", () => {
    // The other correct extraction: `for_each` stays on the resource and the
    // module call has none, so the key keeps its position and ONE unindexed
    // block covers the whole collection.
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach("resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], forEach("resource"))],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" }],
    );
    expect(r.verdict).toBe("proven");
    expect(r.relevelled_repetitions).toEqual([]);
  });

  it("abstains rather than inventing a level for an unattributed chain", () => {
    // A hand-built ref, or a bare `parseMultiplicity` result, has not been told
    // where its repetition sits. Guessing would produce a confident falsehood in
    // whichever direction the guess went.
    const bare = [{ kind: "for_each" as const, expression: "local.buckets" }];
    expect(sameMultiplicityLevels(bare, forEach("module"))).toBe(true);
    expect(sameMultiplicityLevels(forEach("resource"), forEach("module"))).toBe(false);
    expect(sameMultiplicityLevels(forEach("module"), forEach("module"))).toBe(true);
  });

  it("a CHANGED count outranks a changed level — the bigger failure is reported", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach("resource"))],
      [
        ref(
          "module.data.aws_s3_bucket.this",
          ["bucket"],
          [{ kind: "for_each", expression: "local.other", at: "module" }],
        ),
      ],
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" }],
    );
    expect(r.multiplicity_preserved).toBe(false);
    expect(r.relevelled_repetitions).toEqual([]);
    expect(r.verdict).toBe("declined");
  });
});

describe("G4 — instance multiplicity survives extraction", () => {
  const BEFORE = [
    'resource "aws_s3_bucket" "data" {',
    "  for_each = local.buckets",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation, not a JS template
    '  bucket   = "b-${each.key}"',
    "}",
  ].join("\n");

  // the CORRECT extraction: `for_each` moves onto the module CALL and the
  // resource inside the module has none. Naively demanding the resource keep its
  // own `for_each` would reject this — which is why the check is on the
  // effective chain, not on the argument.
  const AFTER_CALL = [
    'module "data" {',
    '  source   = "./modules/bucket"',
    "  for_each = local.buckets",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation, not a JS template
    '  bucket_name = "b-${each.key}"',
    "}",
  ].join("\n");
  const AFTER_MODULE = [
    'resource "aws_s3_bucket" "this" {',
    "  bucket = var.bucket_name",
    "}",
  ].join("\n");

  const tree = (rootTf: string, moduleTf: string) => [
    { path: "main.tf", hcl: rootTf },
    { path: "modules/bucket/main.tf", hcl: moduleTf },
  ];

  it("reads the resource's own for_each at root", () => {
    const { resources } = attributeAddresses([{ path: "main.tf", hcl: BEFORE }]);
    expect(resources[0]?.multiplicity).toEqual([
      { kind: "for_each", expression: "local.buckets", at: "resource" },
    ]);
  });

  it("attributes a module call's for_each to the resource inside it", () => {
    const { resources } = attributeAddresses(tree(AFTER_CALL, AFTER_MODULE));
    const inner = resources.find((r) => r.address.startsWith("module."));
    // `at: "module"` is the half of G15 that G4 alone could not see: the
    // repetition is preserved AND it has changed level, which re-addresses
    // every instance.
    expect(inner?.multiplicity).toEqual([
      { kind: "for_each", expression: "local.buckets", at: "module" },
    ]);
  });

  it("the correct extraction is PROVEN — multiplicity relocated, not lost", () => {
    const before = attributeAddresses([{ path: "main.tf", hcl: BEFORE }]).resources;
    const after = attributeAddresses(tree(AFTER_CALL, AFTER_MODULE)).resources;
    // rename the inner resource's key to match, as the real extraction does via
    // the module's own naming; the move itself is covered by a moved block.
    const r = computeEquivalence(
      before,
      before.map((b) => ({ ...b, address: `module.data.${b.key}` })),
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.data" }],
    );
    expect(r.multiplicity_preserved).toBe(true);
    expect(after.find((x) => x.address.startsWith("module."))?.multiplicity).toHaveLength(1);
  });

  it("DECLINES the must_reject shape — for_each dropped, two instances become one", () => {
    // this is the ma-04 `must_reject-dropped-for-each` tree in miniature, and the
    // case the fixture's own comment said the gate "currently does not" refuse.
    const AFTER_NO_FOR_EACH = [
      'module "data" {',
      '  source      = "./modules/bucket"',
      '  bucket_name = "b-logs"',
      "}",
    ].join("\n");
    const before = attributeAddresses([{ path: "main.tf", hcl: BEFORE }]).resources;
    const after = attributeAddresses(tree(AFTER_NO_FOR_EACH, AFTER_MODULE)).resources;
    const inner = after.find((x) => x.address.startsWith("module."));
    expect(inner?.multiplicity).toEqual([]);

    const r = computeEquivalence(
      before,
      before.map((b) => ({ ...b, address: `module.data.${b.key}`, multiplicity: [] })),
      [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.data" }],
    );
    expect(r.multiplicity_preserved).toBe(false);
    expect(r.verdict).toBe("declined");
    expect(r.reasons.join(" ")).toContain("instance multiplicity CHANGED");
  });

  it("count → for_each is a change, not a wash", () => {
    const a = [{ kind: "count" as const, expression: "2" }];
    const b = [{ kind: "for_each" as const, expression: "2" }];
    expect(sameMultiplicity(a, b)).toBe(false);
    expect(sameMultiplicity(a, a)).toBe(true);
  });

  it("composes module and resource levels rather than collapsing them", () => {
    const nestedCall = [
      'module "data" {',
      '  source   = "./modules/bucket"',
      "  for_each = local.envs",
      "}",
    ].join("\n");
    const nestedModule = [
      'resource "aws_s3_bucket" "this" {',
      "  for_each = local.buckets",
      "  bucket   = each.key",
      "}",
    ].join("\n");
    const { resources } = attributeAddresses(tree(nestedCall, nestedModule));
    expect(resources[0]?.multiplicity).toEqual([
      { kind: "for_each", expression: "local.envs", at: "module" },
      { kind: "for_each", expression: "local.buckets", at: "resource" },
    ]);
  });

  it("parseMultiplicity ignores a nested block's count", () => {
    const body = ['  bucket = "b"', "  rule {", "    count = 3", "  }"].join("\n");
    expect(parseMultiplicity(body)).toBeNull();
  });
});
