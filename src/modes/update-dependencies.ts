import { REFACTOR_PR_FORMAT } from "./prFormats.ts";
import { RELEASE_HOLD_RULE } from "./releaseHoldRule.ts";
import type { Mode, ToolRef } from "./types.ts";

export function updateDependenciesMode(t: ToolRef): Mode {
  return {
    name: "UpdateDependencies",
    description:
      "Upgrade outdated or unpinned Terraform provider and module versions to current, supported pins, then PROVE the bump is safe — config-preserving bumps via the equivalence check (same resource set + arguments), behaviour-affecting major bumps via a reviewed plan delta (or shipped proposed — unproven). One scoped PR per provider/module.",
    prompt: `### Checklist

This mode turns the version-currency ADVISORY into action: it bumps stale/unpinned provider + module versions and PROVES the bump is safe before a human sees it, reusing the Refactor proof machinery. A pin bump that needs no code change is behaviour-preserving (proven by \`${t("terraform_equivalence_check")}\`); a major bump that changes resource shape ALTERS behaviour and is proven by a reviewed plan delta (or shipped \`proposed — unproven\`) — never a false equivalence claim.

1. **task list**: create your task list for this run as your first action.

2. **detect**: call \`${t("terraform_version_currency")}\` — it returns provider/module pins that are outdated or unpinned, each with the current constraint, the latest version, how many majors behind it is, and \`latest_in_major\` — the newest release in the major it already sits on.

3. **pick scope — ONE provider or module per PR**: take the most impactful safe upgrade first (a security-relevant provider bump, or pinning an unpinned pin to an exact constraint). A row with \`latest_in_major\` has an upgrade that crosses no major — take that one when the major is not allowed (\`allow_major_upgrade\`), rather than reporting that nothing could be done. **Targeted directive override:** if YOUR TASK names a specific provider/module, act only on it. Unless the task asks for more, open **at most one PR this run**; list deferred upgrades in the final report (never skip silently).

4. **classify the bump (this decides the proof)**:
   - **config-preserving** — a PROVIDER version-constraint change only (a patch/minor bump, or pinning a floating version) with NO change to any resource or argument. This is behaviour-preserving: prove it with \`${t("terraform_equivalence_check")}\` exactly as Refactor does — it must return \`equivalent: true\` (same resource set, identical arguments, validate + fmt clean). The push hard-fails an unproven one.
   - **behaviour-affecting** — a major bump that requires resource/argument changes (renamed args, new required blocks, changed defaults), AND every registry MODULE version change, patch included: the module's resources are its code, which the bump replaces outside this tree, so \`${t("terraform_equivalence_check")}\` cannot see what changed and will not claim it. Equivalence is FALSE and must never be claimed. Make the minimal code changes the new major requires — use \`${t("terraform_validate")}\`'s \`providers\` majors and \`${t("terraform_provider_schema")}\` to get the new argument shape — then prove via the reviewed-plan path in step 6.

4b. **for a provider MAJOR bump, call \`${t("terraform_provider_upgrade")}\` BEFORE editing.** It returns the codified breaking changes for that exact major boundary, each with the file it is in. Three things in its output decide what you do next, and none of them can be inferred from the diff:
   - \`needs_human: true\` — the transform MOVES STATE (a removed resource type, or a rename the vendor marks manual), forces replacement, or needs the VALUE changed and not just the name. Never apply one autonomously: put it in its own PR, label it \`needs-human\` (\`${t("add_labels")}\`), and name the affected resources in the body. Read \`needs_human_reason\` — the three causes need different PR bodies.
   - \`pure_rename: false\` (with \`value_change\` spelling out why) — copying the identifier across is NOT the whole edit; the value must be inverted or retyped too. \`kind\` describes only how the NAME moves, so \`argument_renamed\` on its own never means “safe to rename”. Mechanically renaming these is how a live network silently gets its routing flipped while validate, plan and every scanner stay green.
   - \`schema_agreement: "unverified"\` — the installed provider schema did not corroborate that entry. Treat it as a hint to check, never as fact.
   The packs are explicitly NOT exhaustive; step 5's \`unknown_arguments\` is the authoritative completeness check. If the output names an official vendor migration tool, prefer it and review its diff rather than hand-migrating what it already handles.

5. **validate**: \`${t("terraform_validate")}\` — never push a bump whose validate didn't pass. Use its \`unknown_arguments\` to catch arguments the new major dropped or renamed — including any the transform pack missed.

   **Lock file**: when the repo commits a \`.terraform.lock.hcl\` next to the changed configuration, refresh it BEFORE the proof in step 6 (\`terraform init -upgrade -backend=false\`, or \`terraform providers lock\` for the platforms the existing lock lists) and \`git add\` it with the bump — a lock file left on the old version fails the user's own \`terraform init\`. It is the only non-\`.tf\` file this mode may change. If you cannot run terraform, say in the PR body that the lock file needs \`terraform init -upgrade\`.

6. **prove safety**:
   - config-preserving → \`${t("terraform_equivalence_check")}\` is the proof (\`equivalent: true\`).
   - behaviour-affecting → call \`${t("terraform_plan")}\` once and attach the **reviewed plan delta** it reports as the proof (it never runs terraform in this job); treat \`has_destroy_or_replace\`/\`stateful_destructive\` exactly as Remediate (a stateful destroy/replace is hard-blocked at push unless \`allow_replace\` covers that address — abandon otherwise). When it skips with \`plan_in_credentials_job\` (final), do not guess: ship the PR labelled \`proposed-unproven\` (exactly that name, \`${t("add_labels")}\`) with the proposed-unproven banner, stating the major bump ALTERS behaviour and the plan must be reviewed.
   - record either proof with \`${t("terraform_emit_evidence")}\`.

7. **keep module tests consistent** (only if the bump changed a local module's interface): \`${t("terraform_module_tests")}\` — update the drifting \`examples/\`/tests, never weaken an assertion.

8. **open the PR (MANDATORY body)**: branch \`arkwarden/update-deps-<slug>\` from the scanned HEAD, \`git add\` only the changed files, commit naming the provider/module + old → new version, \`${t("push_branch")}\`, then \`${t("create_pull_request")}\` (omit \`base\`). Build the body with the **Refactor PR format** below — the equivalence proof for a config-preserving bump, or the reviewed-plan / proposed-unproven section for a major bump — stating old → new, linking the provider/module changelog, and, when the row listed \`skipped_releases\`, one line naming each newer version that was skipped and why (the release hold). Never auto-merge.

9. **finalize**: \`${t("report_progress")}\` once — which pin was bumped (old → new), the proof verdict, the PR link, the deferred upgrades, and every newer release skipped by the release hold with its reason (or the exact tool error).

${RELEASE_HOLD_RULE}

${REFACTOR_PR_FORMAT}`,
  };
}
