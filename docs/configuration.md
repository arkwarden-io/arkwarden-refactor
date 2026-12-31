# Configuring ArkWarden

How to shape a run: modes, scoping, the plan in a separate credentials job (the agent job holds no cloud credentials), BYOK, SARIF
reporting, the `.arkwarden.yml`/`.arkwarden.json` repo config, scheduling & PR-flood control, and
modules.

📖 **Full guide:** <https://arkwarden.io/docs/configuration>

The configuration guide is maintained on the ArkWarden docs site (the single source of truth) so it
isn't kept in two places. This repo still ships the machine-generated references —
[action inputs & outputs](action-inputs.md) and [supported models](models.md) — and the runnable
[`examples/`](../examples/) workflows.

One input worth calling out here because it widens a security boundary: the `docs` input
(default off) lets a Refactor / RemediateAndRefactor run write an evidence-backed module README
via `terraform_module_docs`. Enabling it extends the push allow-list by exactly
`modules/**/README.md` and `docs/arkwarden/**/*.md` — the repo root README and arbitrary `docs/**`
stay blocked, and with `docs` unset every `.md` write is rejected at push (see the generated
[security model](security-model.md)).

## `.arkwarden.yml` on a pull request: gate keys come from the base ref

The repo config sits **under** the action inputs (a workflow input always wins) and it deliberately
cannot set the run's shape — `push`, `shell`, `allow_replace` and the `*_instructions` are not
file-readable at all. On a **pull-request run** there is a second boundary, because the checked-out
file is the PR's own: the keys that decide how strictly the run judges the code are read from the
**base ref** instead.

| Read from the base ref (gate-relevant) | Read from the PR's own head |
| --- | --- |
| `allowed_paths`, `protected_paths`, `required_controls`, `block_on_inconclusive`, `severity_threshold`, `autonomy_threshold`, `tools_enabled`, `scan_scope`, `iac_languages`, `shell_network_allow`, `shell_network`, `module_catalogue`, and the `suppressions:` block | `language`, `grouping` |

Without this, a PR could widen `allowed_paths`, empty `required_controls`, raise
`severity_threshold`, disable a scanner, or add a `suppressions:` entry — and the run reviewing that
PR would honour it. The rule is the file-shaped counterpart of the two-person separation of duties
on waivers: **a change to a gate takes effect when it is merged, not while it is being reviewed.** A
PR that adds a waiver still sees the finding it waives; the waiver applies from the next run on the
merged base.

Direction is not inspected — a PR that *tightens* a gate also takes effect on merge, so that "which
value applies" never depends on a per-key notion of stricter-or-looser.

The scanners' own suppressions follow the same rule. Checkov, Trivy and TFLint drop a finding that
a skip comment covers (`#checkov:skip=…`, `#trivy:ignore:…`, `#tfsec:ignore:…`, `# tflint-ignore:
…`) and, on a trusted tree, one their config file skips (`.trivyignore`, `.trivyignore.yaml`,
`.trivyignore.yml` and `trivy.yaml` at the scan root; `.checkov.yaml`, `.checkov.yml`, `.tflint.hcl`
and `.tflint.json` at the root and in every Terraform directory below it, which TFLint's recursive
scan and Checkov's per-root runs read), before ArkWarden sees it. On a pull-request run ArkWarden
scans a copy of the tree in which the skipped checks the base does not carry are live again and
those config files are the base's (or absent, where the base has none), and every finding that copy
has and the real scan lacks counts as an open finding at its severity, labelled "suppressed in this
change, not on the target branch". A skipped check is matched to the base by its file, the resource
it sits on, the scanner and the check id, not by the comment's text: one that only moves within its
resource, or whose justification is reworded, keeps working; one whose check id changes, that is
widened to a wildcard (`#trivy:ignore:*`, `# tflint-ignore: all`) or a broader Trivy qualifier, or
that moves to another resource counts as new. The Assess summary lists the skip comments the PR adds and
says when it edits scanner config. If the copy cannot be scanned, the affected scanners are reported
as not run, never as clean. A run that is not a pull request's (a push, a schedule, a local run)
applies the tree's suppressions as before.

> **Shallow clones.** Reading the base ref needs it to be fetched, and ArkWarden fetches it
> itself (one commit, `origin/<base>`), so `fetch-depth: 2` is enough and no workflow needs
> `fetch-depth: 0` for this. If the base cannot be fetched and is not already there, the run stops
> with an error rather than falling back to the head values: a PR must not choose the policy that
> reviews it. A run with no base ref at all (not a pull request) reads the file from its own
> checkout, except for `shell_network_allow` and `shell_network` (see below): they decide where the
> shell may send data, so only a `push` or a `schedule` run on the repository's default branch reads
> them from its own checkout; any other event (a comment, a review, `workflow_run`,
> `workflow_dispatch`, one that is unset or unknown) or a push to another branch uses the default
> policy.

## The agent shell's network: `shell_network_allow` and `shell_network`

In CI the agent's sandboxed shell (and the repo's setup, post-checkout and pre-push hooks, which run in
the same sandbox) has **no direct network**. It runs in its own network namespace and reaches the
internet only through a proxy the Action runs outside the sandbox, which tunnels HTTPS (port 443)
to an allow-list of hostnames and refuses everything else: IP addresses, plain `http://`, other
ports, and any name that resolves to a private, loopback or link-local address (the cloud metadata
endpoint included). See the [security model](security-model.md) for how it works.

