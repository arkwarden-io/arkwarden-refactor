import { describe, expect, it } from "vitest";
import {
  computeEquivalence,
  PROPOSED_UNPROVEN_BANNER,
  PROPOSED_UNPROVEN_LABEL,
} from "#app/mcp/terraform/refactor/equivalence";
import type { MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import type { Multiplicity, ResourceRef } from "#app/mcp/terraform/refactor/resources";

// The reasons and the per-check lists are what a reviewer reads, so these tests
// pin them whole: a verdict with the right label and the wrong explanation still
// sends someone to fix the wrong thing.

const ref = (
  address: string,
  argNames: string[] = ["bucket"],
  multiplicity: Multiplicity[] = [],
  root = "",
  provider?: string,
): ResourceRef => {
  const key = address.replace(/^(?:module\.[^.]+\.)+/, "").replace(/\[[^\]]*\]$/, "");
  const [type = "", name = ""] = key.split(".");
  return {
    root,
    address,
    key,
    type,
    name,
    argNames,
    multiplicity,
    ...(provider === undefined ? {} : { provider }),
  };
};

const forEach = (expression: string, at: "module" | "resource"): Multiplicity[] => [
  { kind: "for_each", expression, at },
];

const unkeyedRelevelReason = (resource: string, from: string, to: string) =>
  `${resource}: the repetition moved between levels (${from} → ${to}), so every instance ` +
  "is now addressed with its key in a different position — and the covering block carries no " +
  "instance key. Terraform would DESTROY and RECREATE every instance. Write one per-key " +
  "`moved {}` block instead.";

const unreadRelevelReason = (resource: string, from: string, to: string) =>
  `${resource}: the repetition moved between levels (${from} → ${to}) and the per-key ` +
  "`moved {}` blocks are the correct shape — but proving that instance key set is COMPLETE " +
  "would mean evaluating the `for_each` expression, which this keys-free proof does not do. " +
  "Corroborate with a plan against real state.";

describe("computeEquivalence — a clean extraction reports nothing", () => {
  it("returns the whole proven result with no reasons and no plan diagnosis", () => {
    const block = { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" };
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket", "tags"], [], "", "aws")],
      [ref("module.data.aws_s3_bucket.this", ["bucket", "tags"], [], "", "aws")],
      [block],
    );
    expect(r).toEqual({
      equivalent: true,
      verdict: "proven",
      plan_corroborated: false,
      plan_diagnosis: [],
      resource_set_equivalent: true,
      arg_names_equivalent: true,
      moves_exhaustive: true,
      moves_detected: 1,
      expected_moves: [block],
      uncovered_moves: [],
      spurious_moved_blocks: [],
      illegal_moves: [],
      resource_set_diff: { added: [], removed: [] },
      arg_diffs: [],
      multiplicity_preserved: true,
      multiplicity_diffs: [],
      provider_diffs: [],
      relevelled_repetitions: [],
      unsettled_only_keyed_relevel: false,
      ambiguous: [],
      reasons: [],
    });
  });
});

