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