The allow-list starts with `files.pythonhosted.org`, `registry.terraform.io`,
`releases.hashicorp.com`, `registry.opentofu.org` and GitHub's read-only download hosts
(`codeload.github.com` and the release-asset hosts). `github.com`, `pypi.org`, `api.github.com` and
`registry.npmjs.org` are **not** on it: each takes a write with any token (a `git push`, a package
publish, a GitHub API write, an `npm` publish), and text injected into the agent could steer the shell
to make one with a token the attacker supplies. The agent is told that `github.com` is not reachable
from its shell unless the workflow opted in.

`github.com` and `pypi.org` come back only from the **`shell_network_restore` action input**, set in the
workflow (comma- or newline-separated; only those two hosts are accepted):

```yaml
- uses: arkwarden-io/arkwarden-refactor@v0.2.24 # x-release-please-version
  with:
    shell_network_restore: pypi.org # the shell runs pip install
```

It is never read from `.arkwarden.yml`: a `shell_network_allow` entry naming either host is ignored with a
warning, because a security posture belongs to the workflow, not to a file in the checkout. Note that a Python
dependency install (`pip install`) needs `pypi.org`. A repository that needs `api.github.com` from the shell, or
installs with npm or pnpm (corepack fetches pnpm from `registry.npmjs.org` too), opts in by listing them under
`shell_network_allow`. Terraform and OpenTofu are given less of
GitHub than that: `init` reaches `github.com` only where the tree's own `git::https://github.com`
module sources, public-registry modules and non-`hashicorp` providers need it (with the release-asset hosts for
the providers and `codeload.github.com` for a repository archive), and `api.github.com` only if listed here; `plan` reaches no
GitHub host at all, not even one listed here, because `init` has already fetched what it uses. A module
that only appears once another is downloaded is refused and logged; list its host here. Add your own in
`.arkwarden.yml`:

```yaml
shell_network_allow:
  - registry.npmjs.org           # npm / pnpm installs
  - api.github.com               # GitHub REST API from the shell
  - artifacts.corp.example.com   # an exact hostname
  - "*.cdn.example.com"          # every subdomain of cdn.example.com (not the apex)
```

**The allow-list limits destinations, not what is done at them.** GitHub's download hosts stay in the shell's defaults because
the tools it runs fetch from them, and an authenticated upload to an allowed service (a `git push` or a
PyPI publish once you restore `github.com` or `pypi.org`, or a GitHub API write or an `npm` publish once you opt in) would go through if the agent held a token for it. So the
shell's environment carries no GitHub or package-registry token: `GITHUB_TOKEN`, `GH_TOKEN`,
`NPM_TOKEN`, `NODE_AUTH_TOKEN`, `TWINE_*`, `PYPI_*`, `SYSTEM_ACCESSTOKEN`, `CI_JOB_TOKEN`,
`ARKWARDEN_GITLAB_TOKEN` and similar are removed by name, even if the
workflow's env allow-list names one. Do not hand the shell such a credential some other way.

**Go and Terratest.** `proxy.golang.org` and `sum.golang.org` are not defaults: the Go module proxy
fetches any module path from any origin on a client's behalf, so a module path can carry data out.
A repository that runs Go (the Terratest scaffold, say) adds both and accepts that:

```yaml
shell_network_allow:
  - proxy.golang.org
  - sum.golang.org
```

