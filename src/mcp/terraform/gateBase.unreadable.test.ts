import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluatePolicyGate } from "#app/mcp/terraform/policyGate";
import { resetCheckedOutPrBase } from "#app/scan/index";

// A pull request run whose base ref cannot be read: git names no commit for it, so
// there is no reviewed state to take a gate input from. The head tree is the
// change's own, so none of its waivers, baseline or Rego policy may stand in.
vi.mock("@arkwarden/scan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/scan")>()),
  resolveBaseCommitRef: () => null,
}));
vi.mock("@arkwarden/scan/internal/gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/scan/internal/gate")>()),
  readFileAtBaseRef: () => ({ kind: "unavailable" }),
  readTreeAtBaseRef: () => ({ kind: "unavailable" }),
}));

let dir: string;
beforeEach(() => {
  resetCheckedOutPrBase();
  vi.stubEnv("GITHUB_BASE_REF", "main");
  dir = mkdtempSync(join(tmpdir(), "gate-base-unreadable-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("a pull request run whose base ref cannot be read", () => {
  it("is inconclusive, not a skipped gate, when the head carries no Rego policy", () => {
    // a change that deleted the policy directory looks exactly like a repo without one
    const gate = evaluatePolicyGate(dir, [], { baseRef: "main" });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.repo).toMatchObject({ skipped: expect.stringMatching(/could not be read/) });
  });

  it("cannot pass on the head's Rego policy", () => {
    mkdirSync(join(dir, "policy"));
    writeFileSync(join(dir, "policy/s3.rego"), "package main\n");
    writeFileSync(
      join(dir, "plan.json"),
      JSON.stringify({ format_version: "1.2", planned_values: {}, resource_changes: [] }),
    );
    const conftest = vi.fn(() => ({
      ok: true as const,
      result: { passed: true, failures: [], warnings: [], tested: 1 },
    }));
    expect(evaluatePolicyGate(dir, [], { baseRef: "main", conftest })?.verdict).toBe(
      "inconclusive",
    );
  });
});