describe("computeEquivalence — what was gained, lost and drifted", () => {
  it("lists gained and lost resources sorted, with a count in each reason", () => {
    const r = computeEquivalence(
      [ref("aws_sqs_queue.z"), ref("aws_sqs_queue.y")],
      [ref("aws_sns_topic.b"), ref("aws_sns_topic.a")],
      [],
    );
    expect(r.verdict).toBe("declined");
    expect(r.resource_set_diff).toEqual({
      added: ["aws_sns_topic.a", "aws_sns_topic.b"],
      removed: ["aws_sqs_queue.y", "aws_sqs_queue.z"],
    });
    expect(r.reasons).toEqual([
      "resource set GAINED 2 resource(s): aws_sns_topic.a, aws_sns_topic.b",
      "resource set LOST 2 resource(s): aws_sqs_queue.y, aws_sqs_queue.z",
    ]);
  });

  it("reports argument drift in both directions, sorted, including a gain on its own", () => {
    const r = computeEquivalence(
      [
        ref("aws_s3_bucket.data", ["tags", "bucket", "logging"]),
        ref("aws_s3_bucket_policy.data", ["bucket"]),
      ],
      [
        ref("module.data.aws_s3_bucket.data", ["bucket", "website", "acl"]),
        ref("module.data.aws_s3_bucket_policy.data", ["bucket", "policy"]),
      ],
      [
        { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.data" },
        { from: "aws_s3_bucket_policy.data", to: "module.data.aws_s3_bucket_policy.data" },
      ],
    );
    expect(r.verdict).toBe("declined");
    expect(r.arg_diffs).toEqual([
      { resource: "aws_s3_bucket.data", added: ["acl", "website"], removed: ["logging", "tags"] },
      { resource: "aws_s3_bucket_policy.data", added: ["policy"], removed: [] },
    ]);
    expect(r.reasons).toEqual([
      "argument drift on 2 resource(s): aws_s3_bucket.data, aws_s3_bucket_policy.data",
    ]);
  });

  it("reports every distinct multiplicity and provider change, with the fix spelled out", () => {
    const r = computeEquivalence(
      [
        ref(
          "aws_s3_bucket.logs",
          ["bucket"],
          [{ kind: "count", expression: "2" }],
          "",
          "aws.replica",
        ),
        ref(
          "aws_sqs_queue.jobs",
          ["name"],
          [{ kind: "for_each", expression: "local.queues" }],
          "",
          "aws.east",
        ),
      ],
      [
        ref(
          "module.logs.aws_s3_bucket.logs",
          ["bucket"],
          [{ kind: "count", expression: "3" }],
          "",
          "aws",
        ),
        ref("module.jobs.aws_sqs_queue.jobs", ["name"], [], "", "aws.west"),
      ],
      [
        { from: "aws_s3_bucket.logs", to: "module.logs.aws_s3_bucket.logs" },
        { from: "aws_sqs_queue.jobs", to: "module.jobs.aws_sqs_queue.jobs" },
      ],
    );
    expect(r.verdict).toBe("declined");
    expect(r.multiplicity_diffs).toEqual([
      { resource: "aws_s3_bucket.logs", before: "count = 2", after: "count = 3" },
      {
        resource: "aws_sqs_queue.jobs",
        before: "for_each = local.queues",
        after: "a single instance",
      },
    ]);
    expect(r.provider_diffs).toEqual([
      { resource: "aws_s3_bucket.logs", before: "aws.replica", after: "aws" },
      { resource: "aws_sqs_queue.jobs", before: "aws.east", after: "aws.west" },
    ]);
    expect(r.reasons).toEqual([
      "instance multiplicity CHANGED for aws_s3_bucket.logs: count = 2 → count = 3 — this adds or " +
        "destroys instances, whatever the argument names say",
      "instance multiplicity CHANGED for aws_sqs_queue.jobs: for_each = local.queues → a single " +
        "instance — this adds or destroys instances, whatever the argument names say",
      "provider configuration CHANGED for aws_s3_bucket.logs: aws.replica → aws — the resource " +
        "would be managed through another configuration (region or account) with every argument " +
        "unchanged. Pass it to the module call: `providers = { aws = aws.replica }`.",
      "provider configuration CHANGED for aws_sqs_queue.jobs: aws.east → aws.west — the resource " +
        "would be managed through another configuration (region or account) with every argument " +
        "unchanged. Pass it to the module call: `providers = { aws = aws.east }`.",
    ]);
  });

  it("reports drift a shared module repeats in two roots once, not once per root", () => {
    const side = (root: string, after: boolean) =>
      after
        ? ref("module.s.aws_s3_bucket.this", ["bucket"], [], root, "aws")
        : ref(
            "module.s.aws_s3_bucket.this",
            ["bucket", "tags"],
            [{ kind: "count", expression: "2" }],
            root,
            "aws.replica",
          );
    const r = computeEquivalence(
      [side("env/dev", false), side("env/prod", false)],
      [side("env/dev", true), side("env/prod", true)],
      [],
    );
    expect(r.arg_diffs).toEqual([{ resource: "aws_s3_bucket.this", added: [], removed: ["tags"] }]);
    expect(r.multiplicity_diffs).toEqual([
      { resource: "aws_s3_bucket.this", before: "count = 2", after: "a single instance" },
    ]);
    expect(r.provider_diffs).toEqual([
      { resource: "module.s.aws_s3_bucket.this", before: "aws.replica", after: "aws" },
    ]);
  });

  it("compares the provider only where BOTH sides were attributed one", () => {
    // a hand-built ref carries no provider; reading its absence as a change would
    // decline every refactor that mixes attributed and hand-built refs.
    for (const [b, a] of [
      ["aws.replica", undefined],
      [undefined, "aws.replica"],
    ] as const) {
      const r = computeEquivalence(
        [ref("aws_s3_bucket.data", ["bucket"], [], "", b)],
        [ref("module.data.aws_s3_bucket.data", ["bucket"], [], "", a)],
        [{ from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.data" }],
      );
      expect(r.provider_diffs).toEqual([]);
      expect(r.verdict).toBe("proven");
    }
  });
});

describe("computeEquivalence — the moved-block reasons", () => {
  it("names every uncovered relocation", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.a"), ref("aws_s3_bucket.b")],
      [ref("module.m.aws_s3_bucket.a"), ref("module.m.aws_s3_bucket.b")],
      [],
    );
    expect(r.uncovered_moves).toEqual([
      { from: "aws_s3_bucket.a", to: "module.m.aws_s3_bucket.a" },
      { from: "aws_s3_bucket.b", to: "module.m.aws_s3_bucket.b" },
    ]);
    expect(r.reasons).toEqual([
      "2 relocated resource(s) have NO `moved {}` block — this would DESTROY and RECREATE them " +
        "on apply: aws_s3_bucket.a, aws_s3_bucket.b",
    ]);
  });

  it("names every type-changing block, and does not also call it spurious", () => {
    const blocks = [
      { from: "aws_s3_bucket.a", to: "aws_s3_bucket_v2.a" },
      { from: "aws_s3_bucket.b", to: "aws_s3_bucket_v2.b" },
    ];
    const r = computeEquivalence(
      [ref("aws_s3_bucket.a"), ref("aws_s3_bucket.b")],
      [ref("aws_s3_bucket_v2.a"), ref("aws_s3_bucket_v2.b")],
      blocks,
    );
    expect(r.illegal_moves).toEqual(blocks);
    expect(r.spurious_moved_blocks).toEqual([]);
    expect(r.reasons).toEqual([
      "resource set GAINED 2 resource(s): aws_s3_bucket_v2.a, aws_s3_bucket_v2.b",
      "resource set LOST 2 resource(s): aws_s3_bucket.a, aws_s3_bucket.b",
      "2 `moved {}` block(s) change the resource TYPE, which Terraform rejects and which is a " +
        "replacement rather than a relocation: aws_s3_bucket.a => aws_s3_bucket_v2.a, " +
        "aws_s3_bucket.b => aws_s3_bucket_v2.b",
    ]);
  });

  it("names every spurious block, and that alone does not decline", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket.data")],
      [
        { from: "aws_s3_bucket.gone", to: "module.x.aws_s3_bucket.gone" },
        { from: "aws_s3_bucket.typo", to: "module.y.aws_s3_bucket.typo" },
      ],
    );
    expect(r.verdict).toBe("proven");
    expect(r.reasons).toEqual([
      "2 `moved {}` block(s) match no detected relocation (check from/to): " +
        "aws_s3_bucket.gone=>module.x.aws_s3_bucket.gone, aws_s3_bucket.typo=>module.y.aws_s3_bucket.typo",
    ]);
  });

  it("names both destinations of a conflicting source", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket.data")],
      [
        { from: "aws_s3_bucket.data", to: "module.a.aws_s3_bucket.this" },
        { from: "aws_s3_bucket.data", to: "module.b.aws_s3_bucket.this" },
      ],
    );
    expect(r.reasons).toContain(
      "`moved` declares 2 destinations for aws_s3_bucket.data: " +
        "module.a.aws_s3_bucket.this, module.b.aws_s3_bucket.this",
    );
  });

  it("names every unattributable address", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket.data")],
      [],
      ["module.a[0].aws_s3_bucket.x", "module.b.aws_s3_bucket.y"],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.reasons).toEqual([
      "2 resource(s) could not be attributed to an address — equivalence is incomplete for: " +
        "module.a[0].aws_s3_bucket.x, module.b.aws_s3_bucket.y",
    ]);
  });
});

