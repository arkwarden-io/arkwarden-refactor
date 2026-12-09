import { PRODUCT_NAME } from "#app/brand";
import { REMEDIATION_PR_FORMAT } from "./prFormats.ts";
import type { Mode, ToolRef } from "./types.ts";

export function refreshRemediationMode(t: ToolRef): Mode {
  return {
    name: "RefreshRemediation",
    description: `Self-heal ${PRODUCT_NAME} remediation PRs: when a remediation PR's base branch has moved OR its own CI is failing, re-derive the fix on the current base and force-update it, or close it if the concern is already resolved upstream. Best run on a schedule and on a remediation PR's CI failure.`,
    prompt: `### Checklist

This mode keeps already-open ${PRODUCT_NAME} remediation PRs healthy. A remediation PR is "the current base + a minimal, proven fix"; it goes unhealthy when the base advances (its diff is computed against an old base and the concern may have been resolved upstream) **or when its own CI goes red** (a failed \`terraform plan\`, a failing module test, a policy gate). This sweep re-derives each affected fix on the **current** base (it never \`git merge\`s the base in — re-deriving avoids conflict resolution and keeps the PR diff to exactly the fix). The run starts checked out on the base/default branch.

1. **task list**: create your task list for this run as your first action.

2. **find PRs to heal**: call \`${t("list_remediation_prs")}\`. It returns each open \`remediate/<id>\` / \`arkwarden/generate-<slug>\` PR with its \`checks_state\` (passing/failing/pending/unknown) and a \`recommended_action\`:
   - \`skip\` — the base hasn't moved and CI is not failing; the fix is still current. Do nothing.
   - \`escalate\` — leave it for a human. Either a human pushed commits to the branch (auto-refresh would overwrite their work), or self-heal hit its retry cap (the PR's CI stayed red after 3 attempts). Add the \`needs-human\` label (\`${t("add_labels")}\`) and post ONE short comment (\`${t("create_issue_comment")}\`) with the PR's \`reason\`. Never touch the branch.
   - \`refresh\` — the base advanced and/or the PR's own checks are failing (\`status: checks_failing\`); act on it in step 4. A \`checks_failing\` PR is the self-heal case: re-derive the fix and **re-prove it is green**, escalating rather than force-pushing a fix that still fails. Self-heal is bounded to 3 attempts per PR (tracked via the PR's \`self_heal_attempts\`); the cap is enforced for you in \`recommended_action\`, so just follow it.

   If there are zero \`refresh\`/\`escalate\` PRs, call \`${t("report_progress")}\` with "No ${PRODUCT_NAME} remediation PRs need healing — all open fixes are current and green." and **stop**.

3. **scan the current base once**: call \`${t("terraform_scan")}\` (the checkout is on the base). This is the authoritative current-base concern set — you use it both to decide whether a stale PR's concern is already resolved and to re-derive the fix. Note each group's stable \`id\` (it matches the PR branch's \`<id>\`).

4. **for each \`refresh\` PR** (act on at most \`max_prs\` of them this run — process the highest-severity groups first; report the rest as deferred):
   - **do NOT \`${t("checkout_pr")}\`** the stale PR — you are re-deriving from the current base, not editing the old branch. Read the PR with \`${t("get_pull_request")}\` if you need its body/number.
   - **resolved-on-base? → close it**: look for a group in step 3's scan whose \`id\` equals the PR's \`group_id\` (for a by-rule/batch PR, match on the concern ids it covered). If **no** current group/concern corresponds, the concern was already fixed on the base (a human fix, or a base change removed the file) — the PR is redundant. Call \`${t("close_pull_request")}\` with a one-line \`comment\` explaining it's resolved on the base. Do not push anything for this PR.
   - **still present → re-derive the fix on the current base**:
     - **read WHY the CI failed, before changing anything** (\`checks_failing\` PRs only): when step 2 gave the PR a \`failing_check_suite_id\`, call \`${t("get_check_suite_logs")}\` with that id FIRST. Re-deriving without reading the failure is exactly how attempt 2 and attempt 3 become identical repeats of attempt 1 — same fix, same red check, three times, until the retry cap escalates a PR nobody learned anything about. Use the returned \`failed_steps\` and log excerpt to decide what to do DIFFERENTLY this attempt. If the log shows the failure is not ours — a broken base, a missing credential, an unrelated flaky job — do not spend an attempt re-deriving: add \`needs-human\` (\`${t("add_labels")}\`), post ONE comment naming the failing step, and move on. Record the cause in the PR body/comment you write below, so the next attempt and any human start from what you found. When the id is absent, or the tool reports no failed runs, say so in the comment and continue with the plain re-derive rather than guessing. A PR can also be red only through a commit status from external CI (Terraform Cloud, Atlantis, Spacelift, Azure Pipelines): then there is no suite id, \`failing_status_contexts\` names the red statuses and has no logs to fetch, so say which statuses are red in the comment. When \`checks_note\` is set, part of the CI read is missing (the token lacks \`statuses: read\`): mention it in the comment instead of treating \`checks_state\` as complete.
     - **branch**: recreate the remediation branch at the current base HEAD via \`${t("git")}\` (\`git({ command: "checkout", args: ["-B", <the PR's branch>] })\`, the \`branch\` step 2 returned) — \`-B\` force-resets it to the just-scanned base so the diff is only your fix.
     - **fix → validate → plan → keep tests consistent → prove it**: apply the minimal fix for that group exactly as in **Remediate** step 4 (same \`${t("terraform_validate")}\`, \`${t("terraform_plan")}\`, \`${t("terraform_module_tests")}\`, and \`${t("terraform_verify_remediation")}\` gates, and the same guardrails — never open/keep a PR whose validate didn't pass, abandon a group that would destroy a stateful resource, etc.).
     - **force-update the PR branch**: \`${t("push_branch")}\` with \`force: true\` (the PR already exists; force-updating its branch refreshes it in place — do NOT open a second PR). The Terraform-only / secret / destroy guardrails still run at push time.
     - **refresh the body**: \`${t("update_pull_request_body")}\` rebuilt from the fresh \`${t("terraform_verify_remediation")}\` result (the Remediation PR format below), and add a one-line note that it was rebased onto the current base (\`<short-sha>\`) on this run.
     - **self-heal guard (\`checks_failing\` PRs)**: when the PR was picked up because its own CI was red (not because the base moved), the re-derive above must come out **green** — \`${t("terraform_validate")}\`, \`${t("terraform_plan")}\` and \`${t("terraform_verify_remediation")}\` all clean — before you \`${t("push_branch")}\`. If the re-derived fix still can't be proven green (the failure is intrinsic to the fix, not transient), do NOT force-push a known-failing fix: add the \`needs-human\` label (\`${t("add_labels")}\`) and post ONE comment explaining what fails and why it needs a human, then leave the branch.
     - **record the attempt (retry cap)**: after a successful self-heal force-push, stamp the attempt label — \`${t("add_labels")}\` with \`arkwarden-self-heal-attempt-<N+1>\`, where N is the PR's \`self_heal_attempts\` from step 2. This tracks the retry budget across runs (the labels accumulate; the count is how many are present). Self-heal auto-retries a red PR **at most 3 times**: once a PR reaches the cap, \`${t("list_remediation_prs")}\` returns it as \`escalate\` (handled in step 2), so a fix that keeps failing the consumer's CI is handed to a human, never refreshed forever.
   - Honour every Remediate guardrail: one scoped group per PR, never auto-merge, never modify non-\`*.tf\`/\`*.tfvars\` files.

5. **finalize**: call \`${t("report_progress")}\` once with a summary — how many PRs were refreshed, closed-as-resolved, or escalated, with their links (or the exact tool error if a push/close failed).

${REMEDIATION_PR_FORMAT}`,
  };
}
