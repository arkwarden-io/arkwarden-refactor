/**
 * E12 — the single seam that assembles the prompt a model actually sees for one
 * mode.
 *
 * Before this existed, a mode's guidance was stacked from four files that never
 * met in one place: the mode factory in `modes/<mode>.ts`, the shared PR-body
 * formats in `modes/prFormats.ts`, the org addenda merged by `reviewQuality.ts`,
 * and the per-mode override / summary addendum applied inside
 * `mcp/selectMode.ts`. Each layer had tests; the COMPOSITION had none, so the
 * only artifact that matters — the text handed to the agent — was the one thing
 * nothing asserted on.
 *
 * `assemblePrompt` is that composition, pure and testable.
 * {@link ../mcp/selectMode.ts `SelectModeTool`} calls it, so the snapshots in
 * `assemblePrompt.test.ts` pin the real artifact rather than a reconstruction of
 * it — a reconstruction would drift from the shipped path exactly when it
 * mattered.
 *
 * Layer order is load-bearing and must not be reordered casually: engine-owned
 * text first, org policy second, run-scoped addenda last. An org addendum that
 * preceded the engine prompt would read as the primary instruction, which is
 * precisely the inversion the addendum headings in `reviewQuality.ts` tell the
 * agent has NOT happened.
 */

import type { Mode } from "./types.ts";

/**
 * Modes that inherit another mode's org instruction key.
 *
 * IncrementalReview and TerraformCodeReview inherit Review's (the org's
 * `review_instructions` + `fp_filtering_instructions` land on the "Review" key);
 * Fix inherits Build's. Without TerraformCodeReview here its FP addendum never
 * reaches the mode, and its verification pass then asks the orchestrator to
 * include a `### Finding precedents — org addendum` section that does not exist.
 */
export const MODE_INSTRUCTION_PARENT: Record<string, string> = {
  IncrementalReview: "Review",
  TerraformCodeReview: "Review",
  Fix: "Build",
};

/** The `modeInstructions` key a mode reads its org addendum from. Pure. */
export function modeInstructionKey(modeName: string): string {
  return MODE_INSTRUCTION_PARENT[modeName] ?? modeName;
}

export interface PromptAssemblyContext {
  /**
   * Merged per-mode org instructions, keyed by mode name — the output of
   * `mergeRemediationModeInstructions(mergeReviewModeInstructions(...))` in
   * `main.ts`. Keys are looked up through {@link modeInstructionKey}.
   */
  modeInstructions: Record<string, string>;
  /**
   * Replaces the mode's OWN prompt (not appended to it) — today only Plan's
   * `PlanEdit` variant, chosen when an existing plan comment was found. It is a
   * replacement because the edit workflow contradicts the create workflow step
   * for step; stacking them would hand the agent both.
   */
  overrideGuidance?: string | undefined;
  /**
   * Run-scoped addendum appended last, currently the PR-summary snapshot step
   * for the summary-bearing modes. Empty string when it does not apply.
   */
  summaryAddendum?: string | undefined;
}

export interface AssembledPrompt {
  modeName: string;
  description: string;
  /** The composed guidance — exactly what `select_mode` returns to the agent. */
  orchestratorGuidance: string;
}

/**
 * Compose one mode's full orchestrator guidance. Pure and total: a mode with no
 * prompt, no org instructions and no addenda assembles to an empty guidance
 * string rather than throwing, because a custom user-defined mode legitimately
 * carries only a description.
 */
export function assemblePrompt(mode: Mode, ctx: PromptAssemblyContext): AssembledPrompt {
  const engineOwned = ctx.overrideGuidance ?? mode.prompt ?? "";
  const orgPolicy = ctx.modeInstructions[modeInstructionKey(mode.name)] ?? "";
  const runScoped = ctx.summaryAddendum ?? "";
  return {
    modeName: mode.name,
    description: mode.description,
    orchestratorGuidance: [engineOwned, orgPolicy, runScoped]
      .map((part) => part.trim())
      .filter(Boolean)
      .join("\n\n"),
  };
}
