# Terramend examples

Copy-pasteable GitHub Actions workflows. Drop one into `.github/workflows/` and set
your BYOK model secret (e.g. `ANTHROPIC_API_KEY`). They reference the published action,
`IgnatG/terramend-action@main` — the default branch; pin a
commit SHA for stricter reproducibility. (Self-hosting a fork of the AGPL action? Swap in
`<your-org>/terramend`.)

| File                                                         | What it does                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`remediate.yml`](remediate.yml)                             | The bread-and-butter: scheduled + on-demand remediation. Scans, fixes the highest-severity group, opens one ✗→✓ PR.                                                                                                                                                                                                                            |
| [`refactor.yml`](refactor.yml)                               | The **Refactor** verb: modularise raw resources into a module call _without changing behaviour_ — authors a `moved {}` block for every address and opens one PR only when the keys-free equivalence check passes (hard-fails on any uncovered move). Third-party-module adoption ships `proposed — unproven`. No cloud credentials needed.     |
| [`remediate-scheduled.yml`](remediate-scheduled.yml)         | Land fixes on **your** off-peak cadence without flooding: a bounded nightly batch (`max_prs` + `pr_concurrent_limit` + `pr_hourly_limit`) plus a daily `RefreshRemediation` sweep that re-derives stale PRs, closes resolved ones, and updates the dashboard.                                                                                  |
| [`comment-fix.yml`](comment-fix.yml)                         | Trigger a scoped fix from a `@terramend fix …` PR/issue comment.                                                                                                                                                                                                                                                                               |
| [`adhoc-prompt.yml`](adhoc-prompt.yml)                       | The OSS free-form path: an **un-pinned** run tasked via the `prompt` input (no dispatch UI needed). Pinned vetted modes ignore free-form text — this is the one place `prompt:` applies.                                                                                                                                                       |
| [`code-scanning-pr-checks.yml`](code-scanning-pr-checks.yml) | **GitHub-native:** read-only `assess` on PRs → uploads normalised SARIF to Code Scanning (Security tab + inline annotations), and gates the PR on **new** high/critical only (via `findings-gate` + a committed `.terramend.baseline.json`). Least-privilege `permissions:` (only what each job needs).                                        |
| [`assess-multi-language.yml`](assess-multi-language.yml)     | **Multi-language IaC assessment:** one read-only `assess` across Terraform/OpenTofu **and** the other formats your scanners parse — CloudFormation, Kubernetes, Helm, Dockerfile, ARM/Bicep, Serverless, Ansible — reporting a per-language breadth block and one SARIF. Scope with `iac_languages`. Remediate stays Terraform-first; a detected-but-unscannable language (e.g. Pulumi) is an honest coverage gap. |
| [`remediate-advanced.yml`](remediate-advanced.yml)           | The production shape: adds SARIF → Security tab, the plan gate via a plan-only OIDC role, and the `policy_check` (conftest/OPA) gate.                                                                                                                                                                                                          |
| [`remediate-dispatch.yml`](remediate-dispatch.yml)           | On-demand run with `workflow_dispatch` inputs (severity / PR count) on the engine-owned `mode: remediate` standard. Full toolchain + SARIF + conftest; demonstrates non-Anthropic BYOK (Gemini) via the `TERRAMEND_MODEL` passthrough.                                                                                                         |
| [`dispatch-listener.yml`](dispatch-listener.yml)             | **Terramend Cloud control plane:** listens for the `repository_dispatch` (`terramend_dispatch_run`) the Cloud dashboard's **Remediate** button fires, reads the scope from `client_payload`, and opens a scoped ✗→✓ fix PR. Commit it on your **default branch**; one workflow powers every Cloud-triggered mode.                              |
| [`drift-detect.yml`](drift-detect.yml)                       | **Zero-credential drift detection:** your CI writes a `terraform show -json` plan artifact (where the creds already live) and Terramend's `detect_plan_drift` reports drift from it without ever holding a cloud credential — read-only, opens no PR. Falls back to planning against live state when no artifact is present.                     |
| [`ingest-cspm.yml`](ingest-cspm.yml)                         | **CSPM / external-findings ingestion, zero cloud creds:** feed a Wiz / Orca / Prisma (or any) findings file to Terramend; `ingest_external_findings` maps each cloud alert back to the offending Terraform resource and opens the normal scoped ✗→✓ fix PR. Your CSPM holds the creds and emits the JSON — Terramend only reads it.            |
| [`all-inputs-reference.yml`](all-inputs-reference.yml)       | **Reference (not a starter):** every action input + environment variable in one place, each at its default — copy only the lines you need.                                                                                                                                                                                                     |

All install the scanner toolchain (terraform / tflint / trivy / checkov) — any that's absent is reported
_skipped_, never fatal. See the [main README](../README.md) for the full input reference, the guardrails,
and the minimal plan-only OIDC role.

**Registry knowledge.** Terramend reads published modules' real inputs/outputs from the registry
out of the box (the `terraform_module_lookup` / `terraform_module_search` tools). For the deeper
provider/resource **docs** surface we strongly recommend pairing HashiCorp's `terraform-mcp-server`
via `terraform_mcp: "true"` (registry toolset, version-pinned Docker, MPL-2.0 — opt-in, we don't
bundle it); see [`refactor.yml`](refactor.yml) and [`update-dependencies.yml`](update-dependencies.yml).
Publishing your own vetted modules to a registry lets the agent discover and reuse them.

> **A note on the Node 20 deprecation warning.** If your run shows _"Node.js 20 actions are
> deprecated … actions/checkout@v4, hashicorp/setup-terraform@v3, …"_, that's GitHub flagging the
> **third-party setup actions**, not Terramend (the Terramend action itself already runs on Node 24).
> It's an informational notice — nothing breaks, and there's nothing you must do. These examples pin
> `actions/checkout@v6` (Node 24) to keep it quiet; the `setup-terraform` / `setup-tflint` / `setup-trivy`
> actions are maintained by their own vendors and will move to Node 24 on their own schedule.
