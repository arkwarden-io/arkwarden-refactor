import type { Mode, ToolRef } from "./types.ts";

export function driftDetectMode(t: ToolRef): Mode {
  return {
    name: "DriftDetect",
    nonCommitting: true,
    description:
      "Read-only DRIFT detection: run terraform plan against live state and report whether the deployed infrastructure has drifted from the committed Terraform. The continuous-posture-over-time companion to Assess — it needs cloud read access to plan, reports INCONCLUSIVE (never a false 'no drift') without it, opens no PR and modifies nothing. Best run on a schedule.",
    prompt: `### Checklist

This mode is **read-only** — it detects whether live infrastructure has DRIFTED from the committed Terraform. Drift is a \`terraform plan\` against real state showing changes when the code hasn&rsquo;t changed (someone edited a resource in the console, an out-of-band change, a failed apply). It never fixes drift (that is an \`apply\` or a code change a human owns) — it reports it. Do NOT edit Terraform, commit, push, or open a PR.

1. **task list**: create your task list for this run as your first action.

2. **plan against live state**: call \`${t("terraform_plan")}\`. It auto-skips (\`ran: false\`) when no cloud credentials / the terraform CLI are present, or init/plan can&rsquo;t complete. **A skipped plan means the gate is INCONCLUSIVE, not "no drift"** — drift can only be measured against live state. Report INCONCLUSIVE plainly (step 4) so a green check never masks an unchecked stack. Drift detection needs read access to the backend/state and providers (a read-only cloud role / OIDC is enough — Terramend never applies).

3. **read the verdict** (when \`ran: true\`): the plan summary IS the drift signal — any \`to_change\` / \`to_destroy\` / \`has_destroy_or_replace\` on a repo whose code is unchanged is drift. Distinguish:
   - **NO DRIFT** — a clean / no-op plan (\`+0 ~0 -0\`): live state matches the code.
   - **DRIFT** — the plan would change/replace/destroy resources to reconcile state with code. List the drifted resource addresses (from \`destructive\` / the plan summary), the \`blast_radius.tier\`, and call out any \`stateful_destructive\` entry loudly (reconciling it could destroy data). Surface a non-deterministic plan (\`idempotent: false\`) separately — a perpetual diff is config non-determinism, not true drift.

4. **report + gate**:
   - call \`${t("report_progress")}\` once with the verdict — **NO DRIFT**, **DRIFT** (the drifted addresses + blast radius + any stateful/needs-human callout, with the collapsed \`plan_text\`), or **INCONCLUSIVE** (no creds / plan couldn&rsquo;t run — say which). Recommend the human action for drift (reconcile via the console change&rsquo;s reversal, an \`apply\`, or a code update) — never auto-fix it.
   - when \`${t("set_output")}\` is available, emit a structured result (e.g. \`{ "drift": <bool>, "drifted_resources": <n>, "stateful_at_risk": <n>, "inconclusive": <bool> }\`) so a scheduled workflow can open an alert / fail a check on \`drift == true\`. Pair this with the action's \`output_schema\` input to expose those keys as named outputs (without it, \`${t("set_output")}\` exposes a single \`result\` string).

5. **guardrails**: never modify \`*.tf\`/\`*.tfvars\`, never push, never open a PR. Terramend never applies and never reconciles drift itself — the verdict is the only deliverable.`,
  };
}
