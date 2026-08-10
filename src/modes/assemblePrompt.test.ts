/**
 * E12 — prompt-assembly tests. Two halves, deliberately shaped differently:
 *
 * 1. **Outline snapshot over every built-in mode.** Not the full text: a mode's
 *    own wording already diffs in its own file, and a 21-mode full-text snapshot
 *    is unreviewable — a reviewer scrolling 4,000 lines rubber-stamps it, which
 *    is worse than no snapshot. The outline captures what the mode FILE cannot
 *    show: the section structure, and every MCP tool the prompt tells the agent
 *    to call. A renamed or deleted tool that leaves a dangling prompt reference
 *    is invisible to the type system and shows up here.
 *
 * 2. **Full-text snapshots of the LAYERED cases** — where the four sources
 *    actually meet, and the only place composition bugs can live. These use
 *    short synthetic org instructions so the snapshot stays readable and the
 *    layering (engine text → org policy → run-scoped addendum) is legible at a
 *    glance.
 */

import { describe, expect, it } from "vitest";
import { assemblePrompt, computeModes, modeInstructionKey } from "#app/modes";
import {
  mergeRemediationModeInstructions,
  mergeReviewModeInstructions,
  REFACTOR_ADDENDUM_HEADING,
  REMEDIATION_ADDENDUM_HEADING,
} from "#app/reviewQuality";

const EMPTY = { modeInstructions: {} };

/** Ordered markdown headings + MCP tool refs — the structure a mode file's own
 *  diff cannot show, because the tool refs are interpolated at build time. */
