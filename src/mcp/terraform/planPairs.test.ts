/**
 * `terraform/planPairs.ts` — the ported tfautomv matcher.
 *
 * The tests that carry weight here are the negative ones: unknown values must
 * NOT read as equal, ambiguity must NOT resolve to a guess, a replace must NOT
 * launder into a move, and a cross-type pair must never match. Each of those,
 * got wrong, produces a confident and false claim.
 */

import { describe, expect, it } from "vitest";
import type { PlanResourceChange } from "#app/mcp/terraform/plan";
import {
  analysePlanPairs,
  comparePair,
  describeMissingMoves,
  flattenAttributes,
  isUnknownPath,
  parseIgnoreRule,
  unknownPaths,
} from "#app/mcp/terraform/planPairs";

const change = (over: Partial<PlanResourceChange>): PlanResourceChange => ({
  address: "aws_s3_bucket.a",
  previousAddress: null,
  mode: "managed",
  type: "aws_s3_bucket",
  name: "a",
  actions: ["no-op"],
  before: null,
  after: null,
  afterUnknown: {},
  ...over,
});

const del = (address: string, before: Record<string, unknown>, type = "aws_s3_bucket") =>
  change({ address, type, actions: ["delete"], before });

const add = (
  address: string,
  after: Record<string, unknown>,
  afterUnknown: unknown = {},
  type = "aws_s3_bucket",
) => change({ address, type, actions: ["create"], after, afterUnknown });

describe("flattenAttributes", () => {
  it("descends objects and arrays into dotted paths", () => {
    const f = flattenAttributes({ a: 1, b: { c: "x" }, d: [10, 20] });
    expect(Object.fromEntries(f)).toEqual({ a: 1, "b.c": "x", "d.0": 10, "d.1": 20 });
  });

  it("treats an empty array or object as a leaf, so [] differs from ['x']", () => {
    expect(Object.fromEntries(flattenAttributes({ tags: {}, rules: [] }))).toEqual({
      tags: {},
      rules: [],
    });
  });
});

describe("unknownPaths / isUnknownPath", () => {
  it("collects the paths marked not-known-until-apply", () => {
    expect(unknownPaths({ id: true, arn: true, tags: { a: false } })).toEqual(
      new Set(["id", "arn"]),
    );
  });

  it("treats an unknown CONTAINER as making everything beneath it unknown", () => {
    const u = unknownPaths({ config: true });
    expect(isUnknownPath(u, "config")).toBe(true);
    expect(isUnknownPath(u, "config.nested.deep")).toBe(true);
    expect(isUnknownPath(u, "configuration")).toBe(false);
  });
});

