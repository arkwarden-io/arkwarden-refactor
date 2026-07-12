# Configuring Terramend

How to shape a run: modes, scoping, cloud credentials & the plan-only OIDC role, BYOK, SARIF
reporting, the `.terramend.yml`/`.terramend.json` repo config, scheduling & PR-flood control, and
modules.

📖 **Full guide:** <https://terramend.dev/docs/configuration>

The configuration guide is maintained on the Terramend docs site (the single source of truth) so it
isn't kept in two places. This repo still ships the machine-generated references —
[action inputs & outputs](action-inputs.md) and [supported models](models.md) — and the runnable
[`examples/`](../examples/) workflows.

One input worth calling out here because it widens a security boundary: the `docs` input
(default off) lets a Refactor / RemediateAndRefactor run write an evidence-backed module README
via `terraform_module_docs`. Enabling it extends the push allow-list by exactly
`modules/**/README.md` and `docs/terramend/**/*.md` — the repo root README and arbitrary `docs/**`
stay blocked, and with `docs` unset every `.md` write is rejected at push (see the generated
[security model](security-model.md)).

Two zero-credential ingestion paths are pointed at a file via env var (both read-only, no cloud
access — Terramend only consumes output another tool produced):

- `TERRAMEND_EXTERNAL_FINDINGS_PATH` — a CSPM / external findings feed (Wiz / Orca / Prisma, or any
  tool). Remediate calls `ingest_external_findings` to map each cloud alert back to the offending
  Terraform resource and fix it. See the [ingestion guide](https://terramend.dev/docs/configuration#external-findings)
  and [`examples/ingest-cspm.yml`](../examples/ingest-cspm.yml).
- `TERRAMEND_PLAN_JSON_PATH` — a `terraform show -json` plan artifact your CI already produced.
  DriftDetect calls `detect_plan_drift` to report drift from it without holding cloud credentials.
  See [`examples/drift-detect.yml`](../examples/drift-detect.yml).

## Multi-language Assess

`Assess` (and the read-only SARIF / evidence surfaces) is Terraform-first but reads every IaC
language the installed scanners parse — Trivy + Checkov already understand CloudFormation,
Kubernetes, Helm, Dockerfile, Azure ARM/Bicep, Serverless and Ansible, and OpenTofu (`.tf` and
`.tofu`) is covered natively. Scope it with the `iac_languages` input (`auto` — the default —
scans every detected scannable language; `terraform` restores Terraform-only; or a comma list).
A detected-but-unscannable language (e.g. Pulumi) is reported as an honest coverage gap, never
silently dropped. **Remediate (the proven `✗→✓` fix loop) is always Terraform-first regardless of
this setting** — Terramend never fakes a fix proof for a format the machinery can't verify. See the
[multi-language guide](https://terramend.dev/docs/configuration#multi-language-assess) and
[`examples/assess-multi-language.yml`](../examples/assess-multi-language.yml).
