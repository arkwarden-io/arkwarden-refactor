# Configuring Infraweaver

How to shape a run: modes, scoping, cloud credentials & the plan-only OIDC role, BYOK, SARIF
reporting, the `.infraweaver.yml`/`.infraweaver.json` repo config, scheduling & PR-flood control, and
modules.

📖 **Full guide:** <https://infraweaver.io/docs/configuration>

The configuration guide is maintained on the Infraweaver docs site (the single source of truth) so it
isn't kept in two places. This repo still ships the machine-generated references —
[action inputs & outputs](action-inputs.md) and [supported models](models.md) — and the runnable
[`examples/`](../examples/) workflows.

One input worth calling out here because it widens a security boundary: the `docs` input
(default off) lets a Refactor / RemediateAndRefactor run write an evidence-backed module README
via `terraform_module_docs`. Enabling it extends the push allow-list by exactly
`modules/**/README.md` and `docs/infraweaver/**/*.md` — the repo root README and arbitrary `docs/**`
stay blocked, and with `docs` unset every `.md` write is rejected at push (see the generated
[security model](security-model.md)).

## `.infraweaver.yml` on a pull request: gate keys come from the base ref

The repo config sits **under** the action inputs (a workflow input always wins) and it deliberately
cannot set the run's shape — `push`, `shell`, `allow_replace` and the `*_instructions` are not
file-readable at all. On a **pull-request run** there is a second boundary, because the checked-out
file is the PR's own: the keys that decide how strictly the run judges the code are read from the
**base ref** instead.

| Read from the base ref (gate-relevant) | Read from the PR's own head |
| --- | --- |
| `allowed_paths`, `protected_paths`, `required_controls`, `severity_threshold`, `autonomy_threshold`, `tools_enabled`, `scan_scope`, `iac_languages`, and the `suppressions:` block | `language`, `grouping`, `module_catalogue` |

Without this, a PR could widen `allowed_paths`, empty `required_controls`, raise
`severity_threshold`, disable a scanner, or add a `suppressions:` entry — and the run reviewing that
PR would honour it. The rule is the file-shaped counterpart of the two-person separation of duties
on waivers: **a change to a gate takes effect when it is merged, not while it is being reviewed.** A
PR that adds a waiver still sees the finding it waives; the waiver applies from the next run on the
merged base.

Direction is not inspected — a PR that *tightens* a gate also takes effect on merge, so that "which
value applies" never depends on a per-key notion of stricter-or-looser.

> **Shallow clones.** Reading the base ref needs it to be fetched. With `fetch-depth: 1` (the
> `actions/checkout` default) Infraweaver keeps the head values, logs a warning naming the affected
> keys, and carries on — a hardening measure must not become an outage. Set `fetch-depth: 0`, or
> fetch the base branch, to have the check actually apply. Nothing is silently preferred either way.

## Zero-credential ingestion paths

Two zero-credential ingestion paths are pointed at a file via env var (both read-only, no cloud
access — Infraweaver only consumes output another tool produced):