describe("comparePair", () => {
  it("matches a pure relocation and reports the equal attribute count", () => {
    const cmp = comparePair(
      del("aws_s3_bucket.data", { bucket: "b", tags: { env: "dev" } }),
      add("module.data.aws_s3_bucket.this", { bucket: "b", tags: { env: "dev" } }),
    );
    expect(cmp.matches).toBe(true);
    expect(cmp.differs).toEqual([]);
    expect(cmp.equal).toBe(2);
  });

  it("does NOT count a not-known-until-apply attribute as equal", () => {
    // the exact trap: `id`/`arn` are real in state and unknown on a create.
    const cmp = comparePair(
      del("aws_s3_bucket.data", { bucket: "b", id: "real-id", arn: "arn:real" }),
      add("module.data.aws_s3_bucket.this", { bucket: "b" }, { id: true, arn: true }),
    );
    expect(cmp.matches).toBe(true);
    expect(cmp.unknown).toEqual(["arn", "id"]);
    // one attribute genuinely compared — the other two were not checked at all.
    expect(cmp.equal).toBe(1);
  });

  it("reports a changed value as a difference", () => {
    const cmp = comparePair(
      del("aws_s3_bucket.data", { bucket: "b", acl: "private" }),
      add("module.data.aws_s3_bucket.this", { bucket: "b", acl: "public-read" }),
    );
    expect(cmp.matches).toBe(false);
    expect(cmp.differs).toEqual(["acl"]);
  });

  it("treats null and absent as the same", () => {
    const cmp = comparePair(
      del("aws_s3_bucket.data", { bucket: "b", policy: null }),
      add("module.data.aws_s3_bucket.this", { bucket: "b" }),
    );
    expect(cmp.matches).toBe(true);
  });

  it("applies an `everything` ignore rule", () => {
    const rule = parseIgnoreRule("everything:aws_s3_bucket:tags.Name");
    expect(rule).not.toBeNull();
    const cmp = comparePair(
      del("aws_s3_bucket.data", { bucket: "b", tags: { Name: "old" } }),
      add("module.data.aws_s3_bucket.this", { bucket: "b", tags: { Name: "new" } }),
      [rule!],
    );
    expect(cmp.matches).toBe(true);
  });

  it("applies whitespace and prefix ignore rules only to strings", () => {
    const ws = parseIgnoreRule("whitespace:aws_iam_policy:policy");
    const cmp = comparePair(
      del("aws_iam_policy.p", { policy: '{ "a": 1 }' }, "aws_iam_policy"),
      add("module.p.aws_iam_policy.this", { policy: '{"a":1}' }, {}, "aws_iam_policy"),
      [ws!],
    );
    expect(cmp.matches).toBe(true);

    const pfx = parseIgnoreRule("prefix:aws_iam_role:name:acme-");
    const cmp2 = comparePair(
      del("aws_iam_role.r", { name: "acme-reader" }, "aws_iam_role"),
      add("module.r.aws_iam_role.this", { name: "reader" }, {}, "aws_iam_role"),
      [pfx!],
    );
    expect(cmp2.matches).toBe(true);
  });
});

describe("parseIgnoreRule", () => {
  it("parses the tfautomv syntax", () => {
    expect(parseIgnoreRule("everything:aws_s3_bucket:tags")).toEqual({
      kind: "everything",
      resourceType: "aws_s3_bucket",
      attribute: "tags",
      argument: undefined,
    });
    expect(parseIgnoreRule("prefix:aws_iam_role:name:acme-")).toEqual({
      kind: "prefix",
      resourceType: "aws_iam_role",
      attribute: "name",
      argument: "acme-",
    });
  });

  it("drops a malformed rule rather than guessing at it", () => {
    expect(parseIgnoreRule("nonsense:aws_s3_bucket:tags")).toBeNull();
    expect(parseIgnoreRule("everything:aws_s3_bucket")).toBeNull();
    // `prefix` without the prefix to strip means nothing.
    expect(parseIgnoreRule("prefix:aws_iam_role:name")).toBeNull();
  });
});

