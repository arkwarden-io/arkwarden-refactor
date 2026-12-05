import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planTreeFingerprint } from "#app/mcp/terraform/refactor/workspace";

// The fingerprint a plan records is compared at push time with the tree being
// pushed. It must therefore move whenever any file Terraform or OpenTofu would
// read for that plan moves, or a stale plan passes for a changed tree.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-fingerprint-"));
  writeFileSync(join(dir, "main.tf"), 'resource "aws_s3_bucket" "a" {}\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("planTreeFingerprint", () => {
  it.each([
    "extra.tofu",
    "terraform.tfvars",
    "prod.auto.tfvars",
    "extra.tf.json",
    "extra.tofu.json",
    "terraform.tfvars.json",
  ])("changes when %s is added or edited", (name) => {
    const before = planTreeFingerprint(dir);
    writeFileSync(join(dir, name), "{}\n");
    const added = planTreeFingerprint(dir);
    expect(added).not.toBe(before);
    writeFileSync(join(dir, name), '{"edited": true}\n');
    expect(planTreeFingerprint(dir)).not.toBe(added);
  });

  it("is stable for an unchanged tree and ignores unrelated files", () => {
    const before = planTreeFingerprint(dir);
    writeFileSync(join(dir, "README.md"), "docs\n");
    expect(planTreeFingerprint(dir)).toBe(before);
  });
});