Entries are hostnames or `*.hostname` only. A scheme, port, path, IP address or bare `*` is ignored with
a warning rather than trimmed into something else. A wildcard admits everything under it, so avoid
one for a domain where strangers can host content. A host the shell was refused is logged once with
this hint, and the run summary lists every refused host with a request count, so the list can be
built from a first run.

The restriction fails **closed**: on a runner that cannot give the shell its own network namespace
(it needs `unshare --net`, `ip` and `setpriv`) the shell does not run, and the summary says why. To
run the shell with the host's network instead, set:

```yaml
shell_network: open
```

That logs a warning on every run. Both keys are gate-relevant: on a pull-request run they are read from
the **base ref**, so a PR cannot allow-list the host it wants to send to, or switch the restriction
off, for the run that reviews it. If the event has no base ref (`issue_comment`,
`pull_request_review`, `pull_request_review_comment`, `workflow_run`), the repository's own values are
ignored, the default policy applies and the run log says so. Neither is an action input, and neither
is read from Cloud (the separate `shell_network_restore` input above is the only way to restore `github.com` or `pypi.org`). The Action does not chain to an upstream (corporate) proxy: a runner that must use
one sets `shell_network: open`.

## Zero-credential ingestion paths

Two zero-credential ingestion paths are pointed at a file via env var (both read-only, no cloud
access — ArkWarden only consumes output another tool produced):