function outline(prompt: string) {
  const headings = [...prompt.matchAll(/^#{2,4} .+$/gm)].map((m) => m[0]);
  const toolRefs = [...new Set([...prompt.matchAll(/`(infraweaver_[a-z_]+)`/g)].map((m) => m[1]))];
  return { headings, toolRefs: toolRefs.sort() };
}

describe("assemblePrompt — the artifact the model sees", () => {
  it("with no org instructions, a mode assembles to exactly its own prompt", () => {
    // The composition must be a no-op in the common case. If this ever fails on
    // whitespace, the mode file has trailing whitespace — fix the file, not this.
    for (const mode of computeModes("opencode")) {
      expect(assemblePrompt(mode, EMPTY).orchestratorGuidance, mode.name).toBe(mode.prompt);
    }
  });

  it("carries the mode's name and description through unchanged", () => {
    const review = computeModes("opencode").find((m) => m.name === "Review");
    if (!review) throw new Error("Review mode missing");
    const assembled = assemblePrompt(review, EMPTY);
    expect(assembled.modeName).toBe("Review");
    expect(assembled.description).toBe(review.description);
  });

  it("assembles a mode with no prompt at all (custom modes carry only a description)", () => {
    const custom = { name: "Custom", description: "a user-defined mode" };
    expect(assemblePrompt(custom, EMPTY).orchestratorGuidance).toBe("");
    expect(
      assemblePrompt(custom, { modeInstructions: { Custom: "do the thing" } }).orchestratorGuidance,
    ).toBe("do the thing");
  });

  /**
   * The inheritance table is the one piece of this seam with no local evidence:
   * nothing in the TerraformCodeReview mode file says its org instructions live
   * under "Review". Getting it wrong is silent — the mode simply runs without
   * the org's review policy, and its verification pass then references a
   * precedents addendum section that was never assembled.
   */
  it("routes inherited modes to their parent's org instruction key", () => {
    expect(modeInstructionKey("IncrementalReview")).toBe("Review");
    expect(modeInstructionKey("TerraformCodeReview")).toBe("Review");
    expect(modeInstructionKey("Fix")).toBe("Build");
    expect(modeInstructionKey("Remediate")).toBe("Remediate");

    const modes = computeModes("opencode");
    const ctx = { modeInstructions: { Review: "ORG REVIEW POLICY", Build: "ORG BUILD POLICY" } };
    for (const name of ["Review", "IncrementalReview", "TerraformCodeReview"]) {
      const mode = modes.find((m) => m.name === name);
      if (!mode) throw new Error(`${name} mode missing`);
      expect(assemblePrompt(mode, ctx).orchestratorGuidance, name).toContain("ORG REVIEW POLICY");
    }
    const fix = modes.find((m) => m.name === "Fix");
    if (!fix) throw new Error("Fix mode missing");
    expect(assemblePrompt(fix, ctx).orchestratorGuidance).toContain("ORG BUILD POLICY");
    // and a mode with no key of its own gets nothing — never a neighbour's policy.
    const plan = modes.find((m) => m.name === "Plan");
    if (!plan) throw new Error("Plan mode missing");
    expect(assemblePrompt(plan, ctx).orchestratorGuidance).toBe(plan.prompt);
  });

  /**
   * Layer ORDER is the security-relevant property. The org-addendum headings
   * tell the agent to apply org policy "alongside (never instead of)" the
   * engine-owned standard; if the org text were assembled first it would read as
   * the primary instruction and the heading would be a lie.
   */
  it("puts engine-owned text first, org policy second, run-scoped addendum last", () => {
    const review = computeModes("opencode").find((m) => m.name === "Review");
    if (!review) throw new Error("Review mode missing");
    const guidance = assemblePrompt(review, {
      modeInstructions: { Review: "ORG POLICY" },
      summaryAddendum: "RUN ADDENDUM",
    }).orchestratorGuidance;
    const engineAt = guidance.indexOf("### Checklist");
    const orgAt = guidance.indexOf("ORG POLICY");
    const runAt = guidance.indexOf("RUN ADDENDUM");
    expect(engineAt).toBeGreaterThanOrEqual(0);
    expect(orgAt).toBeGreaterThan(engineAt);
    expect(runAt).toBeGreaterThan(orgAt);
  });

  it("an override REPLACES the mode's prompt rather than stacking with it", () => {
    // Plan's edit variant contradicts its create variant step for step; handing
    // the agent both would be worse than either.
    const plan = computeModes("opencode").find((m) => m.name === "Plan");
    if (!plan) throw new Error("Plan mode missing");
    const guidance = assemblePrompt(plan, {
      modeInstructions: {},
      overrideGuidance: "### Checklist (editing existing plan)\n\nRevise, do not create.",
    }).orchestratorGuidance;
    expect(guidance).toBe("### Checklist (editing existing plan)\n\nRevise, do not create.");
    expect(guidance).not.toContain(plan.prompt?.slice(0, 40) ?? "");
  });
});

describe("assemblePrompt — outline snapshot per built-in mode", () => {
  it("every built-in mode's section structure and tool references", () => {
    const outlines: Record<string, ReturnType<typeof outline>> = {};
    for (const mode of computeModes("opencode")) {
      outlines[mode.name] = outline(assemblePrompt(mode, EMPTY).orchestratorGuidance);
    }
    expect(outlines).toMatchSnapshot();
  });

  /**
   * The same prompts under the `claude` tool-ref format. Agent-specific
   * formatting is applied by string interpolation inside every mode file, so a
   * change to `formatMcpToolRef` silently rewrites 21 prompts at once — this is
   * the only place that shows it.
   */
  it("tool references under the claude ref format", () => {
    const refs: Record<string, string[]> = {};
    for (const mode of computeModes("claude")) {
      const prompt = assemblePrompt(mode, EMPTY).orchestratorGuidance;
      refs[mode.name] = [
        ...new Set([...prompt.matchAll(/`(mcp__infraweaver__[a-z_]+)`/g)].map((m) => m[1] ?? "")),
      ].sort();
    }
    expect(refs).toMatchSnapshot();
  });
});

describe("assemblePrompt — the layered cases, in full", () => {
  const modes = computeModes("opencode");
  const mode = (name: string) => {
    const found = modes.find((m) => m.name === name);
    if (!found) throw new Error(`${name} mode missing`);
    return found;
  };

  /** The real merger chain from `main.ts`, with short synthetic org inputs. */
  const merged = mergeRemediationModeInstructions(
    mergeReviewModeInstructions(
      { Review: "REPO-SETTINGS REVIEW INSTRUCTIONS" },
      {
        reviewInstructions: "ORG REVIEW INSTRUCTIONS",
        fpFilteringInstructions: "ORG FP PRECEDENT: ignore findings in examples/.",
      },
    ),
    {
      remediationInstructions: "ORG REMEDIATION POLICY: never touch prod state.",
      refactorInstructions: "ORG REFACTOR POLICY: keep module interfaces stable.",
    },
  );

  it("Review — repo-settings instructions, org review instructions, FP addendum", () => {
    // Only the assembled tail is snapshotted: the engine-owned Review prompt is
    // hundreds of lines whose wording diffs in review.ts, and including it would
    // make this snapshot unreadable for the layering it exists to show.
    const guidance = assemblePrompt(mode("Review"), {
      modeInstructions: merged,
    }).orchestratorGuidance;
    const engineOwned = mode("Review").prompt ?? "";
    expect(guidance.startsWith(engineOwned)).toBe(true);
    expect(guidance.slice(engineOwned.length)).toMatchSnapshot();
  });

  it("Remediate — the org remediation addendum lands under its contract heading", () => {
    const guidance = assemblePrompt(mode("Remediate"), {
      modeInstructions: merged,
    }).orchestratorGuidance;
    const engineOwned = mode("Remediate").prompt ?? "";
    expect(guidance).toContain(REMEDIATION_ADDENDUM_HEADING);
    expect(guidance.slice(engineOwned.length)).toMatchSnapshot();
  });

  it("RemediateAndRefactor — BOTH addenda, remediation before refactor", () => {
    const guidance = assemblePrompt(mode("RemediateAndRefactor"), {
      modeInstructions: merged,
    }).orchestratorGuidance;
    const engineOwned = mode("RemediateAndRefactor").prompt ?? "";
    expect(guidance.indexOf(REMEDIATION_ADDENDUM_HEADING)).toBeLessThan(
      guidance.indexOf(REFACTOR_ADDENDUM_HEADING),
    );
    expect(guidance.slice(engineOwned.length)).toMatchSnapshot();
  });

  it("TerraformCodeReview — inherits Review's org text without Review's own prompt", () => {
    const guidance = assemblePrompt(mode("TerraformCodeReview"), {
      modeInstructions: merged,
    }).orchestratorGuidance;
    const engineOwned = mode("TerraformCodeReview").prompt ?? "";
    expect(guidance.startsWith(engineOwned)).toBe(true);
    // it must NOT have absorbed the Review MODE prompt, only Review's org key.
    expect(guidance).not.toContain(mode("Review").prompt?.slice(0, 60) ?? "");
    expect(guidance.slice(engineOwned.length)).toMatchSnapshot();
  });

  it("Review with the PR-summary snapshot addendum appended last", () => {
    const guidance = assemblePrompt(mode("Review"), {
      modeInstructions: merged,
      summaryAddendum:
        "### PR summary snapshot — required step\n\nA rolling summary lives at /tmp/s.md.",
    }).orchestratorGuidance;
    const engineOwned = mode("Review").prompt ?? "";
    expect(guidance.slice(engineOwned.length)).toMatchSnapshot();
  });
});
