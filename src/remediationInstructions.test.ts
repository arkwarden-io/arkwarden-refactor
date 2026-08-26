import { describe, expect, it } from "vitest";
import { computeModes } from "#app/modes";
import {
  mergeRemediationModeInstructions,
  REFACTOR_ADDENDUM_HEADING,
  REMEDIATION_ADDENDUM_HEADING,
} from "#app/reviewQuality";
import { resolveEffectivePrompt, VETTED_MODE_PROMPTS } from "#app/utils/config/payload";

describe("mergeRemediationModeInstructions", () => {
  it("returns the base untouched when neither input is set", () => {
    const base = { Remediate: "backend rules", Review: "review rules" };
    expect(mergeRemediationModeInstructions(base, {})).toBe(base);
    expect(mergeRemediationModeInstructions(base, { remediationInstructions: "  " })).toBe(base);
  });

  it("appends remediation policy under its heading on Remediate (base preserved)", () => {
    const merged = mergeRemediationModeInstructions(
      { Remediate: "backend rules" },
      { remediationInstructions: "prefer KMS CMKs over AWS-managed keys" },
    );
    // additive: the pre-existing text is still present alongside the addendum.
    expect(merged.Remediate).toContain("backend rules");
    expect(merged.Remediate).toContain(REMEDIATION_ADDENDUM_HEADING);
    expect(merged.Remediate).toContain("prefer KMS CMKs over AWS-managed keys");
    expect(merged.Remediate?.indexOf("backend rules")).toBeLessThan(
      merged.Remediate?.indexOf(REMEDIATION_ADDENDUM_HEADING) ?? -1,
    );
  });

  it("remediation policy also lands on RemediateAndRefactor's key", () => {
    const merged = mergeRemediationModeInstructions(
      {},
      { remediationInstructions: "org remediation policy" },
    );
    expect(merged.Remediate).toContain("org remediation policy");
    expect(merged.RemediateAndRefactor).toContain("org remediation policy");
    expect(merged.Refactor).toBeUndefined();
  });

  it("refactor policy composes onto Refactor AND RemediateAndRefactor (the combined mode inherits it)", () => {
    const merged = mergeRemediationModeInstructions(
      { Refactor: "backend refactor rules" },
      { refactorInstructions: "module names are kebab-case" },
    );
    expect(merged.Refactor).toContain("backend refactor rules");
    expect(merged.Refactor).toContain(REFACTOR_ADDENDUM_HEADING);
    expect(merged.Refactor).toContain("module names are kebab-case");
    expect(merged.RemediateAndRefactor).toContain("module names are kebab-case");
  });

  it("both inputs together stack both addenda on the combined mode", () => {
    const merged = mergeRemediationModeInstructions(
      {},
      { remediationInstructions: "fix policy", refactorInstructions: "structure policy" },
    );
    const combined = merged.RemediateAndRefactor ?? "";
    expect(combined).toContain(REMEDIATION_ADDENDUM_HEADING);
    expect(combined).toContain(REFACTOR_ADDENDUM_HEADING);
    expect(combined.indexOf("fix policy")).toBeLessThan(combined.indexOf("structure policy"));
  });

  it("does not touch other modes", () => {
    const merged = mergeRemediationModeInstructions(
      { Review: "review rules" },
      { remediationInstructions: "fix policy" },
    );
    expect(merged.Review).toBe("review rules");
  });
});

describe("addendum heading contract with the mode prompts", () => {
  it("the Remediate / Refactor / RemediateAndRefactor prompts name the exact headings the merge emits", () => {
    const modes = Object.fromEntries(computeModes("claude").map((m) => [m.name, m.prompt ?? ""]));
    expect(modes.Remediate).toContain(REMEDIATION_ADDENDUM_HEADING);
    expect(modes.Refactor).toContain(REFACTOR_ADDENDUM_HEADING);
    expect(modes.RemediateAndRefactor).toContain(REMEDIATION_ADDENDUM_HEADING);
    expect(modes.RemediateAndRefactor).toContain(REFACTOR_ADDENDUM_HEADING);
  });
});

describe("boundary regression — instructions never reopen the free-form prompt path", () => {
  it("a pinned vetted mode still runs the engine-owned standard regardless of instruction inputs", () => {
    // the two paths are independent: instruction addenda travel via
    // modeInstructions; resolveEffectivePrompt still drops a free-form prompt.
    expect(resolveEffectivePrompt("steer the run please", false, "Remediate", false)).toBe(
      VETTED_MODE_PROMPTS.Remediate,
    );
  });
});
