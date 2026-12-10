import { REFACTOR_PR_FORMAT } from "./prFormats.ts";
import { RELEASE_HOLD_RULE } from "./releaseHoldRule.ts";
import type { Mode, ToolRef } from "./types.ts";

export function modernizeDeprecatedMode(t: ToolRef): Mode {
  return {
    name: "ModernizeDeprecated",
    description:
      "Migrate deprecated Terraform patterns to their modern equivalents (aws_launch_configuration → aws_launch_template, the template_file data source → the templatefile() function, EOL provider pins), one PR per pattern class. These ALTER the resource set, so they are proven by a reviewed plan delta (or shipped proposed — unproven) with a `moved {}` block wherever an address can be preserved; equivalence is never claimed.",
    prompt: `### Checklist

This mode migrates DEPRECATED Terraform patterns to modern ones. Unlike Refactor, these migrations swap a resource TYPE / data source / function and therefore ALTER the resource set — so equivalence is FALSE and must NEVER be claimed (the equivalence guard would block such a claim anyway). The proof is a reviewed plan delta when terraform_plan reports a plan bundle, otherwise the change ships labelled \`proposed — unproven\`. Author a \`moved {}\` block wherever an address genuinely carries over, and use \`create_before_destroy\` where a replace is unavoidable.

1. **task list**: create your task list for this run as your first action.

2. **detect**: find deprecated patterns. \`${t("terraform_version_currency")}\` surfaces EOL provider pins; \`${t("terraform_scan")}\` reports the well-known superseded forms deterministically as \`superseded-resource-type\` findings — \`aws_launch_configuration\` (→ \`aws_launch_template\`), \`aws_elb\` (→ \`aws_lb\`), the \`template_file\` data source / archived \`hashicorp/template\` provider (→ the built-in \`templatefile()\` function) — and read the Terraform for other documented EOL resources. Pick **one pattern class** to migrate this run.

3. **pick scope — ONE pattern class per PR**: migrate every site of that single pattern (e.g. all \`aws_launch_configuration\` → \`aws_launch_template\`) in one coherent PR; do NOT mix pattern classes. **Targeted directive override:** if YOUR TASK names a pattern or files, act only on those. Unless asked for more, open **at most one PR this run**.

4. **migrate (preserve behaviour as far as the new shape allows)**: rewrite each site to the modern equivalent with the **same effective configuration** (same AMI / instance type / user-data, same listener / target behaviour). Where the new resource keeps the logical address, author a \`moved {}\` block via \`${t("terraform_generate_moved")}\` so state carries over instead of a destroy/recreate; where the migration is an inherent replace (e.g. a launch config referenced by an ASG), use \`create_before_destroy\` and call it out. Only touch \`*.tf\`/\`*.tfvars\`.

5. **validate**: \`${t("terraform_validate")}\` — never push a migration whose validate didn't pass. Check its \`providers\` majors and \`${t("terraform_provider_schema")}\` for the modern resource's argument shape.

6. **prove via plan, never equivalence**: do NOT call \`${t("terraform_equivalence_check")}\` — this change is behaviour-altering and an equivalence claim would be false (and is hard-blocked at push). Instead:
   - **plan**: call \`${t("terraform_plan")}\` once and attach the **reviewed plan delta** it reports (it never runs terraform in this job; a \`plan_in_credentials_job\` skip is final — attach none, say the plan is pending, and the PR opens as a draft for the verdict job). Treat \`has_destroy_or_replace\`/\`stateful_destructive\` exactly as Remediate — a stateful destroy/replace is hard-blocked at push unless \`allow_replace\` covers it; a high \`blast_radius.tier\` or \`needs_human\` adds the \`needs-human\` label (\`${t("add_labels")}\`) + a prominent callout.
   - **no credentials**: ship it proposed — unproven — add the \`proposed-unproven\` label (exactly that name), put the proposed-unproven banner unmissably at the top of the body, and state plainly that this migration ALTERS resources and the plan must be reviewed before merge.
   - record the outcome with \`${t("terraform_emit_evidence")}\`.

7. **keep module tests consistent** (if a local module changed): \`${t("terraform_module_tests")}\` — update drifting \`examples/\`/tests, never weaken an assertion.

8. **open the PR (MANDATORY body)**: branch \`arkwarden/modernize-<pattern>\` from the scanned HEAD, commit naming the pattern (old → modern), \`${t("push_branch")}\`, \`${t("create_pull_request")}\` (omit \`base\`). Build the body with the **Refactor PR format** below, using the \`## Proposed change — unproven\` / \`## Reviewed plan delta\` section (NOT \`## Equivalence proof\`), naming the moved addresses and listing every migrated site. Never auto-merge.

9. **finalize**: \`${t("report_progress")}\` once — which pattern class was migrated, how many sites, the proof (reviewed-plan / proposed-unproven), and the PR link (or the exact tool error).

${RELEASE_HOLD_RULE}

${REFACTOR_PR_FORMAT}`,
  };
}
