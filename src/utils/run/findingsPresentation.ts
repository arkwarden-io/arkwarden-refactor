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

/** What decides a run's findings annotations: its mode and `show_findings` (unset is `auto`). */
export interface FindingsPresentation {
  mode?: string | undefined;
  showFindings?: ShowFindings | undefined;
}

/**
 * The run's presentation: the pinned mode, else the one the agent selected (an
 * unpinned run that selected none is not a tidy mode).
 */
export function findingsPresentationOf(
  payload: { mode?: string | undefined; showFindings?: ShowFindings | undefined },
  toolState: Pick<ToolState, "selectedMode">,
): FindingsPresentation {
  return { mode: payload.mode ?? runMode({ toolState }), showFindings: payload.showFindings };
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
