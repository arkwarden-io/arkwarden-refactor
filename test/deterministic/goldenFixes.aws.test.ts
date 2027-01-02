// Golden fixes for aws: see test/harness/goldenSuite.ts. Opt in with ARKWARDEN_GOLDEN_FIXES=1.
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GOLDEN_ENABLED, GOLDEN_ROOT, validateTree } from "../harness/goldenFix.ts";
import { registerGoldenSuite } from "../harness/goldenSuite.ts";
import { authenticatedGitStandIn } from "../harness/localRemote.ts";

vi.mock("@arkwarden/ci/gitAuth", () => ({
  $git: vi.fn(),
  $gitFetchWithDeepen: vi.fn(),
}));

import { $git } from "@arkwarden/ci/gitAuth";

vi.mocked($git).mockImplementation(authenticatedGitStandIn);

registerGoldenSuite("aws");

// REF-38: the inline arguments of aws_s3_bucket are still accepted, so only validate's warnings
// show that a patch brought deprecated syntax in
describe.skipIf(!GOLDEN_ENABLED)("deprecated inline arguments", () => {
  it.each(["terraform", "tofu"] as const)(
    "%s validate -json warns for the patch and not for the tree before it",
    { timeout: 300_000 },
    (bin) => {
      const dir = join(GOLDEN_ROOT, "aws", "bad-deprecated-inline-arguments");
      const before = validateTree(bin, join(dir, "before"));
      const after = validateTree(bin, join(dir, "after"));
      expect(before.errors).toEqual([]);
      expect(before.warnings).toEqual([]);
      expect(after.errors).toEqual([]);
      expect(after.warnings.join("\n")).toMatch(/deprecat/i);
    },
  );
});
