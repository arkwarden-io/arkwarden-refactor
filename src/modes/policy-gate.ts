import { PRODUCT_NAME } from "#app/brand";
import type { Mode, ToolRef } from "./types.ts";

export function policyGateMode(t: ToolRef): Mode {
  return {
    name: "PolicyGate",
    nonCommitting: true,
    description:
      "Read-only policy-as-code CI gate: run the repository's own OPA/conftest Rego policies against a Terraform plan and report PASS / FAIL / NOT VERIFIED — the policy counterpart to the Assess security gate. Opens no PR and modifies nothing.",
    prompt: `### Checklist

This mode is **read-only** — a policy-as-code gate, the conftest/OPA companion to Assess. It reports whether the repo's OWN Rego policies pass; it never fixes, edits, commits, pushes, or opens a PR.

1. **task list**: create your task list for this run as your first action.

2. **locate policy**: confirm the repo ships policy-as-code — a \`policy/\`, \`policies/\`, or \`.conftest\` directory of Rego. If none exists, call \`${t("report_progress")}\` with "No policy-as-code found (no policy/, policies/, or .conftest Rego) — nothing to gate." and **stop** (an absent policy set is not a failure).

3. **find the plan to evaluate**: conftest evaluates a Terraform **plan JSON** that a workflow step before this one left in the workspace (\`plan.json\` or \`tfplan.json\`) — produced with the workflow's own cloud credentials, which ${PRODUCT_NAME} never holds. \`${t("terraform_plan")}\` does NOT write one (it deletes its plan file by design), so do not call it for this. With no plan JSON the gate is **NOT VERIFIED, not passing**: report that plainly (step 5) so a green check never masks an unevaluated policy.

4. **evaluate**: call \`${t("policy_check")}\`. It runs conftest against the plan JSON and returns \`passed\` plus any \`failures\`, or a skip \`code\` (\`no_target\`, \`conftest_not_installed\`, \`conftest_not_enabled\`, \`no_policy_dir\`) when it couldn't run — treat any skip as NOT VERIFIED, never PASS.

5. **report + gate**:
   - call \`${t("report_progress")}\` once with the verdict: **PASS** (no failures), **FAIL** (list each \`failures\` entry — the policy, the resource, the message), or **NOT VERIFIED** (conftest / plan / policy dir absent — say which).
   - the enforceable verdict is NOT yours to emit: the engine computed the \`policy-gate\` action output (pass / fail / inconclusive) from the base branch's Rego and the org's approved Cloud rules before you started, and a workflow fails the check on that. Your report explains it; if your reading of \`policy_check\` disagrees with it, say so plainly rather than overriding it.
   - when \`${t("set_output")}\` is available (the workflow passed an \`output_schema\`), still emit the structured result it asks for (e.g. \`{ "passed": <bool>, "violations": <n>, "inconclusive": <bool> }\`) from your \`policy_check\` reading — older workflows require it, and the run fails without it. It is informational; \`policy-gate\` is the verdict.

6. **guardrails**: never modify \`*.tf\`/\`*.tfvars\`, never push, never open a PR or issue. The verdict is the only deliverable.`,
  };
}
