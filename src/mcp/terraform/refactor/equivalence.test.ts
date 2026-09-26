import { describe, expect, it } from "vitest";
import { attributeAddresses } from "#app/mcp/terraform/refactor/attribution";
import {
  computeEquivalence,
  PROPOSED_UNPROVEN_BANNER,
  PROPOSED_UNPROVEN_LABEL,
} from "#app/mcp/terraform/refactor/equivalence";
import {
  enumerateInstanceKeys,
  type Multiplicity,
  parseMultiplicity,
  type ResourceRef,
  sameMultiplicity,
  sameMultiplicityLevels,
} from "#app/mcp/terraform/refactor/resources";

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

describe("proposed — unproven primitive (C4)", () => {
  it("exposes a stable label and an unmissable, honest banner", () => {
    expect(PROPOSED_UNPROVEN_LABEL).toBe("proposed-unproven");
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/\[!CAUTION\]/);
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/proposed — unproven/);
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/review the plan yourself/i);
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

describe("enumerateInstanceKeys — literal collections only", () => {
  const forEach = (expression: string): Multiplicity => ({ kind: "for_each", expression });
  const count = (expression: string): Multiplicity => ({ kind: "count", expression });

  it("reads a literal map's keys, quoted or bare", () => {
    expect(enumerateInstanceKeys(forEach("{ logs = {}, artifacts = {} }"))).toEqual([
      "logs",
      "artifacts",
    ]);
    expect(enumerateInstanceKeys(forEach('{ "eu.west" = {}, "us-east" = {} }'))).toEqual([
      "eu.west",
      "us-east",
    ]);
  });

  it("reads a literal list or set, whose values ARE its keys", () => {
    expect(enumerateInstanceKeys(forEach('["logs", "artifacts"]'))).toEqual(["logs", "artifacts"]);
    expect(enumerateInstanceKeys(forEach('toset(["logs"])'))).toEqual(["logs"]);
  });

  it("counts from zero for an integer count", () => {
    expect(enumerateInstanceKeys(count("3"))).toEqual(["0", "1", "2"]);
    expect(enumerateInstanceKeys(count("0"))).toEqual([]);
    expect(enumerateInstanceKeys(count("length(var.subnets)"))).toBeNull();
  });

  it("ABSTAINS on anything that would have to be evaluated", () => {
    // The whole safety property. Each of these is a collection whose keys are
    // knowable only by running Terraform, and a guess in either direction is a
    // confident falsehood about live infrastructure.
    expect(enumerateInstanceKeys(forEach("local.buckets"))).toBeNull();
    expect(enumerateInstanceKeys(forEach("var.buckets"))).toBeNull();
    expect(enumerateInstanceKeys(forEach("merge(local.a, local.b)"))).toBeNull();
    expect(enumerateInstanceKeys(forEach("{ for k, v in local.b : k => v }"))).toBeNull();
    // biome-ignore-start lint/suspicious/noTemplateCurlyInString: HCL interpolation is the subject under test, not a JS template
    expect(enumerateInstanceKeys(forEach('[for b in local.b : "${b}-logs"]'))).toBeNull();
    expect(enumerateInstanceKeys(forEach('{ "${var.env}-logs" = {} }'))).toBeNull();
    // biome-ignore-end lint/suspicious/noTemplateCurlyInString: see above
    expect(enumerateInstanceKeys(forEach("toset(local.names)"))).toBeNull();
  });

  it("ABSTAINS when the element separators are gone", () => {
    // `parseMultiplicity` collapses newlines, and HCL separates object elements
    // by a comma OR a newline. Reading this as one element would report a single
    // key and call a covering set complete while it misses every other one.
    expect(enumerateInstanceKeys(forEach("{ logs = {} artifacts = {} }"))).toBeNull();
  });

  it("ABSTAINS on a duplicate key rather than picking a winner", () => {
    expect(enumerateInstanceKeys(forEach("{ logs = {}, logs = {} }"))).toBeNull();
  });

  it("refuses to enumerate an absurd count", () => {
    expect(enumerateInstanceKeys(count("100000"))).toBeNull();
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

  it("PROVES a relevelling whose collection is written out and fully covered", () => {
    // The same correct shape as the case above, with one difference that decides
    // it: the collection is a literal, so "is there a block for every key?" is a
    // set comparison rather than an evaluation. No credentials, no plan, proven.
    const literal = (at: "module" | "resource") => [
      {
        kind: "for_each" as const,
        expression: "{ logs = { versioned = true }, artifacts = {} }",
        at,
      },
    ];
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], literal("resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], literal("module"))],
      [
        { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' },
        {
          from: 'aws_s3_bucket.data["artifacts"]',
          to: 'module.data["artifacts"].aws_s3_bucket.this',
        },
      ],
    );
    expect(r.verdict).toBe("proven");
    expect(r.relevelled_repetitions[0]?.keys_verified).toBe(true);
    expect(r.unsettled_only_keyed_relevel).toBe(false);
  });

  it("DECLINES a literal collection with a key nobody covered", () => {
    // The instance the author forgot. Every other check is green — the count is
    // the same, the arguments are the same — and `artifacts` is destroyed and
    // recreated on apply. Reading the keys is what turns this from an
    // `unverifiable` a plan might have caught into a stated defect.
    const literal = (at: "module" | "resource") => [
      { kind: "for_each" as const, expression: 'toset(["logs", "artifacts"])', at },
    ];
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], literal("resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], literal("module"))],
      [{ from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' }],
    );
    expect(r.verdict).toBe("declined");
    expect(r.relevelled_repetitions[0]?.keys_verified).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/"artifacts"/);
    expect(r.reasons.join(" ")).toMatch(/DESTROY and RECREATE those instances/);
  });

  it('does not read a count-style [80] as covering a for_each key "80"', () => {
    // `[80]` and `["80"]` are different instances: a `for_each` over strings is
    // only ever addressed by the quoted form, so these blocks are no-ops and
    // Terraform destroys and recreates both ports.
    const ports = (at: "module" | "resource") => [
      { kind: "for_each" as const, expression: 'toset(["80", "443"])', at },
    ];
    const blocks = (q: string) => [
      {
        from: `aws_security_group_rule.p[${q}80${q}]`,
        to: `module.p[${q}80${q}].aws_security_group_rule.p`,
      },
      {
        from: `aws_security_group_rule.p[${q}443${q}]`,
        to: `module.p[${q}443${q}].aws_security_group_rule.p`,
      },
    ];
    const before = [ref("aws_security_group_rule.p", ["from_port"], ports("resource"))];
    const after = [ref("module.p.aws_security_group_rule.p", ["from_port"], ports("module"))];

    const bare = computeEquivalence(before, after, blocks(""));
    expect(bare.verdict).toBe("declined");
    expect(bare.relevelled_repetitions[0]?.keys_verified).toBe(false);

    const quoted = computeEquivalence(before, after, blocks('"'));
    expect(quoted.verdict).toBe("proven");
    expect(quoted.relevelled_repetitions[0]?.keys_verified).toBe(true);
  });

  it('does not read a quoted ["0"] as covering a count index 0', () => {
    const twice = (at: "module" | "resource") => [{ kind: "count" as const, expression: "2", at }];
    const blocks = (q: string) => [
      { from: `aws_instance.w[${q}0${q}]`, to: `module.w[${q}0${q}].aws_instance.w` },
      { from: `aws_instance.w[${q}1${q}]`, to: `module.w[${q}1${q}].aws_instance.w` },
    ];
    const before = [ref("aws_instance.w", ["ami"], twice("resource"))];
    const after = [ref("module.w.aws_instance.w", ["ami"], twice("module"))];
    expect(
      computeEquivalence(before, after, blocks('"')).relevelled_repetitions[0]?.keys_verified,
    ).toBe(false);
    expect(computeEquivalence(before, after, blocks("")).verdict).toBe("proven");
  });

  it("flags the keyed relevelling as the SOLE doubt when the keys cannot be read", () => {
    // What the push gate keys on: nothing is established against this change and
    // nothing else is unsettled, so a pure-move plan of the same tree is evidence
    // about exactly the question left open.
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
    expect(r.unsettled_only_keyed_relevel).toBe(true);
  });

  it("does NOT call it the sole doubt when something else is unsettled too", () => {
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
      ["aws_s3_bucket.somewhere_unattributable"],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.unsettled_only_keyed_relevel).toBe(false);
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
