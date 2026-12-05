import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_FILE } from "#app/brand";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { loadBaselineForRun, nextBaseline } from "#app/mcp/terraform/baseline";
import { evaluatePolicyGate } from "#app/mcp/terraform/policyGate";
import { loadSuppressionPolicyForRun } from "#app/mcp/terraform/suppressions";
import { runAdvise } from "#app/mcp/terraform/tools/advise";
import type { Concern } from "#app/mcp/terraform/types";
import { resetCheckedOutPrBase } from "#app/utils/config/gateBaseRef";

// A run on an event that checks out a PR's own code (here a `workflow_run` that no
// PR triggered) names no base branch. Its tree is what the change wrote, so the
// gate inputs it carries (waivers, baseline, Rego policy) are not reviewed state.

let dir: string;
beforeEach(() => {
  resetCheckedOutPrBase();
  vi.stubEnv("GITHUB_BASE_REF", "");
  vi.stubEnv("GITHUB_EVENT_NAME", "workflow_run");
  vi.stubEnv("GITHUB_EVENT_PATH", "");
  dir = mkdtempSync(join(tmpdir(), "gate-base-untrusted-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const waiverPolicy = [
  "suppressions:",
  "  - rule: checkov:CKV_AWS_18",
  "    reason: self-approved",
  "    paths: [main.tf]",
].join("\n");

function concern(rule: string, file: string): Concern {
  return {
    id: `${rule}-${file}`,
    source: "checkov",
    rule_id: rule,
    severity: "high",
    category: "security",
    evidence: rule,
    location: { file, line: 1 },
    remediation_hint: null,
  };
}

describe("a run that acts on a PR's code but names no base", () => {
  it("applies no suppression policy from the tree, and says so", () => {
    writeFileSync(join(dir, ".arkwarden.yml"), waiverPolicy);
    const policy = loadSuppressionPolicyForRun(dir);
    expect(policy.suppressions).toEqual([]);
    expect(policy.warnings.join(" ")).toMatch(/no base/);
  });

  it("applies no baseline from the tree", () => {
    writeFileSync(
      join(dir, BASELINE_FILE),
      JSON.stringify(nextBaseline([concern("checkov:CKV_AWS_18", "main.tf")], null, "2026-09-01")),
    );
    const result = loadBaselineForRun(dir);
    expect(result.keys).toBeNull();
    expect(result.note).toMatch(/no base/);
  });

  it("still takes the tree's suppression policy and baseline on a push", () => {
    vi.stubEnv("GITHUB_EVENT_NAME", "push");
    writeFileSync(join(dir, ".arkwarden.yml"), waiverPolicy);
    writeFileSync(
      join(dir, BASELINE_FILE),
      JSON.stringify(nextBaseline([concern("checkov:CKV_AWS_18", "main.tf")], null, "2026-09-01")),
    );
    expect(loadSuppressionPolicyForRun(dir).suppressions).toHaveLength(1);
    expect(loadBaselineForRun(dir).keys?.size).toBe(1);
  });

  it("cannot pass on a Rego policy the tree carries", () => {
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
    const gate = evaluatePolicyGate(dir, [], { headUntrusted: true, conftest });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.notes.join(" ")).toMatch(/no base/);
  });

  it("is inconclusive, not a pass, when the tree carries no Rego policy at all", () => {
    // no base to read the reviewed policy from and none in the tree: "no policy" is
    // exactly what a change that deleted the policy directory looks like.
    const conftest = vi.fn();
    const gate = evaluatePolicyGate(dir, [], { headUntrusted: true, conftest });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.repo).toMatchObject({ skipped: expect.stringMatching(/no base/) });
    expect(conftest).not.toHaveBeenCalled();
  });

  it("hands terraform_advise no waiver or accepted finding as reviewed", () => {
    writeFileSync(
      join(dir, "main.tf"),
      [
        "# arkwarden:ignore:checkov:CKV_AWS_24: trust me",
        'resource "aws_s3_bucket" "logs" {}',
      ].join("\n"),
    );
    writeFileSync(join(dir, ".arkwarden.yml"), waiverPolicy);
    writeFileSync(
      join(dir, BASELINE_FILE),
      JSON.stringify(nextBaseline([concern("checkov:CKV_AWS_18", "main.tf")], null, "2026-09-01")),
    );

    const out = JSON.parse(
      JSON.stringify(runAdvise(buildLocalContext({ cwd: dir }), { paths: ["main.tf"] })),
    );
    const [file] = out.files;
    expect(file.human_reviewed).toBeUndefined();
    expect(file.unreviewed.waivers[0]).toMatchObject({ rule: "checkov:CKV_AWS_24" });
    expect(file.unreviewed.accepted_findings).toEqual(["checkov:CKV_AWS_18"]);
  });
});
