// A `for_each` moving from a resource onto the module call that now wraps it
// repeats BOTH sides of every `moved` block, at different levels. A block whose
// key sits on one side only points at an address the repetition no longer has:
// Terraform plans the instance as a destroy and a create (measured against
// terraform 1.15 with `terraform_data`). The proof used to read the key off
// either side and called such a refactor proven.
import { describe, expect, it } from "vitest";
import { computeEquivalence } from "#app/mcp/terraform/refactor/equivalence";
import type { Multiplicity, ResourceRef } from "#app/mcp/terraform/refactor/resources";

const forEach = (at: "module" | "resource"): Multiplicity[] => [
  { kind: "for_each", expression: 'toset(["logs"])', at },
];
const ref = (address: string, multiplicity: Multiplicity[]): ResourceRef => ({
  root: "",
  address,
  key: "aws_s3_bucket.data",
  type: "aws_s3_bucket",
  name: address.endsWith(".this") ? "this" : "data",
  argNames: ["bucket"],
  multiplicity,
});
const before = [ref("aws_s3_bucket.data", forEach("resource"))];
const after = [ref("module.data.aws_s3_bucket.this", forEach("module"))];

it("is not proven when the block's `to` side drops the instance key", () => {
  const r = computeEquivalence(before, after, [
    { from: 'aws_s3_bucket.data["logs"]', to: "module.data.aws_s3_bucket.this" },
  ]);
  expect(r.verdict).not.toBe("proven");
  expect(r.relevelled_repetitions[0]?.keys_verified).toBe(false);
  expect(r.reasons.join(" ")).toContain('NO `moved {}` block: "logs"');
});

it("is not proven when the two sides name different keys", () => {
  const r = computeEquivalence(before, after, [
    { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["audit"].aws_s3_bucket.this' },
  ]);
  expect(r.verdict).not.toBe("proven");
  expect(r.relevelled_repetitions[0]?.keys_verified).toBe(false);
});

it("is proven when each side names the same key", () => {
  const r = computeEquivalence(before, after, [
    { from: 'aws_s3_bucket.data["logs"]', to: 'module.data["logs"].aws_s3_bucket.this' },
  ]);
  expect(r.relevelled_repetitions[0]?.keys_verified).toBe(true);
  expect(r.verdict).toBe("proven");
});

// The key has to sit where the repetition does. `module.data.aws_s3_bucket.this["logs"]`
// names an instance of a resource that is no longer repeated, while the instance
// that exists is `module.data["logs"].…` — the same destroy and create as a
// missing key.
it("is not proven when the `to` side writes the key on the resource, not the module call", () => {
  const r = computeEquivalence(before, after, [
    { from: 'aws_s3_bucket.data["logs"]', to: 'module.data.aws_s3_bucket.this["logs"]' },
  ]);
  expect(r.verdict).toBe("declined");
  expect(r.relevelled_repetitions[0]?.keys_verified).toBe(false);
  expect(r.reasons.join(" ")).toContain('NO `moved {}` block: "logs"');
});

it("is not proven when the `from` side writes the key at the wrong level", () => {
  const r = computeEquivalence(after, before, [
    { from: 'module.data.aws_s3_bucket.this["logs"]', to: 'aws_s3_bucket.data["logs"]' },
  ]);
  expect(r.verdict).toBe("declined");
  expect(r.relevelled_repetitions[0]?.keys_verified).toBe(false);
});

it("is proven in the reverse direction when each key sits on its repeating level", () => {
  const r = computeEquivalence(after, before, [
    { from: 'module.data["logs"].aws_s3_bucket.this', to: 'aws_s3_bucket.data["logs"]' },
  ]);
  expect(r.relevelled_repetitions[0]?.keys_verified).toBe(true);
  expect(r.verdict).toBe("proven");
});

it("is not proven when one side writes the key on both levels", () => {
  const r = computeEquivalence(before, after, [
    {
      from: 'aws_s3_bucket.data["logs"]',
      to: 'module.data["logs"].aws_s3_bucket.this["logs"]',
    },
  ]);
  expect(r.verdict).not.toBe("proven");
});

describe("under a module call that does not repeat", () => {
  const nestedBefore = [ref("module.env.aws_s3_bucket.data", forEach("resource"))];
  const nestedAfter = [ref("module.env.module.data.aws_s3_bucket.this", forEach("module"))];

  it("is not proven when the resource-level key moves onto the enclosing call", () => {
    const r = computeEquivalence(nestedAfter, nestedBefore, [
      {
        from: 'module.env.module.data["logs"].aws_s3_bucket.this',
        to: 'module.env["logs"].aws_s3_bucket.data',
      },
    ]);
    expect(r.verdict).toBe("declined");
    expect(r.relevelled_repetitions[0]?.keys_verified).toBe(false);
  });

  it("is not proven when the module-level key is written on the resource", () => {
    const r = computeEquivalence(nestedBefore, nestedAfter, [
      {
        from: 'module.env.aws_s3_bucket.data["logs"]',
        to: 'module.env.module.data.aws_s3_bucket.this["logs"]',
      },
    ]);
    expect(r.verdict).toBe("declined");
    expect(r.relevelled_repetitions[0]?.keys_verified).toBe(false);
  });

  // a single module-level repetition on a path through two calls is on one of
  // them, and the chain does not record which — so neither placement is proven
  it.each([
    'module.env["logs"].module.data.aws_s3_bucket.this',
    'module.env.module.data["logs"].aws_s3_bucket.this',
  ])("leaves %s unsettled rather than proven", (to) => {
    const r = computeEquivalence(nestedBefore, nestedAfter, [
      { from: 'module.env.aws_s3_bucket.data["logs"]', to },
    ]);
    expect(r.verdict).toBe("unverifiable");
    expect(r.relevelled_repetitions[0]?.keys_verified).toBeUndefined();
  });
});

// A chain's middle address belongs to neither tree, so its level is unknown:
// here every block names "logs", yet the last hop writes it on the resource and
// Terraform lands the instance where the repetition is not.
it("does not prove a chain through an address neither tree attributes", () => {
  const r = computeEquivalence(before, after, [
    { from: 'aws_s3_bucket.data["logs"]', to: 'module.tmp["logs"].aws_s3_bucket.this' },
    {
      from: 'module.tmp["logs"].aws_s3_bucket.this',
      to: 'module.data.aws_s3_bucket.this["logs"]',
    },
  ]);
  expect(r.verdict).not.toBe("proven");
});
