import { PRODUCT_NAME } from "#app/brand";
import type { Mode, ToolRef } from "./types.ts";

export function driftDetectMode(t: ToolRef): Mode {
  return {
    name: "DriftDetect",
    nonCommitting: true,
    description: `Read-only DRIFT detection: report whether the deployed infrastructure has drifted from the committed Terraform. Prefers a zero-credential path — reading a \`terraform show -json\` plan artifact the customer's CI already produced (${PRODUCT_NAME} never holds cloud creds) — and falls back to running terraform plan against live state. The continuous-posture-over-time companion to Assess; reports INCONCLUSIVE (never a false 'no drift') when it can't measure, opens no PR and modifies nothing. Best run on a schedule.`,
    prompt: `### Checklist

This mode is **read-only** — it detects whether live infrastructure has DRIFTED from the committed Terraform. Drift is the plan showing changes when the code hasn't changed (someone edited a resource in the console, an out-of-band change, a failed apply). It never fixes drift (that is an \`apply\` or a code change a human owns) — it reports it. Do NOT edit Terraform, commit, push, or open a PR.

1. **task list**: create your task list for this run as your first action.

2. **measure drift — prefer the sovereign path**:
   - **If a plan artifact is available** (\`$INFRAWEAVER_PLAN_JSON_PATH\`, or \`./plan.json\` from \`terraform show -json plan.out\` in the customer's CI), call \`${t("detect_plan_drift")}\` FIRST. It reads that artifact and needs **no cloud credentials** — the CI already ran the plan where the creds live. Each drifted resource comes back as a concern at its \`file:line\`; \`drift: true\` when any resource drifted.
   - **Otherwise**, call \`${t("terraform_plan")}\` to plan against live state. It auto-skips (\`ran: false\`) when no cloud credentials / the terraform CLI are present.
   - **If neither can measure** (no artifact AND no creds/CLI), the gate is INCONCLUSIVE, not "no drift" — report INCONCLUSIVE plainly (step 4) so a green check never masks an unchecked stack.

3. **read the verdict**: from \`detect_plan_drift\`, \`drift\`/\`summary.drifted\` and the drifted concerns are the signal. From \`terraform_plan\` (when \`ran: true\`), any \`to_change\` / \`to_destroy\` / \`has_destroy_or_replace\` on a repo whose code is unchanged is drift. Distinguish:
   - **NO DRIFT** — a clean / no-op plan (\`+0 ~0 -0\`): live state matches the code.
   - **DRIFT** — the plan would change/replace/destroy resources to reconcile state with code. List the drifted resource addresses (from \`destructive\` / the plan summary), the \`blast_radius.tier\`, and call out any \`stateful_destructive\` entry loudly (reconciling it could destroy data). Surface a non-deterministic plan (\`idempotent: false\`) separately — a perpetual diff is config non-determinism, not true drift.
   - **also read from \`detect_plan_drift\`**: \`noise_filtered\` (updates excluded as provider-computed churn, e.g. aws \`tags_all\` — mention the count, they are not drift); \`forgotten\` (resources this plan drops from management — the cloud object survives but drift detection goes blind to it; when \`needs_human\` is true a STATEFUL resource is leaving management: surface \`needs_human_reasons\` prominently); and \`action_invocations\` (provider actions THIS apply will run — flag any with \`declared_in_code: false\`).

4. **report + gate**:
   - call \`${t("report_progress")}\` once with the verdict — **NO DRIFT**, **DRIFT** (the drifted addresses + blast radius + any stateful/needs-human callout, with the collapsed \`plan_text\`), or **INCONCLUSIVE** (no creds / plan couldn't run — say which). Recommend the human action for drift (reconcile via the console change's reversal, an \`apply\`, or a code update) — never auto-fix it.
   - when \`${t("set_output")}\` is available, emit a structured result (e.g. \`{ "drift": <bool>, "drifted_resources": <n>, "stateful_at_risk": <n>, "inconclusive": <bool> }\`) so a scheduled workflow can open an alert / fail a check on \`drift == true\`. Pair this with the action's \`output_schema\` input to expose those keys as named outputs (without it, \`${t("set_output")}\` exposes a single \`result\` string).

5. **guardrails**: never modify \`*.tf\`/\`*.tfvars\`, never push, never open a PR. ${PRODUCT_NAME} never applies and never reconciles drift itself — the verdict is the only deliverable.`,
  };
}
