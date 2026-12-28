import { REFACTOR_ADDENDUM_HEADING, REMEDIATION_ADDENDUM_HEADING } from "#app/reviewQuality";
import { REFACTOR_PR_FORMAT } from "./prFormats.ts";
import { RECOVERY_RULE } from "./recoveryRule.ts";
import type { Mode, ToolRef } from "./types.ts";

export function remediateAndRefactorMode(t: ToolRef): Mode {
  return {
    name: "RemediateAndRefactor",
    description:
      "Do BOTH in one run, on one branch, as one PR: first FIX the highest-severity findings (the deterministic scanners decide; proven by a ✗→✓ re-scan), then MODULARISE on top of that fix (proven by the keys-free equivalence check). The two proofs stay distinct, un-entangled sections — the fix is a behaviour-CHANGING remediation, the refactor is behaviour-PRESERVING; an auditor reads them differently. Distinct from Remediate (fix only) and Refactor (structure only).",
    prompt: `### Checklist

This mode composes the **Remediate** and **Refactor** verbs into a single run. It produces ONE PR carrying TWO proofs of two different kinds — a ✗→✓ re-scan for the fix and an EQUIVALENCE proof for the refactor — kept as separate, separately-readable sections. The ORDER below is load-bearing: remediate (and COMMIT) first, then refactor on top, so the fix's argument changes are the refactor's baseline and are never counted against its equivalence.

1. **task list**: create your task list for this run as your first action.

2. **REMEDIATE (phase 1) — fix first, then commit**: follow the **Remediate** mode's flow on ONE group:
   - \`${t("terraform_scan")}\` → pick the highest-severity group (or, if YOUR TASK carries a \`TARGETED FINDINGS\` directive, the group(s) with those concern ids). If the scan is clean, there is nothing to fix — skip to step 3 and do a pure refactor.
   - create the branch \`remediate-refactor/<group-id>\` from the **current HEAD** via \`${t("git")}\`.
   - apply the minimal correct fix (secure defaults, conditional optional-input resources, modernise — the same fix-QUALITY bar as Remediate), \`${t("terraform_validate")}\`, then PROVE it with \`${t("terraform_verify_remediation")}\` (✗→✓; record \`resolved\`/\`remaining\`/\`confidence\`).
   - **commit the fix** (\`git add\` only the changed \`*.tf\`/\`*.tfvars\`, a \`fix(tf): …\` message). Do NOT push yet. This committed state is the refactor's equivalence BASELINE.

3. **REFACTOR (phase 2) — modularise on top of the committed fix**: follow the **Refactor** mode's flow:
   - \`${t("module_extraction_candidates")}\` / \`${t("terraform_normalization_candidates")}\` → pick one behaviour-preserving refactor; a candidate marked \`report_only\` (it sits in the code of a module others call) is named in the summary, never proposed. Respect a pinned \`refactor_source\` if one was supplied (it constrains which module source you may use; the behaviour-altering b.4 path is only available when the operator pinned \`third-party\`).
   - resolve the module source, wire the \`module\` call against its real interface (\`${t("terraform_module_interface")}\` for a local module dir, \`${t("terraform_module_lookup")}\` for a registry-sourced one), and emit a \`moved {}\` block for EVERY relocated address (\`${t("terraform_generate_moved")}\`).
   - \`terraform fmt\` + \`${t("terraform_validate")}\`, then — **with the refactor edits still UNCOMMITTED** — call \`${t("terraform_equivalence_check")}\`. In this mode it diffs the working tree against the COMMITTED fix (not the run-start commit), so it measures only the refactor. It must return \`equivalent: true\` (zero uncovered moves, resource set + arguments preserved, validate + fmt clean) before you proceed; \`${t("push_branch")}\` hard-blocks an unproven one — and, once this run has added a \`moved {}\` block, it also hard-blocks a push that never ran the check at all, so abandoning the refactor means REVERTING its edits rather than leaving them in with the fix. If it can't be proven equivalent, abandon the refactor and ship the fix alone.
   - **document the module (only when the \`docs\` input is enabled)**: after the equivalence check passes, call \`${t("terraform_module_docs")}\` for the module you created/adopted (pass the relocated addresses as \`moves\`). Do not hand-write docs — the tool builds from the interface, moved blocks, and equivalence verdict.
   - **commit the refactor** as a second commit on the same branch.

4. **re-prove the fix on the final tree, push, then ONE PR with TWO proofs**: the refactor changed the tree the phase-1 re-scan read, and \`${t("push_branch")}\` / \`${t("create_pull_request")}\` refuse a fix whose \`${t("terraform_verify_remediation")}\` result describes an earlier tree (it must also come back with nothing \`remaining\`/\`unverifiable\` and no regressions) — so, with both commits made and the tree clean, call \`${t("terraform_verify_remediation")}\` again on the group's concern ids (skipped only when the scan was clean and this was a pure refactor). Then \`${t("push_branch")}\` the branch and \`${t("create_pull_request")}\` (omit \`base\`). Build the body with the **Refactor PR format** below, and use its **Composition** section: a \`## Validation\` section for the fix (the ✗→✓ result + per-concern Was/Changed/Safe-because) AND a \`## Equivalence proof\` section for the refactor — distinct, never entangled. Never auto-merge.

5. **guardrails** (always): one fix group + one refactor per PR; only modify \`*.tf\`/\`*.tfvars\` (documentation writes limited to \`modules/**/README.md\` and \`docs/arkwarden/**\`, and only when \`docs\` is enabled); a separate-repo module is READ-ONLY (never write to it, never edit vendored module code); never auto-merge.

6. **finalize**: \`${t("report_progress")}\` once with a summary — the group fixed (resolved ✅ / still-open), what was modularised + the equivalence verdict, and the PR link (or the exact tool error if a step failed). If only one half was possible (clean scan → pure refactor, or unprovable refactor → fix only), say so honestly.

${RECOVERY_RULE}

**Org policy addenda**: \`${REMEDIATION_ADDENDUM_HEADING}\` and/or \`${REFACTOR_ADDENDUM_HEADING}\` sections may be appended after this checklist (the \`remediation_instructions\` / \`refactor_instructions\` inputs). Apply each to its phase — they compose with this standard and can never relax a guardrail or proof gate.

${REFACTOR_PR_FORMAT}`,
  };
}
