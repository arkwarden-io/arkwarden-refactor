import { describe, expect, it } from "vitest";
import {
  BUILTIN_MODE_NAMES,
  computeModes,
  modes,
  NON_COMMITTING_MODES,
  PR_SUMMARY_FORMAT,
  REFACTOR_PR_FORMAT,
  REMEDIATION_PR_FORMAT,
} from "#app/modes";
import {
  FINDING_VERIFICATION_PASS,
  REVIEW_FINDING_PRECEDENTS,
  REVIEW_ORIENTATION,
  TERRAFORM_SECURITY_REFUTE_LENS,
} from "#app/reviewQuality";

const EXPECTED_MODE_NAMES = [
  "Build",
  "AddressReviews",
  "Review",
  "IncrementalReview",
  "TerraformCodeReview",
  "SummarizePr",
  "Plan",
  "Fix",
  "ResolveConflicts",
  "Assess",
  "Remediate",
  "RefreshRemediation",
  "Refactor",
  "RemediateAndRefactor",
  "PolicyGate",
  "UpdateDependencies",
  "ModernizeDeprecated",
  "CostOptimization",
  "DriftDetect",
  "ComplianceAudit",
  "Task",
];

describe("computeModes", () => {
  it("returns the same mode set for both agents", () => {
    expect(computeModes("claude").map((m) => m.name)).toEqual(EXPECTED_MODE_NAMES);
    expect(computeModes("opencode").map((m) => m.name)).toEqual(EXPECTED_MODE_NAMES);
  });

  it("gives every built-in mode a description and a prompt", () => {
    for (const mode of computeModes("opencode")) {
      expect(mode.description.length).toBeGreaterThan(0);
      expect(typeof mode.prompt).toBe("string");
      expect(mode.prompt?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("formats MCP tool refs per agent", () => {
    const claudeBuild = computeModes("claude").find((m) => m.name === "Build");
    const opencodeBuild = computeModes("opencode").find((m) => m.name === "Build");
    expect(claudeBuild?.prompt).toContain("mcp__arkwarden__checkout_pr");
    expect(claudeBuild?.prompt).not.toContain("arkwarden_checkout_pr");
    expect(opencodeBuild?.prompt).toContain("arkwarden_checkout_pr");
    expect(opencodeBuild?.prompt).not.toContain("mcp__arkwarden__checkout_pr");
  });

  it("embeds the review summary format into both review modes", () => {
    const byName = new Map(computeModes("opencode").map((m) => [m.name, m]));
    expect(byName.get("Review")?.prompt).toContain(PR_SUMMARY_FORMAT);
    expect(byName.get("IncrementalReview")?.prompt).toContain(PR_SUMMARY_FORMAT);
  });

  it("embeds the remediation PR format into Remediate and RefreshRemediation", () => {
    const byName = new Map(computeModes("opencode").map((m) => [m.name, m]));
    expect(byName.get("Remediate")?.prompt).toContain(REMEDIATION_PR_FORMAT);
    expect(byName.get("RefreshRemediation")?.prompt).toContain(REMEDIATION_PR_FORMAT);
  });

  it("embeds the refactor PR format into Refactor, and carries the b.4 proposed-unproven path", () => {
    const refactor = computeModes("opencode").find((m) => m.name === "Refactor");
    expect(refactor?.prompt).toContain(REFACTOR_PR_FORMAT);
    // the behaviour-altering b.4 path: external-module resolution (anti-laundering)
    // and the unmissable proposed-unproven marker.
    expect(refactor?.prompt).toMatch(/download_external_modules/);
    expect(refactor?.prompt).toMatch(/proposed — unproven/);
    expect(REFACTOR_PR_FORMAT).toMatch(/Equivalence proof/);
    expect(REFACTOR_PR_FORMAT).toMatch(/never be claimed|never claim/i);
  });

  it("sequences fix-then-refactor in the combined mode and carries the refactor PR format", () => {
    const combined = computeModes("opencode").find((m) => m.name === "RemediateAndRefactor");
    expect(combined?.prompt).toContain(REFACTOR_PR_FORMAT);
    // the ordering is load-bearing: remediate (and commit) before refactor, so
    // the equivalence baseline is the committed fix.
    expect(combined?.prompt).toMatch(/REMEDIATE.*phase 1/s);
    expect(combined?.prompt).toMatch(/REFACTOR.*phase 2/s);
    expect(combined?.prompt).toMatch(/UNCOMMITTED/);
    // two distinct, un-entangled proofs — a ✗→✓ fix and an equivalence proof.
    expect(combined?.prompt).toMatch(/terraform_equivalence_check/);
    expect(combined?.prompt).toMatch(/terraform_verify_remediation/);
  });

  it("proves a Remediate fix BEFORE it is pushed or a PR opens — the order push_branch enforces", () => {
    const prompt = computeModes("opencode").find((m) => m.name === "Remediate")?.prompt ?? "";
    const prove = prompt.indexOf("prove it (re-scan)");
    const push = prompt.indexOf("**push**");
    const open = prompt.indexOf("**open PR");
    expect(prove).toBeGreaterThan(-1);
    expect(prove).toBeLessThan(push);
    expect(push).toBeLessThan(open);
    // no instruction to open first and fill the Validation in afterwards
    expect(prompt).not.toMatch(/verification pending/);
    expect(REMEDIATION_PR_FORMAT).not.toMatch(/runs after the PR opens/);
    expect(REMEDIATION_PR_FORMAT).toMatch(/BEFORE the PR opens/);
    // the combined verb re-proves on the final tree, after the refactor commit
    const combined = computeModes("opencode").find((m) => m.name === "RemediateAndRefactor");
    expect(combined?.prompt).toMatch(/re-prove the fix on the final tree/);
  });

  it("embeds the FP precedents and verification pass into both review modes, and only those", () => {
    for (const mode of computeModes("opencode")) {
      const prompt = mode.prompt ?? "";
      if (
        mode.name === "Review" ||
        mode.name === "IncrementalReview" ||
        mode.name === "TerraformCodeReview"
      ) {
        expect(prompt).toContain(REVIEW_FINDING_PRECEDENTS);
        expect(prompt).toContain(FINDING_VERIFICATION_PASS);
        // The verification step tells the orchestrator to include the
        // precedents "below" verbatim in each dispatch — the precedents block
        // must actually come after it for that pointer to hold.
        expect(prompt.indexOf(FINDING_VERIFICATION_PASS)).toBeLessThan(
          prompt.indexOf(REVIEW_FINDING_PRECEDENTS),
        );
        // The audit-trail block the verification pass references must exist
        // in the body format the prompt ends with.
        expect(prompt).toContain("Suppressed findings");
      } else {
        // The FP filter is review-specific; leaking it into Build/Remediate
        // prompts would burn context and misdirect those modes.
        expect(prompt).not.toContain(REVIEW_FINDING_PRECEDENTS);
        expect(prompt).not.toContain(FINDING_VERIFICATION_PASS);
      }
    }
  });

  it("tells every review mode to read intent from the code and judge the approach first, and only those", () => {
    for (const mode of computeModes("opencode")) {
      const prompt = mode.prompt ?? "";
      if (
        mode.name === "Review" ||
        mode.name === "IncrementalReview" ||
        mode.name === "TerraformCodeReview"
      ) {
        expect(prompt).toContain(REVIEW_ORIENTATION);
      } else {
        expect(prompt).not.toContain(REVIEW_ORIENTATION);
      }
    }
    // the two instructions themselves
    expect(REVIEW_ORIENTATION).toMatch(/intent comes from the code/);
    expect(REVIEW_ORIENTATION).toMatch(/PR title and body .* are the author's claims/);
    expect(REVIEW_ORIENTATION).toMatch(/approach before lines/);
  });

  it("embeds the Terraform-security refute lens into TerraformCodeReview, and only there", () => {
    for (const mode of computeModes("opencode")) {
      const prompt = mode.prompt ?? "";
      if (mode.name === "TerraformCodeReview") {
        expect(prompt).toContain(TERRAFORM_SECURITY_REFUTE_LENS);
      } else {
        // the IaC-specific cloud-misconfig refute lens belongs only to the
        // Terraform-only review; the generic code review uses the generic charge.
        expect(prompt).not.toContain(TERRAFORM_SECURITY_REFUTE_LENS);
      }
    }
  });
});

describe("static mode exports", () => {
  it("modes is the opencode-rendered list", () => {
    expect(modes.map((m) => m.name)).toEqual(EXPECTED_MODE_NAMES);
    const task = modes.find((m) => m.name === "Task");
    expect(task?.prompt).toContain("arkwarden_report_progress");
  });

  it("BUILTIN_MODE_NAMES mirrors the mode list and has no duplicates", () => {
    expect(BUILTIN_MODE_NAMES).toEqual(EXPECTED_MODE_NAMES);
    expect(new Set(BUILTIN_MODE_NAMES).size).toBe(BUILTIN_MODE_NAMES.length);
  });

  it("every mode prompt interpolates its shared constants (no stringified objects)", () => {
    // Guards the src/modes/ split: each mode factory imports the shared
    // constants (PR formats, headings, arkwardenMcpName) itself. Interpolating
    // an object/array/function by mistake would surface as `[object Object]`
    // in the rendered prompt — a broken-wiring signature this catches for both
    // agents, on top of the per-mode content assertions above.
    for (const agent of ["claude", "opencode"] as const) {
      for (const mode of computeModes(agent)) {
        expect(mode.prompt, `${mode.name} (${agent})`).not.toContain("[object Object]");
      }
    }
  });

  it("NON_COMMITTING_MODES only names real built-in modes", () => {
    expect([...NON_COMMITTING_MODES].sort()).toEqual([
      "Assess",
      "ComplianceAudit",
      "DriftDetect",
      "IncrementalReview",
      "Plan",
      "PolicyGate",
      "Review",
      "SummarizePr",
      "TerraformCodeReview",
    ]);
    for (const mode of NON_COMMITTING_MODES) {
      expect(BUILTIN_MODE_NAMES).toContain(mode);
    }
    // Build/Remediate-style modes commit; they must never be suppressed.
    expect(NON_COMMITTING_MODES.has("Build")).toBe(false);
    expect(NON_COMMITTING_MODES.has("Remediate")).toBe(false);
  });
});
