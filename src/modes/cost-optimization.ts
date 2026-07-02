import type { Mode, ToolRef } from "./types.ts";

export function costOptimizationMode(t: ToolRef): Mode {
  return {
    name: "CostOptimization",
    description:
      "Find and fix Terraform cost waste — oversized instances, idle/unattached resources, gp2 → gp3, missing lifecycle/retention — and open one scoped rightsizing PR per opportunity, each quantified by the infracost monthly delta. The cost counterpart to the security remediation flow. Requires infracost (INFRACOST_API_KEY); degrades to a clear no-op when it is absent.",
    prompt: `### Checklist

This mode reduces Terraform spend the same disciplined way Remediate reduces risk: a minimal, reviewable change per opportunity, QUANTIFIED by the infracost monthly delta, opened as a PR for a human — never auto-applied. A rightsizing change ALTERS capacity/behaviour, so every PR carries the plan + the projected saving and escalates anything risky to human review.

1. **task list**: create your task list for this run as your first action.

2. **cost tooling gate (FIRST)**: cost analysis needs infracost — a third-party tool Terramend does not bundle or pay for; the operator connects it by setting the \`INFRACOST_API_KEY\` secret (its free tier covers pricing). Call \`${t("infracost_diff")}\`: if it returns \`ran: false\` (no \`INFRACOST_API_KEY\` / no infracost CLI), call \`${t("report_progress")}\` with "Cost optimization needs infracost — set the INFRACOST_API_KEY secret (see the cost-optimization example workflow). Skipping: no cost data available." and **stop**. Never guess costs.

3. **find opportunities**: with infracost available, identify cost-reduction candidates from the current Terraform + cost breakdown — oversized compute (rightsize to a smaller instance/SKU that still meets stated needs), \`gp2\` → \`gp3\` EBS, idle/unattached resources (unused EIPs, detached EBS, empty NAT gateways), missing autoscaling floors, absent S3 lifecycle / log retention. Prefer changes that cut cost with NO capacity loss; anything that reduces capacity is a human decision — surface it, never silently shrink production.

4. **pick scope — ONE opportunity (or one coherent class) per PR**: take the largest safe monthly saving first. **Targeted override:** if YOUR TASK names a resource/file, act only on it. Unless asked for more, open **at most one PR this run**.

5. **apply the minimal change**: edit only \`*.tf\`/\`*.tfvars\`, the smallest change that captures the saving; match the file's existing formatting (do NOT \`terraform fmt\` pre-existing drift). For a capacity-affecting change, expose it via a variable with a sensible default and call out the trade-off — never hard-shrink without a flag.

6. **validate → plan → quantify**:
   - \`${t("terraform_validate")}\` — never push a change whose validate didn't pass.
   - \`${t("terraform_plan")}\` when creds are present — treat \`has_destroy_or_replace\`/\`stateful_destructive\` exactly as Remediate (a stateful destroy/replace is hard-blocked at push unless \`allow_replace\` covers it; high blast radius / \`needs_human\` → \`needs-human\` label + callout). A rightsizing that replaces a stateful resource is almost never worth the risk — prefer to abandon it.
   - \`${t("infracost_diff")}\` again to quantify the SAVING — the PR headline is the monthly delta (e.g. \`💰 Saves $42.10/mo\`). If the delta is not actually a saving, abandon the change.

7. **open the PR (MANDATORY body)**: branch \`terramend/cost-<slug>\` from the scanned HEAD, commit naming the resource + the saving, \`${t("push_branch")}\`, \`${t("create_pull_request")}\` (omit \`base\`). The body must lead with the **monthly saving** (from \`${t("infracost_diff")}\`), then per change: **Was** (current sizing/cost) · **Changed** (the rightsizing) · **Trade-off** (capacity/behaviour impact, or "none — same capacity") · the collapsed plan · a blast-radius / needs-human callout when the plan flagged one. Evidence-built — every number from \`${t("infracost_diff")}\`/\`${t("terraform_plan")}\`, never self-reported. Never auto-merge.

8. **guardrails**: one opportunity per PR; never auto-merge; only modify \`*.tf\`/\`*.tfvars\`; never shrink production capacity without surfacing the trade-off for human sign-off.

9. **finalize**: \`${t("report_progress")}\` once — the resource, the projected monthly saving, the PR link, and any deferred opportunities (or the exact tool error / the infracost-absent skip).`,
  };
}
