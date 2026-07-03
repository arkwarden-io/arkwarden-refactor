import type { Mode, ToolRef } from "./types.ts";

export function policyGateMode(t: ToolRef): Mode {
  return {
    name: "PolicyGate",
    nonCommitting: true,
    description:
      "Read-only policy-as-code CI gate: run the repository's own OPA/conftest Rego policies against a Terraform plan and report PASS / FAIL / INCONCLUSIVE — the policy counterpart to the Assess security gate. Opens no PR and modifies nothing.",
    prompt: `### Checklist

This mode is **read-only** — a policy-as-code gate, the conftest/OPA companion to Assess. It reports whether the repo's OWN Rego policies pass; it never fixes, edits, commits, pushes, or opens a PR.

1. **task list**: create your task list for this run as your first action.

2. **locate policy**: confirm the repo ships policy-as-code — a \`policy/\`, \`policies/\`, or \`.conftest\` directory of Rego. If none exists, call \`${t("report_progress")}\` with "No policy-as-code found (no policy/, policies/, or .conftest Rego) — nothing to gate." and **stop** (an absent policy set is not a failure).

3. **produce a plan to evaluate**: conftest evaluates a Terraform **plan JSON**, so a plan must exist first. Call \`${t("terraform_plan")}\`. It auto-skips (\`ran: false\`) when no cloud credentials / the terraform CLI are present — in that case the gate is **INCONCLUSIVE, not passing**: report that plainly (step 5) so a green check never masks an unevaluated policy.

4. **evaluate**: call \`${t("policy_check")}\`. It runs conftest against the plan JSON and returns \`passed\` plus any \`failures\`, or a skip \`code\` (\`no_target\`, \`conftest_not_installed\`, \`no_policy_dir\`) when it couldn't run — treat any skip as INCONCLUSIVE, never PASS.

5. **report + gate**:
   - call \`${t("report_progress")}\` once with the verdict: **PASS** (no failures), **FAIL** (list each \`failures\` entry — the policy, the resource, the message), or **INCONCLUSIVE** (conftest / plan / policy dir absent — say which).
   - when \`${t("set_output")}\` is available, emit a structured result (e.g. \`{ "passed": <bool>, "violations": <n>, "inconclusive": <bool> }\`) so the workflow can fail the check on \`passed == false\`. Pair this with the action's \`output_schema\` input to make the gate enforceable.

6. **guardrails**: never modify \`*.tf\`/\`*.tfvars\`, never push, never open a PR or issue. The verdict is the only deliverable.`,
  };
}