- `ARKWARDEN_EXTERNAL_FINDINGS_PATH` — a CSPM / external findings feed (Wiz / Orca / Prisma, or any
  tool). Remediate calls `ingest_external_findings` to map each cloud alert back to the offending
  Terraform resource and fix it. See the [ingestion guide](https://arkwarden.io/docs/configuration#external-findings)
  and [`examples/ingest-cspm.yml`](../examples/ingest-cspm.yml).
  **Its text is untrusted:** a finding's `title` / `message` / `remediation` come from a third-party
  tool, so Markdown and HTML in them are neutralised at ingestion (they render as literal text in PR
  bodies, review comments and SARIF rather than as structure), and the tool result states the
  instruction/data boundary explicitly. See [tools](tools.md#the-native-rule-pack-arkwarden-findings).
- `ARKWARDEN_IAC_INVENTORY_PATH` — Import's OCSF inventory (`arkwarden-import export --format ocsf`,
  schema `arkwarden-import/ocsf-inventory/v1`, exported without `--hash-ids` or `--drop-addresses`), read
  by `ingest_external_findings` (also its `iac_inventory` argument, which must be inside the
  workspace). It joins each alert to the exact Terraform address and file by the cloud resource id
  instead of looking for the id literally in the HCL; without it the heuristic runs alone. The file is
  validated and size-capped (32 MiB), compared as data and never executed; one that cannot be used is
  named in the result and the heuristic carries on.
- `ARKWARDEN_PLAN_JSON_PATH` — a `terraform show -json` plan artifact your CI already produced.
  DriftDetect calls `detect_plan_drift` to report drift from it without holding cloud credentials. Drift needs
  it: the agent never plans live state, and with none the run reports NOT VERIFIED.
  Hand it a **redacted** plan: produce it in the job that holds the cloud role, run
  `arkwarden-refactor redact-plan plan.raw.json --out plan.json` there, and pass only `plan.json` to the job
  that runs the agent (the raw plan never leaves the credentialed job). With a `naming:` block, the cloud-name
  rules also read it for the names variables build, and judge only the resources it creates; with the variable
  unset they read an untracked `plan.json` / `tfplan.json` in the workspace, and never one git tracks. A name the
  plan marks unknown or sensitive is skipped, and `naming.exempt` matches the plan's addresses as well as source
  `type.label`s ([native rules](native-rules.md#a-name-a-variable-builds-read-from-the-supplied-plan)).
  See
  [`examples/drift-detect.yml`](../examples/drift-detect.yml) and the
  [security model](security-model.md).

- `ARKWARDEN_PLAN_BUNDLE_PATH` and `ARKWARDEN_PLAN_BUNDLE_SHA256` — the file `arkwarden-refactor plan-bundle` wrote
  in a credentials job, and the sha256 that job reported (pass it as a job output, not through the artifact).
  `terraform_plan` in the agent job reads the bundle, from outside the workspace and the agent's writable
  directories, when it was taken of this exact commit and tree; otherwise it skips with
  `plan_in_credentials_job`. See [`examples/remediate-advanced.yml`](../examples/remediate-advanced.yml).

## Cloud OIDC audience

Reporting to a Cloud instance authenticates the run with a GitHub OIDC token whose audience
defaults to `arkwarden-api`. A self-hosted Cloud that validates a different audience can
override it with the `GITHUB_OIDC_AUDIENCE` env var on the action step — the token is minted
with, and the server must expect, the same value. Hosted ArkWarden Cloud needs no override.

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

A run without a pin that no person asked for (a pull request opening or update, a push, a
schedule, a check suite, an issue opened or labelled, a bot's comment) is not offered the
committing modes outside the path and branch guardrails: Build, Fix, Task, ResolveConflicts,
AddressReviews and any custom mode. `select_mode` refuses them and the run keeps the guarded and
read-only modes, so text it reads cannot talk it into an unguarded push. To use one of them on
such a trigger, pin it with the `mode` input; a comment, a review, an assignment or a manual
dispatch by a person is offered every mode.

## `push` in the modes without guardrails

Build, Fix, Task, ResolveConflicts, AddressReviews and custom modes are outside the path and branch
guardrails, pinned or not. With `push: enabled`, such a run can push branches that are not the
engine's own (the default branch included) and can push tags. With `push: restricted`, the default,
it pushes only a `remediate/…`, `remediate-refactor/…` or `arkwarden/…` branch, the branch of the
pull request it checked out, or a branch it already pushed, and it pushes no tags.

## Subagent limits

On the Claude Code harness the orchestrator can delegate to parallel subagents, and how many it
spawns is otherwise the model's decision. The action sets `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=4`
(running at once) on the agent process so fan-out stays bounded. A spawn past the limit is refused
by the CLI with a message naming the variable, so the model falls back to its own tools rather
than failing the run. Set the variable in the workflow's `env:` block to override it with a whole
number of 1 or more; any other value is replaced by the default with a warning, because the CLI
would ignore it and allow 20. A nesting limit (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`) is honoured
if you set it but carries no default. The CLI has no limit on the total spawned per run.
These are defence in depth — the managed-model spend cap already bounds what a run can cost.
The action sets no equivalent for the OpenCode harness.

## Explaining a path: `arkwarden-refactor explain`

Configuration is layered — built-in default, a preset the repo `extends`, the repo's own file, the
workflow input — and a finding can be waived by a policy entry nobody has re-read since it was
written. When a scan reports too much or too little, the question is always *which layer decided
that*.

```console
$ arkwarden-refactor explain env/prod/main.tf
path: env/prod/main.tf
config: .arkwarden.yml (extends arkwarden:strict)

resolved settings:
  allowed_paths              env/**/*.tf                  .arkwarden.yml
  severity_threshold         high                         .arkwarden.yml
  grouping                   rule                         extends: arkwarden:strict
  module_catalogue           —                            unset (Action default)

this path:
  writable (allowed_paths)   true
  protected_paths            false
  terraform source           true
  iac language               terraform

suppressions matching this path (1):
  trivy:AVD-AWS-0088   policy   env/prod/**  expires 2020-01-01 (EXPIRED — no longer waives)
      reason: bucket is public by design for the docs site
```

It reads configuration and nothing else — no scanner, no model, no network — so it is instant and
safe to run against any tree. `--format json` for a machine-readable report, `--cwd` to point it at
another checkout.

Two things it will not do. It never restates a built-in default as though the repo had set it: an
unset key reads `unset (Action default)`, because the default has one home and this is not it. And
it always explains **the checkout in front of you** — on a pull request the run sources gate keys
from the base ref instead (see above), and the output says so.

## OpenTelemetry traces

Off unless you set an endpoint. With `OTEL_EXPORTER_OTLP_ENDPOINT` in the workflow's `env:` block, a
run exports one trace: a root span carrying the mode, model, total tokens and cost, and a child span
per MCP tool call. Spans carry names, counts and outcomes — never prompts, diffs, tool arguments or
finding text — and export is best-effort, so a collector that is down costs a log line and never a
run.

Configured by environment only, never from `.arkwarden.yml`: an endpoint readable from the repo
under review would let a pull request redirect its own run's telemetry.

Full guide, including the collector shape and why only `http/json` is accepted:
[Telemetry](telemetry.md). Copy-pasteable workflow:
[`examples/telemetry.yml`](../examples/telemetry.yml).

## The grace turn: a budget that runs out still delivers

`max_run_tokens` and `max_run_cost_usd` bound a run (OWASP LLM10). The failure they used to have is
that a review agent gathers findings across many turns and posts them in ONE call at the end: a
ceiling reached before that call meant the whole budget was spent and the user got nothing.

A slice of each ceiling is now held back: 5% of `max_run_cost_usd`, and 5% of `max_run_tokens` but
never less than 1.5M tokens. The token floor exists because each call of a resumed session reads its whole context again; the
quota counts a cache read at a tenth (its price), so 1.5M covers many calls at the 500k auto-compact
window. When the working ceiling trips with a review
still unsubmitted, the agent is resumed **once**, inside that reserve, on a narrowed prompt that
tells it to post what it already has and stop. The turn is charged like any other.

The reserve is carved **out of** your ceiling, never added to it, so the number you set stays a true
maximum: a run can finish at it, never over it. Both halves are visible in the job log:

```text
» run cost quota: $200.00 ($190.00 for the run, the rest reserved to deliver findings if it runs out)
```

A run that is rescued this way still reports as **incomplete** — the budget really was exhausted,
and a recovered review must not present as a clean run. Ceilings of `0` (unlimited) and small
ceilings — under 6M tokens or $1 — reserve nothing: there is no ceiling to trip, or the operator
meant every unit to go on the work. If either ceiling you set is too small to reserve from, the
grace turn is off for that run.

**Claude Code only, today.** That harness resumes by spawning a fresh `--resume` process, which
works after a quota stop. The OpenCode harness stops by aborting its run-scoped controller, which
takes the event loop with it and leaves no live session to prompt — so a run there still ends with
its findings unsent. Making it work means changing what a quota trip aborts, which is a change to
the runaway guard itself.

## Capping model calls

`max_llm_calls` bounds how many times a run may ask the model, the count beside the two budgets
above. A loop that cannot converge makes many small calls, each cheap, and a prompt-cached one is
the cheapest of all, so it can sit far below `max_run_tokens` and `max_run_cost_usd` while it runs.

It is **opt-in**: unset (or `0`) means no cap, and a run that does not set it is unchanged. When set,
every model call the harness reports counts, the orchestrator's and the subagents' — an assistant
message that reports usage on the Claude Code harness, a model step on OpenCode. Calls the harness
makes on its own and does not report (Claude Code's page summaries for web fetches, compaction and
titles; OpenCode's retries, compaction and small-model calls) are not counted, so the cap bounds the
loop the run itself drives and is a cost control rather than an exact meter. A transient-failure
`--resume` is not started once the cap is reached. The count belongs to the run, so a
`--resume` retry continues it instead of starting again. When the cap is reached the run stops, logs

```text
» Claude: run model-call cap reached: 40 of 40 model calls were made, so the run was stopped before it finished. …
```

and reports as **incomplete**, the same way a quota stop does. Unlike a quota stop it gets **no
grace turn**: the reserve is carved out of a budget, whereas a turn past the cap would be the
overdraft the cap exists to prevent. Like the other limits it is a workflow input only, never read
from `.arkwarden.yml`.

## Which findings are annotated: `show_findings`

Every run that scans writes the findings gate's results as the `findings-*` outputs and a SARIF
file, and annotates the findings on the workflow run. The `show_findings` input decides only the
annotations:

| Value | Tidy modes (`refactor`, `updatedependencies`, `modernizedeprecated`, `costoptimization`) | Every other mode |
| --- | --- | --- |
| `auto` (default) | Only findings the change introduced. The existing backlog is not annotated. | As before. |
| `always` | As before: every unsuppressed finding of the gate scan. | As before. |
| `never` | None. | None. |

"As before" is every unsuppressed finding of the gate scan, except on a `terraformcodereview` pull
request run, which annotates the findings the pull request introduced.

`show_findings` decides which findings are annotated, [`details`](#what-a-run-shows-of-its-findings-details)
how: with `never` there is no annotation, counted or not.

A tidy run restructures, upgrades or rightsizes the tree; it does not fix findings. Its gate scan
reads the tree before the change, so everything it reports was already there, and annotating it
on a run whose pull request neither added nor fixes it is noise. A tidy run is not compared with a
base today, so under `auto` it writes no findings annotations at all; if one ever is, the findings
the comparison shows the change introduced are still annotated. Set `show_findings: always` to
keep the previous behaviour.

Whatever the value, `findings-count`, `findings-new-count`, `findings-required-count`,
`findings-gate`, `findings-sarif-path`, the SARIF file and the gate verdict are unchanged, so a
workflow step that gates on them behaves the same. The input is read from the workflow only, never
from `.arkwarden.yml`, and any value other than the three fails the run.

## What a run shows of its findings: `details`

Anyone can read a public repository's annotations, job summary and log. A finding's rule, file,
line and resource are a map of where the repository is weak, so the `details` input decides what
those surfaces say:

| Value | Public repository, or visibility unknown | Private or internal repository |
| --- | --- | --- |
| `auto` (default) | What the pull request introduced is named, the rest counted. | The full detail. |
| `counts` | Counts. | Counts. |
| `full` | The full detail. | The full detail. |

**What the change introduced is named; the backlog is counted.** Under `auto` on a public
repository, the findings a base comparison shows the pull request introduced are named: in their
annotations, in the job summary's scan delta and in the review, whose inline comments sit on lines
the pull request changed. They are already visible in its diff, and its author needs them to fix
it. Everything else is counted: the findings that were already there, suppressions and skips,
waivers, policy violations, the Assess report and scorecard, the Remediation Dashboard issue
(whose waiting groups are counted by severity; its open remediation pull requests stay listed, as
each is already public), the step's failure message (`block_on_inconclusive`) and the engine's own
log lines. The agent reads the whole repository, so on such a run its text, its reasoning and each
tool call's input and error are logged at debug level only, and the info log names the tool and
the size of the text. A counted surface says how many there
are and names no rule, file, line or resource. A review comment that cites a finding the pull
request did not introduce, or that could not be anchored to the diff, is counted in the review's
body rather than posted. With no base comparison (a run that is not a pull request review, or one
whose base could not be checked out) nothing is known to be introduced, so everything is counted.

`counts` counts the introduced findings too: the annotations and the scan delta count them, and a
review posts no inline comment, only a body that counts its comments. `full` names everything. A
fix pull request's own description, which says what that change fixes, is not changed by
`details`.

**Not covered: what the agent writes itself.** The review body, the progress comment and the
summary the agent writes are its own text, and `details` does not filter them. `details: counts`
stops the inline comments.

The visibility comes from the event, or else from the repository as the run's token reads it; one
neither states is treated as public.

The `findings-*` outputs, the gate, the SARIF file and the Cloud report are the same whatever the
value, so a workflow step that gates on them behaves the same; upload the SARIF to code scanning
for the detail. The input is read from the workflow only, never from `.arkwarden.yml` (a pull
request must not be able to turn the detail on), and any value other than the three fails the run.
`akw assess --details` takes the same three values in a job on every CI host it detects (GitHub
Actions, GitLab CI, Azure Pipelines and Bitbucket Pipelines), with or without `--report-to`; in a
terminal outside a pipeline, `auto` names every finding. On GitHub Actions the visibility comes
from the event, as for the Action. A GitLab project whose visibility is `internal` counts as
public, and an Azure DevOps project visible to its organization as private. Bitbucket Pipelines
states no visibility, so there it is unknown and `auto` counts.

## Multi-language Assess

> **Deprecated.** `mode: assess` is deprecated: ArkWarden Scan, a separate product, replaces it from
> its first release. Nothing is removed yet. The mode keeps working, its `findings-*` outputs are
> unchanged and a run prints one deprecation warning. Removal is not before a later minor release,
> announced in the changelog. The CLI's `akw assess` follows the same path later.

`Assess` (and the read-only SARIF / evidence surfaces) is Terraform-first but reads every IaC
language the installed scanners parse — Trivy + Checkov already understand CloudFormation,
Kubernetes, Helm, Dockerfile, Azure ARM/Bicep, Serverless and Ansible, and OpenTofu (`.tf` and
`.tofu`) is covered natively. Scope it with the `iac_languages` input (`auto` — the default —
scans every detected scannable language; `terraform` restores Terraform-only; or a comma list).
A detected-but-unscannable language (e.g. Pulumi) is reported as an honest coverage gap, never
silently dropped. **Remediate (the proven `✗→✓` fix loop) is always Terraform-first regardless of
this setting** — ArkWarden never fakes a fix proof for a format the machinery can't verify. See the
[multi-language guide](https://arkwarden.io/docs/configuration#multi-language-assess) and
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

> Rule ids are matched namespaced (`arkwarden:deprecated-state-locking`) or bare
> (`deprecated-state-locking`). An entry that matches nothing in a run is reported as a warning:
> a typo'd or renamed rule id waives nothing, and silence there reads as coverage.

## Action inputs in detail

[Action inputs & outputs](action-inputs.md) says what each input does. This section holds the detail
behind some of them.

### `tools_network`

Entries are comma- or newline-separated. `allowlist` (the default, also written `deny`) or `open` sets
the policy for every tool, `<tool>=allowlist|open` overrides one (for example `terraform=open`), and
`allow=<host>` admits an extra host for every scanner, such as a private database mirror. It is read
only from the workflow, never from `.arkwarden.yml`.

- **Terraform and OpenTofu** run in the same sandbox as the agent's shell. `init` and `plan` use the
  [shell's allow-list](#the-agent-shells-network-shell_network_allow-and-shell_network):
  `files.pythonhosted.org`, `registry.terraform.io`, `releases.hashicorp.com`, `registry.opentofu.org`
  and, for GitHub, `codeload.github.com`, `objects.githubusercontent.com` and
  `release-assets.githubusercontent.com` (narrowed for Terraform as described there), plus your
  `shell_network_allow`. `github.com`, `pypi.org`, `registry.npmjs.org`, `registry.yarnpkg.com` and
  `api.github.com` are not on it; `github.com` and `pypi.org` come back only with the
  `shell_network_restore` input. An allow-list limits destinations, not what is sent to them, so a
  restored host is a residual exfiltration path. `validate`, `show` and `providers schema` get no
  network at all. Add your private registry, module host and, for a plan, your cloud's API hosts to
  `shell_network_allow` on the base branch. Only port 443 is reachable, so a `git::ssh` module source
  needs `terraform=open`. Where the runner cannot give the sandbox, Terraform is reported as not run.
- **Scanners** run behind a dead proxy that admits only their distribution endpoints (trivy:
  `ghcr.io` and `public.ecr.aws`; tflint: GitHub release hosts; checkov: none, or the registries and
  GitHub while it downloads external modules; infracost: `pricing.api.infracost.io`). Where the runner
  grants a network namespace, a scan that needs no network also has no route out; the run summary and
  evidence bundle record this as `kernel`, and otherwise as `partial`.

See the [security model](security-model.md) for the whole sandbox.

### `tools_enabled`

It composes with the `gitleaks`, `terratest`, `terraform_mcp` and `opentofu_mcp` inputs. With
`infracost` off, no cost change is computed. With `conftest` off, your Rego is not evaluated and
`policy-gate` is `inconclusive` for a repository that has some. `terraform` always runs. `betterleaks`
(version 2 is required) scans the lines a pull request adds for secrets, and never checks a found
credential against its provider.

### `module_catalogue`

An entry is a public registry module (`terraform-aws-modules/vpc/aws ~> 5.0`), a private git module
(`git::https://github.com/acme/tf-modules.git//aws/s3?ref=s3-v0.1.2`), a local path
(`./modules/networking`) or `org:<name>`. `org:<name>` is expanded once per run, with the run's own
token, into the organisation's module repositories: those named `terraform-<provider>-<name>` (or
`tofu-`/`opentofu-`; provider and tooling repositories such as `terraform-provider-*` and
`terraform-docs-*` are left out) and those with the topic `terraform-module`, `terraform-modules`,
`tofu-module` or `opentofu-module`. A topic outranks the name. Each is pinned to its latest release,
and a repository with no release is skipped.

With ArkWarden Cloud, an Admin can approve modules once for the whole organisation (**Settings**, **Approved
Terraform modules**). A run uses that list when neither the workflow nor `.arkwarden.yml` sets
`module_catalogue`; it never adds to one of yours.

When no approved module fits, the agent uses a public registry module only if the registry marks it
verified (`Azure/*`, `terraform-google-modules/*` and `aws-ia/*` are), or writes resources. A module that
is not verified, such as those of `terraform-aws-modules`, must be on the list or named in the request.

A run that may write Terraform starts with these modules in its prompt, and the modules the repository
already has with them: each one's required inputs with their types, its other inputs and outputs by
name, and an example call to start from. The `list_modules` tool returns the same. Nothing else of a
module is passed on: no description, default or README.

- A registry module is read at the newest version its constraint admits and the release hold and
  minimum release age allow. With no constraint, that version is the one the example pins.
- A git module on your GitHub server is read at its `?ref=`, with the run's token and then with
  `module_fetch_token`. One with no `?ref=`, on another host, or reachable only by SSH key is listed
  by name.
- A module in the repository is read from its directory.

Up to ten modules are shown in full and the rest by name, as is a module with more than 20 required
inputs, and any that cannot be read within ten seconds. On a run
that keeps a pull request summary, modules from outside the repository are listed by name only.

To choose between them, the agent calls the `recommend_module` tool with the resource types a task needs.
The tool compares those types with what each approved module, and each module in the repository, declares,
and returns the fewest that cover them. It looks for the types that are left among the registry's verified
modules, submodules included, and says which types to write as resources. The same input gives the same
answer, and each module comes with the comparison that chose it. A module that calls other modules is
compared only by the resources it declares itself, and one whose resources cannot be read is named as not
compared. Microsoft's verified modules create resources through the `azapi` provider, so those are offered
by name for the agent to read, not matched by type.

### Private modules and registries

The job token reaches one repository, so modules elsewhere need a credential. `module_fetch_token`
(HTTPS) is passed to each `git` subprocess through `GIT_CONFIG_*` and is never written to disk. It also
reads the inputs of the git modules in `module_catalogue` through the GitHub API.
`module_fetch_ssh_key` (a PEM key; use a YAML block scalar) is written with mode `0600` to the engine's
private data directory (the run's temporary directory on a runner without one) and used through
`GIT_SSH_COMMAND`. `registry_token` becomes `TF_TOKEN_<host>` for each host in `registry_host`, is never
written to a CLI configuration file, and is sent by the module lookup tool only to those hosts.

### `mode`

The [README](../README.md#all-12-modes) lists every mode and alias.

- `RemediateAndRefactor` fixes the highest-severity findings, then modularises on top, in one pull
  request with the two proofs kept apart.
- `PolicyGate`, `TerraformCodeReview`, `DriftDetect` and `ComplianceAudit` open no pull request.
- `TerraformCodeReview` takes its gate from a base-against-head scan, never from the model. An
  `@arkwarden apply` comment from someone with push access commits the proven suggestions.
- `DriftDetect` reads a `terraform show -json` plan made by a separate job with cloud access
  (`ARKWARDEN_PLAN_JSON_PATH`, or `plan.json`). It never plans itself; with no plan the result is
  `inconclusive`.
- `UpdateDependencies` proves a configuration-preserving bump by equivalence, and a major bump by a
  reviewed plan. `ModernizeDeprecated` opens one pull request per pattern and never claims equivalence.
- `CostOptimization` states the idle cost floor (no key needed), plus the infracost monthly change when
  `INFRACOST_API_KEY` is set and infracost is installed.

### `findings-gate` and `policy-gate`

`findings-gate` is `inconclusive` when an enabled scanner did not run (missing, timed out or unreadable
output), `terraform validate` could not parse a root, a root's `init` failed, a review's base and head
scans ran different scanners, the organisation's Cloud policy did not reach the run, a pull request run
had no readable base branch (so the gate settings are the defaults), or the scan crashed. The scan runs
before the agent starts, so the `findings-*` outputs do not depend on what the agent does.

An `inconclusive` gate adds a warning to the run. In `Refactor`, `UpdateDependencies`,
`ModernizeDeprecated` and `CostOptimization` it is a notice instead when neither Trivy nor Checkov is
installed and nothing else is missing from the scan. The output is `inconclusive` all the same. The
warning stays when `required_controls`, `block_on_inconclusive` or `refactor_source: third-party` is
set, and when the change was proved by a reviewed plan or marked `proposed — unproven`.

`policy-gate` is computed before the agent starts too. When an earlier step leaves `plan.json` or
`tfplan.json` in the workspace (a committed one is ignored), rules are judged against its create and
update changes. Otherwise Cloud rules are judged against the literal values of the resource blocks the
change adds or modifies (every resource outside a pull request), and variables, expressions, dynamic
blocks, module contents from a registry or outside the working directory, and JSON syntax are
`inconclusive`. So are Cloud rules when Cloud does not answer, and an evaluation that crashes. In a plan,
a Cloud rule about a value known only after apply is `inconclusive` too, unless the part that is known
already breaks the rule. Every Rego package is evaluated unless a `conftest.toml` beside the policy picks
namespaces. On a pull request the Rego and `conftest.toml` come from the base branch (`fetch-depth: 2` is
enough); if the base cannot be fetched, the run stops.