describe("computeEquivalence — the plan's reasons", () => {
  it("counts each kind of plan evidence in its own reason", () => {
    const plan = {
      moves: [
        { from: "aws_s3_bucket.a", to: "module.m.aws_s3_bucket.a", unknownAttributes: [] },
        { from: "aws_s3_bucket.b", to: "module.m.aws_s3_bucket.b", unknownAttributes: [] },
      ],
      ambiguous: [{ address: "aws_sqs_queue.q", candidates: ["x", "y"], reason: "two match" }],
      unmatchedCreates: ["aws_kms_key.new"],
      unmatchedDeletes: ["aws_s3_bucket.gone", "aws_s3_bucket.also_gone"],
    };
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("aws_s3_bucket.data")],
      [],
      [],
      plan,
    );
    expect(r.verdict).toBe("declined");
    expect(r.plan_diagnosis).toHaveLength(6);
    expect(r.reasons).toEqual([
      "the plan relocates 2 resource(s) that no `moved {}` block covers — each would be DESTROYED " +
        "and RECREATED on apply",
      "the plan creates 1 and destroys 2 resource(s) with no counterpart — that is a real " +
        "infrastructure change, not a relocation",
      "1 relocation(s) in the plan cannot be paired uniquely, so what became what cannot be " +
        "established from this evidence",
    ]);
  });
});

