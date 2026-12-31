import { runMode } from "#app/mcp/guardrails/paths";
import type { ToolState } from "#app/toolState";
/**
 * The `show_findings` input: which of the findings gate's concerns a run writes as
 * annotations. Presentation only: the findings-* outputs, the gate verdict and the
 * SARIF file are the same whatever it says.
 *
 * - `auto` (the default): a tidy mode annotates only what the change introduced, and
 *   every other mode annotates as it always has.
 * - `always`: every mode annotates as it always has, tidy modes included.
 * - `never`: no mode writes findings annotations.
 *
 * A tidy mode restructures, upgrades or rightsizes a tree; it does not fix findings.
 * Its gate scan reads the tree before the change, so every concern it holds is the
 * existing backlog, which the tidy pull request neither added nor claims to address.
 * Under `auto` those are not annotated. When the gate judged a base comparison (the
 * concerns the change introduced against its base), those are still annotated.
 */

/** The values `show_findings` takes. */
export const SHOW_FINDINGS_VALUES = ["auto", "always", "never"] as const;

export type ShowFindings = (typeof SHOW_FINDINGS_VALUES)[number];

/** The modes that tidy a tree rather than fix or review it, in canonical casing. */
export const TIDY_MODES: ReadonlySet<string> = new Set([
  "Refactor",
  "UpdateDependencies",
  "ModernizeDeprecated",
  "CostOptimization",
]);

/**
 * What decides how a run shows its findings gate: its mode, `show_findings` (unset is `auto`), and
 * the inputs that ask for a complete scan (see {@link scanWasNotSetUp}).
 */
export interface FindingsPresentation {
  mode?: string | undefined;
  showFindings?: ShowFindings | undefined;
  blockOnInconclusive?: boolean | undefined;
  refactorSource?: string | undefined;
}

/**
 * The run's presentation: the pinned mode, else the one the agent selected (an
 * unpinned run that selected none is not a tidy mode).
 */
export function findingsPresentationOf(
  payload: FindingsPresentation,
  toolState: Pick<ToolState, "selectedMode">,
): FindingsPresentation {
  return {
    mode: payload.mode ?? runMode({ toolState }),
    showFindings: payload.showFindings,
    blockOnInconclusive: payload.blockOnInconclusive,
    refactorSource: payload.refactorSource,
  };
}

/**
 * Whether the gate's judged concerns are written as annotations. `judgesIntroduced` is
 * true when they are the concerns the change introduced against its base, false when
 * they are every active concern of the tree.
 */
export function annotatesGateFindings(
  presentation: FindingsPresentation,
  judgesIntroduced: boolean,
): boolean {
  const show = presentation.showFindings ?? "auto";
  if (show === "never") return false;
  if (show === "always") return true;
  return judgesIntroduced || !TIDY_MODES.has(presentation.mode ?? "");
}

const TRIVY_MISSING = "trivy did not run: trivy not installed";
const CHECKOV_MISSING = "checkov did not run: checkov not installed";
const TFLINT_MISSING = "tflint did not run: tflint not installed";

/**
 * Whether a tidy run has no scan because its workflow never set one up: neither Trivy nor Checkov
 * is installed, and nothing else is missing from the scan. That is a choice, so the run states it
 * once as a notice. The verdict is `inconclusive` either way, never a pass.
 *
 * False, so the run warns, when one of the two is installed (the other was meant to be), when the
 * scan has any other gap, and when `block_on_inconclusive` or `refactor_source: third-party` asks
 * for what only a scan can answer.
 */
export function scanWasNotSetUp(presentation: FindingsPresentation, gaps: string[]): boolean {
  if (!TIDY_MODES.has(presentation.mode ?? "")) return false;
  if (presentation.blockOnInconclusive || presentation.refactorSource === "third-party") {
    return false;
  }
  return (
    gaps.includes(TRIVY_MISSING) &&
    gaps.includes(CHECKOV_MISSING) &&
    gaps.every((g) => g === TRIVY_MISSING || g === CHECKOV_MISSING || g === TFLINT_MISSING)
  );
}
