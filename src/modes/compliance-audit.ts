import type { Mode, ToolRef } from "./types.ts";

export function complianceAuditMode(t: ToolRef): Mode {
  return {
    name: "ComplianceAudit",
    nonCommitting: true,
    description:
      "Read-only COMPLIANCE audit: scan the Terraform, map findings to the operator's required_controls across the supported frameworks (NCSC Cloud Principles, Cyber Essentials, NHS DSPT, Secure by Design, CIS, SOC 2), and emit a machine-readable OSCAL assessment-results document. A read-only, controls-focused companion to Assess; opens no PR and modifies nothing.",
    prompt: `### Checklist

This mode is **read-only** — a compliance audit focused on the operator&rsquo;s \`required_controls\`. It maps the repo&rsquo;s Terraform findings onto compliance controls and emits an OSCAL assessment-results document an auditor / GRC tool can consume. It never fixes, edits, commits, pushes, or opens a PR. The crosswalk is an **indicative alignment**, not a certified audit verdict — say so.

1. **task list**: create your task list for this run as your first action.

2. **assess**: call \`${t("terraform_assess")}\` to get the deterministic \`scorecard\` (posture, \`by_severity\`, the \`languages\` breadth block, \`top_risks\`) and the underlying concerns. Assess is Terraform-first but also covers the other IaC languages the scanners parse (CloudFormation, Kubernetes, Helm, Dockerfile, ARM/Bicep) — the control mapping is built from ALL of them. This is the evidence, never your own judgement.

3. **map to controls**: call \`${t("terraform_compliance_crosswalk")}\` with the concerns to get the frameworks + controls each finding touches (\`by_framework\`), plus the \`unmapped_concern_ids\`. When the run carries a \`required_controls\` directive, lead with those controls: report each as **met** (no open finding maps to it), **at risk** (an open finding maps to it), or **not-code-verifiable** (the control can&rsquo;t be evidenced from Terraform alone — say so honestly rather than implying a pass).

4. **emit OSCAL**: call \`${t("terraform_emit_oscal")}\` to write the machine-readable OSCAL assessment-results document (findings + observations + the posture marking). This is the audit artefact — a workflow step can upload it or attach it to a GRC pipeline. Record the evidence with \`${t("terraform_emit_evidence")}\` when an evidence bundle is wanted, and \`${t("terraform_emit_vex")}\` when the consumer ingests CycloneDX VEX (an SBOM-aware scanner) — both are signed (detached Ed25519 \`.sig\`) when the run configures \`TERRAMEND_SIGNING_KEY\`.

5. **report**: call \`${t("report_progress")}\` once with the audit summary — posture, the required-controls verdict table (met / at-risk / not-code-verifiable), the frameworks touched, and where the OSCAL document was written. Prefix the crosswalk note "Indicative alignment (crosswalk v{version}) — not an audit verdict." When \`${t("set_output")}\` is available, emit a structured result (e.g. \`{ "posture": "...", "controls_met": <n>, "controls_at_risk": <n>, "frameworks": [...] }\`) so CI can gate on an at-risk required control. Pair this with the action's \`output_schema\` input to expose those keys as named outputs (without it, \`${t("set_output")}\` exposes a single \`result\` string).

6. **guardrails**: never modify \`*.tf\`/\`*.tfvars\`, never push, never open a PR or issue. The audit report + the OSCAL document are the only deliverables.`,
  };
}