describe("computeEquivalence — the correspondence, edge by edge", () => {
  it("pairs an unchanged address BEFORE following a block that names it", () => {
    // A block whose source still exists relocates nothing. Letting it pair would
    // consume the genuinely new resource it points at and launder an addition
    // into a move.
    const block = { from: "aws_s3_bucket.a", to: "aws_s3_bucket.c" };
    const r = computeEquivalence(
      [ref("aws_s3_bucket.a")],
      [ref("aws_s3_bucket.a"), ref("aws_s3_bucket.c")],
      [block],
    );
    expect(r.verdict).toBe("declined");
    expect(r.resource_set_diff).toEqual({ added: ["aws_s3_bucket.c"], removed: [] });
    expect(r.moves_detected).toBe(0);
    expect(r.spurious_moved_blocks).toEqual([block]);
  });

  it("a block that relocates nothing is never a second destination", () => {
    // an empty side, or a key rename that leaves the resource where it was, is
    // not an edge — read as one, each would turn the real relocation beside it
    // into a conflict.
    const real = { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" };
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data")],
      [ref("module.data.aws_s3_bucket.this")],
      [
        { from: "aws_s3_bucket.data", to: "" },
        { from: "", to: "module.x.aws_s3_bucket.this" },
        { from: "", to: "module.y.aws_s3_bucket.this" },
        { from: 'aws_s3_bucket.data["old"]', to: 'aws_s3_bucket.data["new"]' },
        real,
      ],
    );
    expect(r.verdict).toBe("proven");
    expect(r.expected_moves).toEqual([real]);
    expect(r.reasons.some((x) => x.includes("destinations"))).toBe(false);
  });

  it("follows the LONGEST module-level block that contains the address, in either order", () => {
    const outer = { from: "module.a", to: "module.x" };
    const inner = { from: "module.a.module.b", to: "module.y" };
    for (const blocks of [
      [outer, inner],
      [inner, outer],
    ]) {
      const r = computeEquivalence(
        [ref("module.a.module.b.aws_s3_bucket.this")],
        [ref("module.y.aws_s3_bucket.this")],
        blocks,
      );
      expect(r.verdict).toBe("proven");
      expect(r.expected_moves).toEqual([
        { from: "module.a.module.b.aws_s3_bucket.this", to: "module.y.aws_s3_bucket.this" },
      ]);
      expect(r.spurious_moved_blocks).toEqual([outer]);
    }
  });

  it("follows a chain of 31 blocks, and refuses one of 32", () => {
    const chain = (n: number): MovedBlock[] =>
      Array.from({ length: n }, (_, i) => ({
        from: `aws_s3_bucket.s${i}`,
        to: `aws_s3_bucket.s${i + 1}`,
      }));
    const ok = computeEquivalence([ref("aws_s3_bucket.s0")], [ref("aws_s3_bucket.s31")], chain(31));
    expect(ok.verdict).toBe("proven");
    expect(ok.expected_moves).toEqual([{ from: "aws_s3_bucket.s0", to: "aws_s3_bucket.s31" }]);

    const long = computeEquivalence(
      [ref("aws_s3_bucket.s0")],
      [ref("aws_s3_bucket.s32")],
      chain(32),
    );
    expect(long.verdict).toBe("declined");
    expect(long.resource_set_diff).toEqual({
      added: ["aws_s3_bucket.s32"],
      removed: ["aws_s3_bucket.s0"],
    });
  });
});

