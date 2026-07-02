// changes to mode definitions should be reflected in action.yml's `mode:` input,
// the regenerated docs/action-inputs.md (`npm run docs:inputs`), and the
// human-facing modes reference on the website (terramend.dev/docs/modes —
// terramend-ui src/app/(marketing)/docs/modes/page.tsx).
//
// Each built-in mode lives in its own file in this directory as a
// `(t: ToolRef) => Mode` factory; a new mode means a new file plus a wiring line
// in the `computeModes` array below (the array order is the canonical mode
// order, asserted by modes.test.ts). Shared pieces: ./types.ts (Mode, ToolRef)
// and ./prFormats.ts (the PR-body format constants).
import { type AgentId, formatMcpToolRef } from "#app/external";
import { addressReviewsMode } from "./address-reviews.ts";
import { assessMode } from "./assess.ts";
import { buildMode } from "./build.ts";
import { complianceAuditMode } from "./compliance-audit.ts";
import { costOptimizationMode } from "./cost-optimization.ts";
import { driftDetectMode } from "./drift-detect.ts";
import { fixMode } from "./fix.ts";
import { incrementalReviewMode } from "./incremental-review.ts";
import { modernizeDeprecatedMode } from "./modernize-deprecated.ts";
import { planMode } from "./plan.ts";
import { policyGateMode } from "./policy-gate.ts";
import { refactorMode } from "./refactor.ts";
import { refreshRemediationMode } from "./refresh-remediation.ts";
import { remediateMode } from "./remediate.ts";
import { remediateAndRefactorMode } from "./remediate-and-refactor.ts";
import { resolveConflictsMode } from "./resolve-conflicts.ts";
import { reviewMode } from "./review.ts";
import { summarizePrMode } from "./summarize-pr.ts";
import { taskMode } from "./task.ts";
import { terraformCodeReviewMode } from "./terraform-code-review.ts";
import type { Mode } from "./types.ts";
import { updateDependenciesMode } from "./update-dependencies.ts";

export { PR_SUMMARY_FORMAT, REFACTOR_PR_FORMAT, REMEDIATION_PR_FORMAT } from "./prFormats.ts";
export type { Mode, ToolRef } from "./types.ts";

export function computeModes(agentId: AgentId): Mode[] {
  const t = (toolName: string) => formatMcpToolRef(agentId, toolName);
  return [
    buildMode(t),
    addressReviewsMode(t),
    reviewMode(t),
    incrementalReviewMode(t),
    terraformCodeReviewMode(t),
    summarizePrMode(t),
    planMode(t),
    fixMode(t),
    resolveConflictsMode(t),
    assessMode(t),
    remediateMode(t),
    refreshRemediationMode(t),
    refactorMode(t),
    remediateAndRefactorMode(t),
    policyGateMode(t),
    updateDependenciesMode(t),
    modernizeDeprecatedMode(t),
    costOptimizationMode(t),
    driftDetectMode(t),
    complianceAuditMode(t),
    taskMode(t),
  ];
}

export const modes: Mode[] = computeModes("opencode");

/** built-in mode names in canonical casing. used to validate / canonicalize the
 * `mode` action input so a CI run can pin a mode deterministically instead of
 * relying on the agent's prompt-driven `select_mode` choice. mode names are
 * agent-independent (only the embedded tool refs differ per agent), so the
 * opencode-rendered list is the authoritative name set. */
export const BUILTIN_MODE_NAMES: readonly string[] = modes.map((m) => m.name);

/**
 * modes that legitimately never modify the working tree. used by the post-run
 * dirty-tree gate to suppress the "commit and push" nudge — those modes
 * complete by submitting a review (`Review` / `IncrementalReview`) or by
 * posting a Plan comment (`Plan`), not by touching files. any leftover in the
 * tree at end-of-run is incidental tool noise (e.g. a `node_modules/` from a
 * stray install attempt) on an ephemeral worktree; nudging the agent to
 * commit it would produce a spurious PR.
 */
export const NON_COMMITTING_MODES: ReadonlySet<string> = new Set([
  "Review",
  "IncrementalReview",
  // Terraform-only PR review — submits a review, never touches the tree.
  "TerraformCodeReview",
  "Plan",
  // read-only assessment — reports posture via report_progress, never touches the tree.
  "Assess",
  // read-only policy-as-code gate — reports a conftest verdict, never touches the tree.
  "PolicyGate",
  // read-only drift detection — reports a plan-vs-live verdict, never touches the tree.
  "DriftDetect",
  // read-only compliance audit — reports a controls verdict + OSCAL, never touches the tree.
  "ComplianceAudit",
  // posts a summary COMMENT, never commits to the working tree.
  "SummarizePr",
]);
