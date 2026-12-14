import { PRODUCT_NAME, SARIF_FILE } from "#app/brand";
import type { Mode, ToolRef } from "./types.ts";

/**
 * Printed once when a run selects Assess (pinned or chosen). The mode keeps working: ArkWarden
 * Scan, a separate product, replaces it from its first release, and removal waits for a later
 * minor release announced in the changelog.
 */
export const ASSESS_DEPRECATION_NOTICE =
  `mode: assess is deprecated. ${PRODUCT_NAME} Scan (a separate product) replaces it from its first ` +
  "release. It still works and will not be removed before a later minor release, announced in " +
  "the changelog.";

export function assessMode(t: ToolRef): Mode {
  return {
    name: "Assess",
    nonCommitting: true,
    description:
      "Read-only IaC best-practice ASSESSMENT: scan with the deterministic check tools, map findings to compliance controls, and report the posture (clean / advisory / action-required) — without modifying any file or opening a PR. Terraform-first, but also assesses the other IaC languages the scanners parse (CloudFormation, Kubernetes, Helm, Dockerfile, ARM/Bicep, Serverless, Ansible).",
    prompt: `### Checklist

This mode is **read-only** — the Assess half of ${PRODUCT_NAME}'s one-engine-two-modes design. It reports posture; it never fixes. Do NOT edit any repo source file (\`*.tf\`, \`*.tfvars\`, config), commit, push, or open a PR/issue in this mode. The one exception is a tool-emitted artifact such as \`${SARIF_FILE}\` from \`${t("terraform_emit_sarif")}\` (step 4) — those are reporting outputs, not source edits, and are fine to write. If the findings warrant a fix, say so and recommend re-running in \`remediate\` mode — but note that the proven \`✗→✓\` fix loop is **Terraform-only**; non-Terraform findings are assessed for reporting and must be fixed by hand.

1. **task list**: create your task list for this run as your first action.

2. **assess**: call \`${t("terraform_assess")}\`. It runs the scanners and returns a deterministic \`scorecard\` (overall \`posture\`, \`by_severity\` counts, a \`languages\` breadth block — which IaC languages were detected/scanned, and any detected-but-unscannable language like Pulumi surfaced honestly — \`top_risks\`, and an indicative compliance-crosswalk summary) plus a ready-to-post \`markdown\` report. This is the core deliverable — built from tool results, not your own judgement. Report every language's posture faithfully; never imply a non-Terraform finding will be auto-fixed.

3. **standards**: call \`${t("terraform_standards_report")}\` with \`markdown: true\`. Different question from step 2 — that one is SECURITY posture driven by scanner severity; this one is what conventions this repository actually follows (module and provider pinning, root version constraints, typed variables, documented interfaces), where it departs from them, and what is already conforming. It runs no scanner, is deterministic, and is the standards half of the assessment a handover reader asks for first. Fold its \`markdown\` into the report as its own section, verbatim. Two honesty rules it enforces and you must not restate around: a convention with nothing to observe reads \`not-applicable\`, never "followed"; and its \`inconclusive\` list is rules that could NOT run (the two provider-schema-backed ones, outside an \`init\`-ed directory) — report those as not checked, never as conforming.

4. **optional lenses** (fold each into the report only when it actually ran):
   - \`${t("infracost_diff")}\` — current monthly cost (auto-skips without \`INFRACOST_API_KEY\`/the CLI).
   - \`${t("terraform_version_currency")}\` — provider/module pins that are outdated or unpinned.
   - \`${t("terraform_emit_sarif")}\` — when the workflow has a SARIF upload step, emit \`${SARIF_FILE}\` so every concern also lands in the repo's Security tab (read-only, complementary).

5. **report**: call \`${t("report_progress")}\` once with the assessment. Use the \`markdown\` from \`${t("terraform_assess")}\` as the base (it carries the posture banner, severity counts, top risks, and the indicative-crosswalk note verbatim — do not soften or inflate it), then the standards section from step 3, then append one-line **Cost** / **Version currency** notes if those lenses ran. If \`${t("set_output")}\` is available (standalone runs), also emit the structured result (\`posture\`, \`total\`, \`by_severity\`, the touched \`frameworks\`) so a CI step can gate on \`posture\`.

6. **guardrails**: never modify \`*.tf\`/\`*.tfvars\`, never push, never open a PR or issue. The assessment is the only deliverable.`,
  };
}