describe("computeEquivalence — relevelled repetitions, in detail", () => {
  const BUCKETS = "local.buckets";

  it("an UNDECLARED relevelling is unkeyed — no block means no key was written", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach(BUCKETS, "resource"))],
      [ref("module.data.aws_s3_bucket.data", ["bucket"], forEach(BUCKETS, "module"))],
      [],
    );
    expect(r.verdict).toBe("declined");
    expect(r.relevelled_repetitions).toEqual([
      {
        resource: "aws_s3_bucket.data",
        from: "aws_s3_bucket.data",
        to: "module.data.aws_s3_bucket.data",
        keyed: false,
      },
    ]);
    expect(r.reasons).toEqual([
      unkeyedRelevelReason(
        "aws_s3_bucket.data",
        "aws_s3_bucket.data",
        "module.data.aws_s3_bucket.data",
      ),
      "1 relocated resource(s) have NO `moved {}` block — this would DESTROY and RECREATE them " +
        "on apply: aws_s3_bucket.data",
    ]);
  });

  it("reports each relevelled resource once, however many roots repeat it", () => {
    const pair = (root: string) => ({
      before: [
        ref("aws_s3_bucket.data", ["bucket"], forEach(BUCKETS, "resource"), root),
        ref("aws_sqs_queue.jobs", ["name"], forEach(BUCKETS, "resource"), root),
      ],
      after: [
        ref("module.data.aws_s3_bucket.this", ["bucket"], forEach(BUCKETS, "module"), root),
        ref("module.jobs.aws_sqs_queue.this", ["name"], forEach(BUCKETS, "module"), root),
      ],
      blocks: [
        { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this", root },
        { from: "aws_sqs_queue.jobs", to: "module.jobs.aws_sqs_queue.this", root },
      ],
    });
    const dev = pair("env/dev");
    const prod = pair("env/prod");
    const r = computeEquivalence(
      [...dev.before, ...prod.before],
      [...dev.after, ...prod.after],
      [...dev.blocks, ...prod.blocks],
    );
    expect(r.relevelled_repetitions).toEqual([
      {
        resource: "aws_s3_bucket.data",
        from: "aws_s3_bucket.data",
        to: "module.data.aws_s3_bucket.this",
        keyed: false,
      },
      {
        resource: "aws_sqs_queue.jobs",
        from: "aws_sqs_queue.jobs",
        to: "module.jobs.aws_sqs_queue.this",
        keyed: false,
      },
    ]);
    expect(r.reasons).toEqual([
      unkeyedRelevelReason(
        "aws_s3_bucket.data",
        "aws_s3_bucket.data",
        "module.data.aws_s3_bucket.this",
      ),
      unkeyedRelevelReason(
        "aws_sqs_queue.jobs",
        "aws_sqs_queue.jobs",
        "module.jobs.aws_sqs_queue.this",
      ),
    ]);
  });

  it("names every uncovered key of a literal collection", () => {
    const literal = 'toset(["logs", "artifacts", "audit"])';
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach(literal, "resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], forEach(literal, "module"))],
      [{ from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' }],
    );
    expect(r.reasons).toEqual([
      "aws_s3_bucket.data: the repetition moved between levels (aws_s3_bucket.data → " +
        "module.data.aws_s3_bucket.this) and the collection is written out in the configuration, " +
        "so the instance keys are known — and 2 of them have NO `moved {}` block: " +
        '"artifacts", "audit". Terraform would DESTROY and RECREATE those instances. Write one ' +
        "per-key block for each.",
    ]);
  });

  it("keeps each resource's own missing keys when two share a logical key", () => {
    // `aws_s3_bucket.data` at root and inside `module.legacy` are two resources
    // with one logical key. The second is fully covered; that must not erase
    // what the first is missing.
    const literal = 'toset(["logs", "artifacts"])';
    const r = computeEquivalence(
      [
        ref("aws_s3_bucket.data", ["bucket"], forEach(literal, "resource")),
        ref("module.legacy.aws_s3_bucket.data", ["bucket"], forEach(literal, "resource")),
      ],
      [
        ref("module.data.aws_s3_bucket.this", ["bucket"], forEach(literal, "module")),
        ref("module.archive.aws_s3_bucket.data", ["bucket"], forEach(literal, "module")),
      ],
      [
        { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' },
        {
          from: 'module.legacy.aws_s3_bucket.data["logs"]',
          to: 'module.archive["logs"].aws_s3_bucket.data',
        },
        {
          from: 'module.legacy.aws_s3_bucket.data["artifacts"]',
          to: 'module.archive["artifacts"].aws_s3_bucket.data',
        },
      ],
    );
    expect(r.verdict).toBe("declined");
    expect(r.relevelled_repetitions.map((x) => x.keys_verified)).toEqual([false, true]);
    expect(r.reasons).toEqual([
      "aws_s3_bucket.data: the repetition moved between levels (aws_s3_bucket.data → " +
        "module.data.aws_s3_bucket.this) and the collection is written out in the configuration, " +
        "so the instance keys are known — and 1 of them have NO `moved {}` block: " +
        '"artifacts". Terraform would DESTROY and RECREATE those instances. Write one per-key ' +
        "block for each.",
    ]);
  });

  it("explains an unreadable key set in full", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach(BUCKETS, "resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], forEach(BUCKETS, "module"))],
      [{ from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' }],
    );
    expect(r.reasons).toEqual([
      unreadRelevelReason(
        "aws_s3_bucket.data",
        "aws_s3_bucket.data",
        "module.data.aws_s3_bucket.this",
      ),
    ]);
  });

  it("a key on ONE side of a block marks the relocation keyed but covers no instance", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach(BUCKETS, "resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], forEach(BUCKETS, "module"))],
      [{ from: "aws_s3_bucket.data", to: 'module.data["logs"].aws_s3_bucket.this' }],
    );
    expect(r.relevelled_repetitions[0]?.keyed).toBe(true);
    expect(r.verdict).not.toBe("proven");
  });

  it("ABSTAINS when an unkeyed block sits beside the per-key ones, whichever comes first", () => {
    // the unkeyed block names no single instance, so the covered key set cannot
    // be read off the blocks — even though every key of the literal is named.
    const literal = "{ logs = {}, artifacts = {} }";
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach(literal, "resource"))],
      [ref("module.data.aws_s3_bucket.this", ["bucket"], forEach(literal, "module"))],
      [
        { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" },
        { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' },
        {
          from: 'aws_s3_bucket.data["artifacts"]',
          to: 'module.data["artifacts"].aws_s3_bucket.this',
        },
      ],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.relevelled_repetitions).toEqual([
      {
        resource: "aws_s3_bucket.data",
        from: "aws_s3_bucket.data",
        to: "module.data.aws_s3_bucket.this",
        keyed: true,
      },
    ]);
  });

  it("stays keyed when a later hop of the chain is an unkeyed module rename", () => {
    const r = computeEquivalence(
      [ref("aws_s3_bucket.data", ["bucket"], forEach(BUCKETS, "resource"))],
      [ref("module.store.aws_s3_bucket.this", ["bucket"], forEach(BUCKETS, "module"))],
      [
        { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' },
        { from: "module.data", to: "module.store" },
      ],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.relevelled_repetitions[0]?.keyed).toBe(true);
    expect(r.unsettled_only_keyed_relevel).toBe(true);
  });

  it("ABSTAINS on a chain of two repetitions, even when each block names one key", () => {
    // both levels iterate the same literal, so every block names a single key —
    // but the instance set is the PRODUCT of two collections, and reading only
    // the first would call a partial cover complete.
    const literal = '["logs"]';
    const r = computeEquivalence(
      [
        ref(
          "module.env.aws_s3_bucket.data",
          ["bucket"],
          [...forEach(literal, "module"), ...forEach(literal, "resource")],
        ),
      ],
      [
        ref(
          "module.env.module.data.aws_s3_bucket.this",
          ["bucket"],
          [...forEach(literal, "module"), ...forEach(literal, "module")],
        ),
      ],
      [
        {
          from: 'module.env["logs"].aws_s3_bucket.data["logs"]',
          to: 'module.env["logs"].module.data["logs"].aws_s3_bucket.this',
        },
      ],
    );
    expect(r.verdict).toBe("unverifiable");
    expect(r.relevelled_repetitions[0]?.keys_verified).toBeUndefined();
  });
});

describe("proposed — unproven, verbatim", () => {
  it("is the exact label and banner a PR carries", () => {
    expect(PROPOSED_UNPROVEN_LABEL).toBe("proposed-unproven");
    expect(PROPOSED_UNPROVEN_BANNER).toBe(
      "> [!CAUTION]\n" +
        "> **proposed — unproven.** This change adopts a third-party module: it ALTERS behaviour " +
        "(it can change defaults and add or remove resources), so equivalence is false and is NOT claimed. " +
        "No `terraform plan` was run (no read-only state was supplied), so Infraweaver asserts nothing about " +
        "its runtime effect — **review the plan yourself before merging.**",
    );
  });
});
