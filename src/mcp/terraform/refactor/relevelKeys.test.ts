// A `for_each` moving from a resource onto the module call that now wraps it
// repeats BOTH sides of every `moved` block, at different levels. A block whose
// key sits on one side only points at an address the repetition no longer has:
// Terraform plans the instance as a destroy and a create (measured against
// terraform 1.15 with `terraform_data`). The proof used to read the key off
// either side and called such a refactor proven.
import { expect, it } from "vitest";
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