- `INFRAWEAVER_EXTERNAL_FINDINGS_PATH` — a CSPM / external findings feed (Wiz / Orca / Prisma, or any
  tool). Remediate calls `ingest_external_findings` to map each cloud alert back to the offending
  Terraform resource and fix it. See the [ingestion guide](https://infraweaver.io/docs/configuration#external-findings)
  and [`examples/ingest-cspm.yml`](../examples/ingest-cspm.yml).
  **Its text is untrusted:** a finding's `title` / `message` / `remediation` come from a third-party
  tool, so Markdown and HTML in them are neutralised at ingestion (they render as literal text in PR
  bodies, review comments and SARIF rather than as structure), and the tool result states the
  instruction/data boundary explicitly. See [tools](tools.md#the-native-rule-pack-infraweaver-findings).
- `INFRAWEAVER_PLAN_JSON_PATH` — a `terraform show -json` plan artifact your CI already produced.
  DriftDetect calls `detect_plan_drift` to report drift from it without holding cloud credentials.
  See [`examples/drift-detect.yml`](../examples/drift-detect.yml).

## Cloud OIDC audience

Reporting to a Cloud instance authenticates the run with a GitHub OIDC token whose audience
defaults to `infraweaver-api`. A self-hosted Cloud that validates a different audience can
override it with the `GITHUB_OIDC_AUDIENCE` env var on the action step — the token is minted
with, and the server must expect, the same value. Hosted Infraweaver Cloud needs no override.

## Pinned modes advertise fewer tools

When the workflow pins a mode with the `mode` input, the run is deterministic, and the MCP server
uses that: tools that only other modes need (the compliance emitters, the refactor and module
surgery tools, the remediation-PR fleet tools, and the single-mode specialists) are not registered
for that run. The advertised tool list is re-sent to the model on every turn, so a pinned run
spends 23–38% fewer tokens on it before any work starts. A tool a mode's own playbook names is
never withheld from that mode — the test suite derives that from the playbooks. A run without a
pin registers every tool, because the choice has not been made yet. The pin is enforced:
`select_mode` refuses any other mode on a pinned run rather than hand the agent a playbook whose
tools were never registered.

## Subagent limits

On the Claude Code harness the orchestrator can delegate to parallel subagents, and how many it
spawns is otherwise the model's decision. The action sets two defaults on the agent process so
fan-out stays bounded — `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=4` (running at once) and
`CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION=16` (total per run). A spawn past either limit is refused
by the CLI with a message naming the variable, so the model falls back to its own tools rather
than failing the run. Set either variable in the workflow's `env:` block to override; a nesting
limit (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`) is honoured if you set it but carries no default.
These are defence in depth — the managed-model spend cap already bounds what a run can cost.
The action sets no equivalent for the OpenCode harness.

## Multi-language Assess

`Assess` (and the read-only SARIF / evidence surfaces) is Terraform-first but reads every IaC
language the installed scanners parse — Trivy + Checkov already understand CloudFormation,
Kubernetes, Helm, Dockerfile, Azure ARM/Bicep, Serverless and Ansible, and OpenTofu (`.tf` and
`.tofu`) is covered natively. Scope it with the `iac_languages` input (`auto` — the default —
scans every detected scannable language; `terraform` restores Terraform-only; or a comma list).
A detected-but-unscannable language (e.g. Pulumi) is reported as an honest coverage gap, never
silently dropped. **Remediate (the proven `✗→✓` fix loop) is always Terraform-first regardless of
this setting** — Infraweaver never fakes a fix proof for a format the machinery can't verify. See the
[multi-language guide](https://infraweaver.io/docs/configuration#multi-language-assess) and
[`examples/assess-multi-language.yml`](../examples/assess-multi-language.yml).

## Scoping a waiver to one resource

A `suppressions:` entry matches by rule id, and optionally by path. It can also name the
**resource** it applies to, so a waiver stops at the resource the author actually judged:

```yaml
suppressions:
  - rule: AVD-AWS-0088
    reason: public assets bucket — encryption handled at the CDN
    resource: aws_s3_bucket.public_assets
    expires: 2026-12-31
```

- `resource:` takes one address or a list (`resources:` is accepted as the same field). A `data`
  block is addressed as `data.<type>.<name>`, so it can never collide with a resource of the same
  name.
- A trailing wildcard is supported (`aws_s3_bucket.*`); a wildcard in the middle of an address is
  **not**, deliberately — a waiver is a security statement, and `aws_*.data` reads as more precise
  than it is.
- Without `resource:`, the entry behaves exactly as before and matches every resource the rule
  fires on (scoped by `paths:` if given).

A finding carries a file and a line, never a resource address, so the address is derived from the
enclosing `resource`/`data` block at match time. **A line that resolves to no block does not
match** — a waiver never waives a finding the author did not name.

> Rule ids are matched namespaced (`infraweaver:deprecated-state-locking`) or bare
> (`deprecated-state-locking`). An entry that matches nothing in a run is reported as a warning:
> a typo'd or renamed rule id waives nothing, and silence there reads as coverage.