describe("analysePlanPairs", () => {
  it("derives the move behind an inline→module extraction", () => {
    // `before` is the full state attribute map, so `id` is present and real;
    // on the create it is not known until apply. That is the realistic shape.
    const a = analysePlanPairs([
      del("aws_s3_bucket.data", { bucket: "b", id: "b" }),
      add("module.data.aws_s3_bucket.this", { bucket: "b" }, { id: true }),
    ]);
    expect(a.moves).toEqual([
      {
        from: "aws_s3_bucket.data",
        to: "module.data.aws_s3_bucket.this",
        unknownAttributes: ["id"],
      },
    ]);
    expect(a.ambiguous).toEqual([]);
    expect(a.unmatchedCreates).toEqual([]);
    expect(a.unmatchedDeletes).toEqual([]);
  });

  it("reports only attributes it could not compare, not every unknown", () => {
    // `id` is unknown on the create but absent from `before`, so there was
    // never anything to compare — it is not a gap in the evidence.
    const a = analysePlanPairs([
      del("aws_s3_bucket.data", { bucket: "b" }),
      add("module.data.aws_s3_bucket.this", { bucket: "b" }, { id: true }),
    ]);
    expect(a.moves[0]?.unknownAttributes).toEqual([]);
  });

  it("refuses to guess when two identical resources could each be the match", () => {
    const a = analysePlanPairs([
      del("aws_s3_bucket.one", { bucket: "same" }),
      add("module.x.aws_s3_bucket.a", { bucket: "same" }),
      add("module.x.aws_s3_bucket.b", { bucket: "same" }),
    ]);
    expect(a.moves).toEqual([]);
    expect(a.ambiguous).toHaveLength(1);
    expect(a.ambiguous[0]?.candidates).toEqual([
      "module.x.aws_s3_bucket.a",
      "module.x.aws_s3_bucket.b",
    ]);
  });

  it("refuses when two deletes both claim one create (mutual uniqueness)", () => {
    const a = analysePlanPairs([
      del("aws_s3_bucket.one", { bucket: "same" }),
      del("aws_s3_bucket.two", { bucket: "same" }),
      add("module.x.aws_s3_bucket.this", { bucket: "same" }),
    ]);
    expect(a.moves).toEqual([]);
    expect(a.ambiguous).toHaveLength(2);
  });

  it("never pairs across resource types — `moved` cannot cross a type change", () => {
    const a = analysePlanPairs([
      del("aws_security_group_rule.r", { from_port: 443 }, "aws_security_group_rule"),
      add(
        "aws_vpc_security_group_ingress_rule.r",
        { from_port: 443 },
        {},
        "aws_vpc_security_group_ingress_rule",
      ),
    ]);
    expect(a.moves).toEqual([]);
    expect(a.unmatchedDeletes).toEqual(["aws_security_group_rule.r"]);
    expect(a.unmatchedCreates).toEqual(["aws_vpc_security_group_ingress_rule.r"]);
  });

  it("does not launder a replace into a move", () => {
    const a = analysePlanPairs([
      change({
        address: "aws_s3_bucket.data",
        actions: ["delete", "create"],
        before: { bucket: "b" },
        after: { bucket: "b" },
      }),
    ]);
    expect(a.moves).toEqual([]);
    expect(a.unmatchedDeletes).toEqual([]);
  });

  it("ignores data sources", () => {
    const a = analysePlanPairs([
      change({ address: "data.aws_ami.x", mode: "data", actions: ["delete"], before: { id: "a" } }),
      change({ address: "data.aws_ami.y", mode: "data", actions: ["create"], after: { id: "a" } }),
    ]);
    expect(a.moves).toEqual([]);
    expect(a.unmatchedDeletes).toEqual([]);
  });

  it("reports a genuine deletion as a deletion, not a move", () => {
    const a = analysePlanPairs([del("aws_s3_bucket.gone", { bucket: "gone" })]);
    expect(a.moves).toEqual([]);
    expect(a.unmatchedDeletes).toEqual(["aws_s3_bucket.gone"]);
  });

  it("catches a dropped for_each — the ma-04 must_reject case", () => {
    // three instances collapse to one un-keyed resource: two deletes are real
    // losses, and the survivor is only a candidate for one of them.
    const a = analysePlanPairs([
      del('aws_s3_bucket.data["a"]', { bucket: "a" }),
      del('aws_s3_bucket.data["b"]', { bucket: "b" }),
      add("module.data.aws_s3_bucket.this", { bucket: "a" }),
    ]);
    expect(a.moves).toEqual([
      {
        from: 'aws_s3_bucket.data["a"]',
        to: "module.data.aws_s3_bucket.this",
        unknownAttributes: [],
      },
    ]);
    expect(a.unmatchedDeletes).toEqual(['aws_s3_bucket.data["b"]']);
  });
});

describe("describeMissingMoves", () => {
  it("names the moved block a reviewer has to add", () => {
    const lines = describeMissingMoves(
      analysePlanPairs([
        del("aws_s3_bucket.data", { bucket: "b" }),
        add("module.data.aws_s3_bucket.this", { bucket: "b" }),
      ]),
    );
    expect(lines).toEqual([
      "missing `moved { from = aws_s3_bucket.data  to = module.data.aws_s3_bucket.this }`",
    ]);
  });

  it("qualifies a reading that rests on unknown values", () => {
    const lines = describeMissingMoves(
      analysePlanPairs([
        del("aws_s3_bucket.data", { bucket: "b", id: "x" }),
        add("module.data.aws_s3_bucket.this", { bucket: "b" }, { id: true }),
      ]),
    );
    expect(lines[0]).toContain("not known until apply, so this reading is not proven");
  });
});
