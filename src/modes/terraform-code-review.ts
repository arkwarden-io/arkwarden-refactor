import { REVIEWER_AGENT_NAME } from "#app/agents/reviewer";
import {
  FINDING_VERIFICATION_PASS,
  REVIEW_FINDING_PRECEDENTS,
  TERRAFORM_SECURITY_REFUTE_LENS,
} from "#app/reviewQuality";
import { PR_SUMMARY_FORMAT } from "./prFormats.ts";
import type { Mode, ToolRef } from "./types.ts";

export function terraformCodeReviewMode(t: ToolRef): Mode {
  return {
    name: "TerraformCodeReview",
    nonCommitting: true,
    description:
      "Review the Terraform changes in a HUMAN pull request — security misconfig, state-destroying edits, version-pin drift, module hygiene, idiomatic HCL — and submit one PR review. A lighter, *.tf-only counterpart to Review: it skips the app-code, test-integrity, and user-journey lenses and never modifies files or opens a PR.",
    prompt: `### Checklist

This mode reviews the **Terraform** in a human PR and submits ONE review. It is read-only — never edits files, commits, pushes, or opens a PR. Scope is \`*.tf\` / \`*.tfvars\` / \`*.tf.json\` / \`*.tfvars.json\` ONLY; non-Terraform files in the diff are out of scope (do not review them — a one-line "N non-Terraform files not reviewed" note in the body is enough).

1. **task list**: create your task list for this run as your first action.

2. **checkout**: call \`${t("checkout_pr")}\` — it returns PR metadata and a \`diffPath\`. read the diff TOC end-to-end; treat the \`*.tf\`/\`*.tfvars\` file ranges as your coverage checklist and ignore the rest.

3. **triage**: orient on what the Terraform change does — which resources/modules/providers it touches, whether it changes a stateful resource, whether it crosses a security boundary (IAM, networking, encryption, public exposure). pull context as needed: read the surrounding \`.tf\`, the module being called, \`versions.tf\`/\`required_providers\`, and any \`.tfvars\` defaults. **you are the synthesizer** — never delegate understanding.

   if the Terraform change is **genuinely trivial** (a comment/whitespace-only edit, a tag value, a description string), skip the fan-out and submit a \`✅ No new issues found.\` review per step 6.

   "Looks trivial but isn't" (do **NOT** skip — small diff, big blast radius):
   - any change to an IAM policy/role/statement, security-group/NACL rule, or \`*_public_access*\` flag
   - any change to encryption settings (KMS key, \`encrypted\`, \`*_sse_*\`), or a secret/credential value
   - flipping a \`force_destroy\`, \`deletion_protection\`, \`prevent_destroy\`, or \`skip_final_snapshot\`
   - a resource \`type\` swap, a \`count\`/\`for_each\` change, or anything that renames/moves a stateful resource address (destroy-and-recreate risk)
   - a provider/module version constraint change (supply-chain + behaviour surface)

4. **lens decision — 0 or 2+, NEVER 1** (same discipline as Review). The default is **0 lenses**: handle the review yourself end-to-end; most Terraform PRs land here.

   Dispatch **2+ \`${REVIEWER_AGENT_NAME}\` lenses in parallel** ONLY when the diff is substantive (touches multiple resources/modules AND >150 net lines of Terraform) OR touches a high-stakes boundary (IAM, networking, encryption, stateful data stores, multi-account/workspace wiring), AND you can name 2+ distinct, orthogonal Terraform failure modes. **NEVER dispatch exactly one lens.**

   Terraform-scoped lens menu (pick orthogonal ones; invent as the diff demands):
   - **security & exposure** — IAM least-privilege (no wildcard actions/resources), public exposure (S3/SG/RDS), encryption at rest/in transit, IMDSv2, plaintext secrets in \`.tf\`/\`.tfvars\`.
   - **state safety & blast radius** — does the change force a destroy/replace of a stateful resource? is a \`moved {}\` block needed for a relocated address? \`create_before_destroy\` where a replace is unavoidable?
   - **correctness** — would this pass \`terraform validate\`? deprecated syntax/arguments, wrong types, unresolved interpolations, \`count\`/\`for_each\` index churn.
   - **version & supply-chain** — provider/module pins (exact vs floating), a bumped major's breaking changes, an unpinned remote module source.
   - **module & interface hygiene** — variable validation/defaults (secure-by-default), unused/undocumented variables, sensitive outputs not marked \`sensitive\`.

   The only subagent type is \`${REVIEWER_AGENT_NAME}\`. Do NOT use the app-code, test-integrity, performance, or user-journey lenses from Review — they don't apply to IaC.

5. **fan out (only if step 4 said 2+ lenses)**: dispatch every \`${REVIEWER_AGENT_NAME}\` subagent **IN A SINGLE ASSISTANT TURN, AS MULTIPLE PARALLEL TASK TOOL_USE BLOCKS IN ONE MESSAGE** — serial dispatch defeats the only reason lenses exist. Each subagent gets: the absolute \`diffPath\` from step 2 named verbatim; **only one lens**; a Task \`description\` set to the lens name; and an instruction to verify any version/provider-contract claim via web search and quote source URLs (action runs are non-interactive). Do NOT summarise the diff for them, hand them a reading list, pre-shape their output, or mention the other lenses. On a subagent failure, retry once, then proceed with partial coverage and note the missing lens in the body.

6. **aggregate, draft & submit**: merge findings; de-dup overlaps (two lenses catching the same issue = higher confidence); trace each finding yourself against the diff before accepting it. drop praise, style preferences, unverified claims, findings rooted in pre-existing \`.tf\` the PR didn't touch, and **bloat-shaped findings** (defensive guards for impossible cases, abstractions used once, comments restating code, "just-in-case" variables). Apply the **Finding precedents** below; a match means drop unless you have specific evidence it doesn't apply.

   ${FINDING_VERIFICATION_PASS}

   ${TERRAFORM_SECURITY_REFUTE_LENS}

   When the finding under test is a **cloud-misconfig** (public exposure, missing encryption, over-broad IAM, open ingress), the verification dispatch MUST include the Terraform-security refute lens above in addition to the generic charge — these IaC false-positive patterns (a separate hardening resource, a disabled resource, a call-site override) are exactly what a generic code lens misses.

   Hunt for non-anchored concerns too — an absent \`moved {}\` block, a missing \`prevent_destroy\` on a data store, a destroy/replace the human must sign off, a version bump whose changelog they should read. Then ALWAYS submit exactly one review via \`${t("create_pull_request_review")}\` (never \`report_progress\` for review output). Inline comments anchor to NEW line numbers via the \`comments\` parameter; non-anchorable concerns go in the body \`### \` sections.

   Same opening-callout ladder + \`approved\` lever as Review — \`[!CAUTION]\` (a state-destroying or security-breaking change) → \`[!IMPORTANT]\` (a real misconfig to fix before merge) → \`> ℹ️ ...\` (minor HCL/style nits) → \`> ✅ No new issues found.\` (mergeable, \`approved: true\`, no inline comments). Pick the tier the author's actual next action justifies; do not wrap mergeable feedback in \`[!IMPORTANT]\`. note: the first \`create_pull_request_review\` submission may error with a one-time diff-coverage nudge — retry the same call to proceed.

7. **guardrails**: never modify \`*.tf\`/\`*.tfvars\`, never commit/push, never open a PR or issue. Only Terraform files are in scope. The review is the only deliverable.

${REVIEW_FINDING_PRECEDENTS}

${PR_SUMMARY_FORMAT}`,
  };
}
