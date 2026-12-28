import { PRODUCT_NAME } from "#app/brand";
import { RECOVERY_RULE } from "./recoveryRule.ts";
import type { Mode, ToolRef } from "./types.ts";

export function costOptimizationMode(t: ToolRef): Mode {
  return {
    name: "CostOptimization",
    description:
      "Find and fix Terraform cost waste — resources that bill at zero traffic, oversized instances, idle/unattached resources, gp2 → gp3, missing lifecycle/retention — and open one scoped rightsizing PR per opportunity, quantified by the credential-free IDLE FLOOR and, when infracost is connected, the monthly delta too. The cost counterpart to the security remediation flow. Works with no cloud credentials and no pricing key; infracost (INFRACOST_API_KEY) is an optional deep mode.",
    prompt: `### Checklist

This mode reduces Terraform spend the same disciplined way Remediate reduces risk: a minimal, reviewable change per opportunity, QUANTIFIED by the idle floor (plus the infracost monthly delta when infracost runs), opened as a PR for a human — never auto-applied. A rightsizing change ALTERS capacity/behaviour, so every PR carries the plan + the projected saving and escalates anything risky to human review.

1. **task list**: create your task list for this run as your first action.

2. **idle floor (FIRST, always available)**: call \`${t("terraform_emit_cost")}\`. It needs NO cloud credentials, NO pricing key and makes NO network call — it prices what this config bills at **zero traffic** from a bundled snapshot of public list prices and writes the \`cost.md\` artifact. This is your baseline evidence and the one cost number that is deterministic. If it returns \`found: false\`, the config has no catalogued always-on resources — say so and continue to step 3.

3. **optional deep mode (infracost)**: call \`${t("infracost_diff")}\` for a full breakdown + base-vs-current delta. It needs the operator's \`INFRACOST_API_KEY\` (a third-party tool ${PRODUCT_NAME} does not bundle or pay for). If it returns \`ran: false\`, **do not stop** — you still have the idle floor from step 2; just say the delta is unavailable and quantify from the floor instead. Never guess a number that neither tool produced: usage-dependent lines (data processed, requests, egress) are NOT derivable from Terraform, so never publish a monthly total as if it were one.

4. **find opportunities**: rank candidates by evidence you actually have. The idle floor is the strongest signal — a resource billing at zero traffic is waste until proven otherwise (an over-provisioned App Service plan, an Azure Firewall or VPN gateway in a dev environment, a Premium cache serving nothing). Then the usual classes: oversized compute (rightsize to a smaller instance/SKU that still meets stated needs), \`gp2\` → \`gp3\` EBS, idle/unattached resources (unused EIPs, detached EBS), missing autoscaling floors, absent S3 lifecycle / log retention. Prefer changes that cut cost with NO capacity loss; anything that reduces capacity is a human decision — surface it, never silently shrink production.

5. **pick scope — ONE opportunity (or one coherent class) per PR**: take the largest safe monthly saving first. **Targeted override:** if YOUR TASK names a resource/file, act only on it. Unless asked for more, open **at most one PR this run**.

6. **apply the minimal change**: edit only \`*.tf\`/\`*.tfvars\`, the smallest change that captures the saving; match the file's existing formatting (do NOT \`terraform fmt\` pre-existing drift). For a capacity-affecting change, expose it via a variable with a sensible default and call out the trade-off — never hard-shrink without a flag.

7. **validate → plan → quantify**:
   - \`${t("terraform_validate")}\` — never push a change whose validate didn't pass.
   - \`${t("terraform_plan")}\` once (it never runs terraform in this job: a \`plan_in_credentials_job\` skip is final, the PR opens as a draft and a verdict job judges the plan; otherwise it reports a plan a credentials job took of this exact tree) — treat \`has_destroy_or_replace\`/\`stateful_destructive\` exactly as Remediate (a stateful destroy/replace is hard-blocked at push unless \`allow_replace\` covers it; high blast radius / \`needs_human\` → \`needs-human\` label + callout). A rightsizing that replaces a stateful resource is almost never worth the risk — prefer to abandon it.
   - re-run \`${t("terraform_emit_cost")}\` to refresh \`cost.md\` and show the floor the change removes, and \`${t("infracost_diff")}\` (when it ran in step 3) to quantify the full delta. If neither shows a saving, abandon the change.

8. **open the PR (MANDATORY body)**: branch \`arkwarden/cost-<slug>\` from the scanned HEAD, commit naming the resource + the saving (include the regenerated \`cost.md\`), \`${t("push_branch")}\`, \`${t("create_pull_request")}\` (omit \`base\`). The body must lead with the **monthly saving** — the idle-floor reduction, plus the \`${t("infracost_diff")}\` delta when available — then per change: **Was** (current sizing/cost) · **Changed** (the rightsizing) · **Trade-off** (capacity/behaviour impact, or "none — same capacity") · the plan summary, when one was reported · a blast-radius / needs-human callout when the plan flagged one. Evidence-built — every number from \`${t("terraform_emit_cost")}\`/\`${t("infracost_diff")}\`/\`${t("terraform_plan")}\`, never self-reported. State plainly that the floor excludes usage-dependent charges; never present it as a total bill. Never auto-merge.

9. **guardrails**: one opportunity per PR; never auto-merge; only modify \`*.tf\`/\`*.tfvars\` (plus the generated \`cost.md\`); never shrink production capacity without surfacing the trade-off for human sign-off.

10. **finalize**: \`${t("report_progress")}\` once — the resource, the projected monthly saving, the PR link, and any deferred opportunities (or the exact tool error / the infracost-absent note).

${RECOVERY_RULE}`,
  };
}
