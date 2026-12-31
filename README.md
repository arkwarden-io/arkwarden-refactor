<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/arkwarden-io/.github/main/brand/logo-white.svg">
  <img alt="ArkWarden" src="https://raw.githubusercontent.com/arkwarden-io/.github/main/brand/logo-black.svg" width="240">
</picture>

# ArkWarden Refactor

[![License: AGPL v3 only](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](LICENSE)
[![CI](https://github.com/arkwarden-io/arkwarden-refactor/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/arkwarden-io/arkwarden-refactor/actions/workflows/test.yml)
[![Version](https://img.shields.io/static/v1?label=version&message=0.2.25&color=blue)](package.json) <!-- x-release-please-version -->

**ArkWarden Refactor brings your Terraform up to best practice — automatically, as reviewable pull requests.**

> 🌐 **Languages:** [🇩🇪 Deutsch](docs/i18n/README.de.md) · [🇪🇸 Español](docs/i18n/README.es.md) · [🇵🇱 Polski](docs/i18n/README.pl.md) · [🇷🇴 Română](docs/i18n/README.ro.md) — condensed summaries; this English README is canonical.

ArkWarden Refactor is the open-source ([AGPL-3.0-only](#licence)) part of ArkWarden: a GitHub Action and
agent runtime that runs in your CI. Point it at a repository and it scans the Terraform with standard deterministic tools, then opens **one scoped,
reviewable pull request per concern** that fixes the issue and **proves it fixed** by re-scanning the
branch (✗ → ✓). It never auto-merges — a human always reviews. A _concern_ is one group of findings (by file,
or by rule) that gets its own pull request.

- **It proves its own fixes.** The PR body records `✗ → ✓ <rule> resolved`, produced by re-running the
  same deterministic scanners on the branch. Anyone can reproduce it — evidence, not a claim.
- **Tools decide, the LLM assists.** Findings come from `terraform fmt`/`validate`, Trivy and
  Checkov, and from tflint if you [turn it on](#turn-on-tflint) — not the model's opinion. The agent only applies the minimal, constrained fix.
- **One scoped PR per concern.** Small, reviewable diffs. Remediate uses `remediate/<id>` branches; the
  other modes that open PRs use `arkwarden/<kind>-<name>` branches (for example `arkwarden/refactor-<slug>`).
  Re-runs update the existing PR rather than opening duplicates.
- **Guardrails enforced in code, not prompts.** Terraform-only edits, no inlined secrets, no destroying
  stateful data, never auto-merges — all fail-closed at push time.
- **Module-aware.** Fixes land where the code lives, in the module and not in each caller. Version
  upgrades arrive as scoped `chore(deps)` PRs. Resource piles become module calls only when a keys-free
  equivalence check finds the same resources, the same arguments and a `moved` block for every relocated
  address. Without a plan of the commit the PR opens as a draft: read the plan before you apply.
- **Bring your own key.** You supply the LLM key, and can point it at an approved endpoint where data
  residency matters. ArkWarden runs in your CI, and ArkWarden Cloud never receives your source tree. The
  code a run reads goes to the model provider you configure, or through ArkWarden's proxy when you use
  managed models. **Scanning is free and needs no key. Fixes need a model:
  on a public repository with no key the run uses a free hosted model; on a private or ArkWarden
  Cloud-connected repository it needs your own model key, a card for pay-as-you-go managed models, or
  the explicit `allow_free_model: true` opt-in** — see [What leaves the runner](#what-leaves-the-runner).

**Only need findings?** [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan) is the
scanner: the same deterministic tools, findings, SARIF and PR gate, with no model and no API key
([example](examples/code-scanning-pr-checks.yml)). Refactor fixes and tidies. Refactor's
`mode: assess`, its `findings-*` outputs and `akw assess` keep working unchanged, and none of them is
removed before 1.0; a pinned workflow never moves on its own.

## Before you start

You need four things. Missing any one of them is the usual reason a first run fails or opens no PR.

1. **A model key**, stored as a repository secret. The quickstart uses `ANTHROPIC_API_KEY`; other
   providers are in [Supported models](docs/models.md). Without a key, a public repository falls back to
   a free hosted model and your Terraform is sent to it. A private or Cloud-connected repository does
   not: it needs a key, a card for pay-as-you-go managed models, or `allow_free_model: true`
   ([details](#what-leaves-the-runner)).
2. **The repository setting that lets Actions open PRs.** In **Settings → Actions → General → Workflow
   permissions**, tick **Allow GitHub Actions to create and approve pull requests**. An organisation
   can block this at org level; if the box is greyed out, change it there first.
3. **The workflow file on your default branch.** GitHub runs `schedule` triggers only from the default
   branch. For the first run, start it by hand: **Actions → your workflow → Run workflow**.
4. **A Linux runner** such as `ubuntu-latest` with access to `registry.npmjs.org` (the Action installs
   its own CLI from npm at the start of every run). The agent's sandboxed shell needs `unshare --net`,
   `ip` and `setpriv`, which GitHub-hosted Ubuntu runners normally have.

## Quickstart

This workflow opens one fix PR for the most serious finding, weekly and on demand. It caps model
spend at $5 for the run.

```yaml
name: ArkWarden — Terraform remediation
on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1" # weekly drift sweep

permissions:
  contents: write # push the remediation branch
  pull-requests: write # open the PR
  # issues: write # optional: lets ArkWarden keep one "Remediation Dashboard" issue

jobs:
  remediate:
    runs-on: ubuntu-latest
    steps:
      # Pin third-party actions to a commit SHA — a tag can be force-repointed.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1

      # Install the scanners. An absent scanner is skipped, never fatal, but the
      # findings gate then reports "inconclusive" (see Troubleshooting).
      - uses: hashicorp/setup-terraform@b9cd54a3c349d3f38e8881555d616ced269862dd # v3
        with:
          terraform_version: 1.17.3
          terraform_wrapper: false # required: the wrapper pollutes `terraform validate -json` output
      - uses: aquasecurity/setup-trivy@81e514348e19b6112ce2a7e3ecbafe19c1e1f567 # v0.3.1
        with:
          version: v0.76.2 # pin the TOOL too: a SHA-pinned action still installs floating-latest
      # checkov pins asteval 1.0.6 exactly; 1.0.9 fixed its sandbox escapes, so raise it.
      - run: |
          pipx install checkov==3.3.22
          pipx runpip checkov install asteval==1.0.10

      - name: Run ArkWarden
        uses: arkwarden-io/arkwarden-refactor@v0.2.25 # x-release-please-version
        with:
          mode: remediate
          severity_threshold: medium # only act on medium+ concerns
          max_prs: 1 # one scoped PR per run
          max_run_cost_usd: "5" # stop the run after $5 of model spend (the default is 200)
        env:
          # bring your own LLM key (BYOK). With no key, a public repository uses a free hosted model;
          # a private one needs a key or `allow_free_model: true` (see "What leaves the runner")
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # the run acts as the job's own token, with the `permissions:` above
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

To try ArkWarden without any write access, use `mode: assess`, `permissions: contents: read` and drop
`max_prs`. It reports the findings in the job summary and the `findings-gate` output, and opens
no PR. `assess` is deprecated (see [Which mode?](#which-mode)).

**On a public repository** anyone can read a run's annotations, job summary and log, so by default
(`details: auto`) they name only the findings a pull request introduced, which its diff already
shows, and count the rest without naming them (no rule, file or resource). A private or internal
repository gets the full detail. Set `details: full` to list every finding on a public repository
too, or `details: counts` to count them all, the introduced ones included. The `findings-*` outputs, the gate, the SARIF file and the Cloud report never change: upload
the SARIF to code scanning for the detail.

**What you will see.** A remediate run opens a branch `remediate/<id>` and one PR. The PR body has a
**Validation (✗ → ✓)** section. A risky fix also gets the `needs-human` label and a warning banner.
A run that finds nothing at or above `severity_threshold` opens no PR and says so in the log. If a run
ends with no PR and you did not expect that, see [Troubleshooting](docs/troubleshooting.md#why-no-pr-was-opened).

**The PR is a draft, on purpose.** Every PR that changes infrastructure opens as a draft until a
`terraform plan` of that exact commit has been reviewed. The agent job never holds cloud credentials, so
it cannot plan, and the quickstart has no plan job: **a quickstart PR is always a draft.** The PR body
opens with a note that says so. It is ready for review when you have read the diff and the ✗ → ✓
validation and click **Ready for review**, or, once you add the plan and verdict jobs from
[`examples/remediate-advanced.yml`](examples/remediate-advanced.yml), when `plan-verdict` takes it out of
draft for you.

**When a run is stopped by a cap.** If the repository already has too many open ArkWarden PRs
(`pr_concurrent_limit`, or more than 30 for the modes that compare files), the run opens nothing and the
job summary says **No pull request was opened**, with the count and what to merge or close. A branch the
run pushed before it stopped, with no PR to carry it, is deleted so the next run starts clean. Each finding
still gets its own PR, but one that touches a file another open ArkWarden PR already changes waits (the
summary names that PR) until it is merged or closed, so two PRs never conflict.

### Which GitHub token

ArkWarden needs a GitHub token to push and open PRs. There are two ways to give it one.

1. **`GH_TOKEN` in `env:`** (the quickstart). The run acts as your job's `GITHUB_TOKEN`, with only the
   `permissions:` you granted. This is the simplest path. GitHub does not start your other workflows
   for a PR opened with `GITHUB_TOKEN`, so your CI will not run on it; close and reopen the PR, or use
   a personal access token or GitHub App token in `GH_TOKEN`. ArkWarden reads `GH_TOKEN` only. A
   `GITHUB_TOKEN` entry in `env:` is not used.
2. **The ArkWarden GitHub App, with `id-token: write`.** Install the App, add `id-token: write` to the
   job's `permissions:` and leave `GH_TOKEN` unset. The run sends a GitHub OIDC token to `arkwarden.io`
   and gets a short-lived App installation token back. No secret is stored. If you do neither, the run
   stops with ``missing `permissions: id-token: write` on the ArkWarden workflow job``. A pinned read-only
   mode (such as `terraform-code-review` or `assess`) and `push: disabled` ask for `contents: read`.
   A run that can write code asks for `contents: write`, which Cloud gives only when an Admin has turned
   on "Allow write tokens" on the repository's page (off by default), and never on a `pull_request` event:
   use the two-job `claim:` form in
   [`examples/terraform-code-review-cloud.yml`](examples/terraform-code-review-cloud.yml) there (or `GH_TOKEN`).

### Turn on tflint

tflint is **off by default**. It is licensed MPL-2.0 and embeds a source-available Terraform fork, so
ArkWarden only runs it when you name it. Install it and name it in `tools_enabled`:

```yaml
      - uses: terraform-linters/setup-tflint@6ffdbaa3be476b3431f7275c26966ef32ff60337 # v6.3.2
        with:
          tflint_version: v0.66.0
      - uses: arkwarden-io/arkwarden-refactor@v0.2.25 # x-release-please-version
        with:
          mode: remediate
          tools_enabled: +tflint # without this line tflint is installed but never run
```

> **Ready-to-use workflows:** [`examples/`](examples/) has copy-pasteable workflows — scheduled
> [remediation](examples/remediate.yml), [behaviour-preserving refactors](examples/refactor.yml),
> [comment-triggered fixes](examples/comment-fix.yml), and the full
> [SARIF + separate plan job + verdict setup](examples/remediate-advanced.yml).

## How it works

```mermaid
flowchart LR
  A[Scan<br/>fmt · validate · Trivy<br/>Checkov · tflint if on] --> B[Concerns<br/>severity-ranked,<br/>grouped]
  B --> C[Fix<br/>minimal change,<br/>Terraform-only]
  C --> D[Validate<br/>fmt · validate]
  D --> E[Plan, in a separate<br/>credentials job]
  E --> F[Re-scan the fix<br/>✗ → ✓ proof,<br/>gates the push]
  F --> G[Open one<br/>scoped PR]
  G -.->|needs-human| H[Label for a human]
```

Scanners find the problems. The AI model makes the smallest fix. The same scanners run again on the
new branch to check the problem is gone, before a PR is opened. Coverage is inherited, not reinvented:
findings come from the scanners ArkWarden runs (Checkov's 1,000+ policies, Trivy's AVD checks,
tflint's provider rulesets when enabled, `fmt`/`validate`), so new upstream checks show up the day you
update the scanner. The PR's **Validation (✗ → ✓)** section is the part you can trust without
trusting ArkWarden: re-run the same scanners on the branch and reproduce it.

Risky fixes get a `> [!CAUTION]` banner and a `needs-human` label. A fix is risky when it breaks
something that passed before, replaces stateful data such as a database, touches many resources, or
gives a different plan each time.

### Cloud credentials and the plan

**The job that runs the agent holds no cloud credentials, in any workflow.** A run **fails at start** if its
environment carries one: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_PROFILE`,
`AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET`, `ARM_USE_OIDC` and the other
`ARM_*` and `AZURE_CLIENT_*` client credentials, `GOOGLE_CREDENTIALS`, `GOOGLE_APPLICATION_CREDENTIALS` and the
other Google credential variables (the complete list is in the [security model](docs/security-model.md#the-agent-job-holds-no-cloud-credentials)).
Settings that name no identity (`AWS_REGION`, `ARM_TENANT_ID`, `GOOGLE_CLOUD_PROJECT`) are fine. A **Bedrock** model
authenticates with `AWS_BEARER_TOKEN_BEDROCK`; AWS access keys in the agent job fail the run.

Terraform never runs in the agent job, so `terraform_plan` there reads a plan another job took rather than
running one. The plan is taken in an **approved credentials job** on the exact head commit of the pull request
the agent opened (the Action's `pull-requests` output; never a branch name), behind a GitHub environment with
required reviewers. `plan-preflight` first refuses a change that adds or changes a `data "external"` or `data "terraform_remote_state"`, or adds a provider source or a
module source, or that adds, removes or changes the `backend`, `cloud` or `encryption` block or a backend-config file
(state must not move to somewhere the author chose). It also refuses new file reads from outside the repository, new
provider settings that name a program or a credentials file, and changes to what an existing `data "external"` runs
(the [security model](docs/security-model.md) has the full list). It reads HCL and `.tf.json`, and only the files Terraform and OpenTofu load (not `.x`, `x~` or `#x#`; a `.tofu` file stands in for its `.tf` twin).
`plan-bundle` then plans every root and uploads one redacted bundle, and a verdict job with no cloud role and no
model (`plan-verdict`) judges it by rule and posts the result. **Pull requests in guarded modes stay drafts until
that verdict passes.** [`examples/remediate-advanced.yml`](examples/remediate-advanced.yml) is the whole shape; the
`drift-detect` example is the same split for [DriftDetect](examples/drift-detect.yml), which needs a plan
artifact and never plans live state.

## How ArkWarden compares

|                                              | Reports findings |   Fixes the code   |   Proves the fix   |      Opens a PR      | Auto-merges |
| -------------------------------------------- | :--------------: | :----------------: | :----------------: | :------------------: | :---------: |
| **Scanners** (Checkov, Trivy, tfsec, tflint) |        ✅        |         ❌         |         ❌         |          ❌          |      —      |
| **Plan orchestrators** (Atlantis, Digger)    |        ❌        |         ❌         |         ❌         |  comments on yours   |     ❌      |
| **Dependency bots** (Dependabot, Renovate)   |    ✅ (deps)     | ✅ (version bumps) |         ❌         |          ✅          |  optional   |
| **Auto-fix AI bots**                         |     partial      |         ✅         |       rarely       |          ✅          |    often    |
| **ArkWarden**                                |        ✅        |         ✅         | ✅ (✗ → ✓ re-scan) | ✅ (one per concern) |  **never**  |

## What leaves the runner

ArkWarden Cloud never receives your source tree. If you connect it, it receives the results of each run,
including findings with short code snippets. With managed models, the code a run reads passes through
ArkWarden's proxy to the model service (see the [security page](https://arkwarden.io/security)). Here is what
leaves the runner, by configuration:

| Configuration | What is sent, and where |
| --- | --- |
| **You set a model key** (for example `ANTHROPIC_API_KEY`) | The Terraform the agent reads, the scanner findings and the prompts go to that model provider, and to nowhere else. |
| **You set no model key**, on a public repository that is not connected to ArkWarden Cloud | The run uses `opencode/big-pickle`, a free model hosted by OpenCode. **Your Terraform is sent to that service.** If you pinned a `model`, the log says `fell back from … to opencode/big-pickle — no provider key present in runner env`. If you pinned none, as in the quickstart, it says `model: opencode/big-pickle (auto-selected — preferred curated match)`. A warning line says so either way. The free model is meant for public repositories: OpenCode says data sent to Big Pickle during its free period [may be used to improve the model](https://opencode.ai/docs/console/models/). |
| **You set no model key**, on a private repository (or one whose visibility cannot be read) or one connected to ArkWarden Cloud | The free model is **not used** unless you set `allow_free_model: true` on the step. A Terraform pull-request review then runs without a model (the scanners' findings only, with a note saying so), and any other run fails with the three ways out: set a model key, use the managed models, or set `allow_free_model: true`. Naming a free model, `opencode/big-pickle` included, needs the same opt-in. |
| **You use the GitHub App path** (no `GH_TOKEN`) | A GitHub OIDC token is sent to `arkwarden.io` to get an installation token. |
| **You connect ArkWarden Cloud** (`api_token`, or the App path) | The run reports its results to Cloud. A Cloud account on a plan with managed models can route a run with no key to that managed service instead of the free model. Managed runs use Claude Opus or Sonnet; Business and Enterprise organisations can also set `model` to `openai/gpt-6.3-astra`, `openai/gpt-6.2-sol`, `openai/gpt-6.1-terra`, `google/gemini-4-carbon`, `google/gemini-4-argon`, `google/gemini-4-hydrogen`, `google/gemini-4-neon` or `google/gemini-4-neon-fast`, which are served only through the managed proxy, in the organisation's inference zone. See [Managed models](docs/models.md). |
| **Every run** | At the start, the Action runs `npx --yes --package=@arkwarden/refactor@<its own exact version>`, which downloads that package and its dependencies from `registry.npmjs.org`. The agent CLI (OpenCode or Claude Code) is then downloaded from the registry as a tarball and checked against the digest the registry published; it fails closed if there is none. A self-hosted runner needs access to npm, or a mirror set through `npm_config_registry` (and `NPM_REGISTRY` for the agent CLI). |

To keep model calls on your own network, point `model` at a self-hosted OpenAI-compatible endpoint (the run still
needs GitHub and npm or a mirror):
see [`examples/workflows/arkwarden-self-hosted-runner.yml`](examples/workflows/arkwarden-self-hosted-runner.yml).

## Cost and limits

A run stops when it reaches any of these limits, and is then reported as `INCOMPLETE`, never as clean.

| Input | Default | What it limits |
| --- | --- | --- |
| `max_run_cost_usd` | `200` (`0` disables) | Model spend for one run, in US dollars. |
| `max_run_tokens` | `10000000` (`0` disables) | Tokens one run may use. |
| `max_llm_calls` | no cap | Model calls one run may make. |
| `timeout` | `1h` | How long the run may take. |
| `max_prs` | `1` | PRs opened in one run. |
| `pr_concurrent_limit` | `10` (`0` disables) | Open ArkWarden pull requests (`remediate/*`, `remediate-refactor/*`, `arkwarden/*`) at any one time. |
| `pr_hourly_limit` | `0` (disabled) | PRs opened per hour. |

The default cost limit is a ceiling, not an estimate. ArkWarden does not publish a typical cost per run:
it depends on the size of your repository, the mode and the model. Start with `max_run_cost_usd: "5"`,
as in the quickstart, and read the spend on your model provider's usage page. Raise the limit if runs end
`INCOMPLETE`. `max_run_cost_usd`, `max_run_tokens` and `max_llm_calls` are read from the workflow only, so a
pull request cannot raise them from `.arkwarden.yml`.

## Modes

A run is one **mode**, the verb it performs. Pin it with the `mode:` input for a predictable CI run
(the Terraform CI modes ship an Action-owned prompt that a workflow can't override), or omit it to let
ArkWarden pick from the trigger. With neither a `mode:` nor a `prompt:`, the run fails with `This run
has no mode pinned and no task to run`. Full reference: **<https://arkwarden.io/docs/modes>**.

### Which mode?

If you only need findings and a PR gate, use [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan),
which runs no model. Within Refactor, if you are unsure, start with `assess`.
It is read-only, but it is deprecated: ArkWarden Scan, a separate product, replaces it. Nothing is removed
yet. `assess` keeps working and prints one deprecation warning per run, its `findings-*` outputs are unchanged, and it will not be
removed before a later minor release, announced in [`CHANGELOG.md`](CHANGELOG.md). The CLI's `akw assess`
follows the same path later.

| I want to… | Use `mode:` | Writes code? |
| --- | --- | --- |
| See my Terraform's security posture, read-only | `assess` | No |
| Block a PR that adds a new high or critical finding | `terraformcodereview` (or `assess` and the `findings-gate` output) | No. It commits only when someone comments `@arkwarden apply`. |
| Fix the most serious finding as a PR | `remediate` | Yes |
| Tidy or modularise code without changing what deploys | `refactor` | Yes |
| Fix findings and modularise in one PR | `remediateandrefactor` | Yes |
| Refresh stale fix PRs, close resolved ones | `refreshremediation` | Yes |
| Bump stale provider and module versions | `updatedependencies` | Yes |
| Replace deprecated resources | `modernizedeprecated` | Yes |
| Cut cost (`INFRACOST_API_KEY` optional) | `costoptimization` | Yes |
| Check against my own Rego policy | `policygate` | No |
| Check for drift from live state | `driftdetect` | No |
| Map findings to controls and emit OSCAL | `complianceaudit` | No |

`refactor` needs Terraform or OpenTofu on the runner; Trivy and Checkov are optional. It proves that
nothing changes with `terraform validate`, `terraform fmt` and a comparison of every resource, so it
needs no scan. With the scanners installed it also catches a finding the refactor introduces. With
neither installed the run states that their checks did not run, and `findings-gate` is `inconclusive`,
never a pass. Install both for `refactor_source: third-party`, so the module it adopts is scanned.

### All 12 modes

`mode:` is case-insensitive. An unknown value fails the run. An alias, where one is
listed, selects the same mode.

| Mode | Aliases | Commits? | What it does |
| --- | --- | :---: | --- |
| **Assess** (deprecated) | | ❌ | Read-only security and best-practice posture scan — the PR gate. |
| **TerraformCodeReview** | `TfReview`, `TerraformReview` | ❌ | Read-only `*.tf`-only review of a human PR (security, state-safety, version pins, module hygiene). The gate comes from a base-vs-head scan; proven fixes land via `@arkwarden apply`. [How it works](docs/terraform-code-review.md). |
| **PolicyGate** | | ❌ | Read-only OPA/conftest policy gate (PASS / FAIL / NOT VERIFIED). |
| **DriftDetect** | `Drift`, `DriftCheck` | ❌ | Read-only scheduled drift check — reports drift from a redacted `terraform show -json` plan a separate credentials job produced (it never plans live state; with no plan it reports NOT VERIFIED). |
| **ComplianceAudit** | `Compliance` | ❌ | Read-only controls audit mapped to `required_controls`. Emits OSCAL. |
| **Remediate** | | ✅ | Fixes the top finding group, one scoped PR, proven by a ✗ → ✓ re-scan. |
| **RefreshRemediation** | `Refresh` | ✅ | Re-derives stale fix PRs on the current base, closes resolved ones, and escalates red ones to a human. |
| **Refactor** | | ✅ | Behaviour-preserving modularise or normalise, proven `equivalent: true`. |
| **RemediateAndRefactor** | | ✅ | Fix and modularise in one PR with two separate proofs. |
| **UpdateDependencies** | `ModuleUpgrade` | ✅ | Bumps stale provider and module pins, proven by equivalence or a reviewed plan. |
| **ModernizeDeprecated** | `Modernize` | ✅ | Migrates deprecated patterns, one class per PR, proven by a reviewed plan. |
| **CostOptimization** | `CostOptimisation` | ✅ | Rightsizing PRs quantified by the built-in [idle floor](docs/cost-analysis.md), plus the infracost monthly delta when `INFRACOST_API_KEY` is set. |

Besides these, ArkWarden selects general verbs from the trigger when no mode is pinned: **Build**,
**Review**, **IncrementalReview**, **AddressReviews**, **Fix**, **Plan**, **SummarizePr**,
**ResolveConflicts** and **Task**. ArkWarden **never auto-merges** — every PR is left for human review.

The branch a mode opens depends on the mode: `remediate/<id>` for Remediate, `arkwarden/refactor-<slug>`
for Refactor, `arkwarden/modernize-<pattern>` for ModernizeDeprecated, `arkwarden/update-deps-<slug>` for
UpdateDependencies and `arkwarden/cost-<slug>` for CostOptimization. If you protect branches by name,
cover each prefix you use.

### Review PRs and `@arkwarden apply`

`TerraformCodeReview` reviews a human PR and posts a verdict. When a PR has fixes the review proved by
re-scan, someone with push access can comment `@arkwarden apply` on the PR to commit them as one
commit, with no model call. It is refused on a fork PR, and for a fix proved on an earlier commit until
a new review has proved it again. The commit starts a new review like any push; with the default
`GITHUB_TOKEN`, GitHub may hold that run for approval or not start it. Setup:
[Terraform PR review](docs/terraform-code-review.md) and
[`examples/terraform-code-review-apply.yml`](examples/terraform-code-review-apply.yml).

A review whose gate could not check everything says **Not verified** (`findings-gate` or
`policy-gate` is `inconclusive`). It blocks in the workflow ArkWarden Cloud hands out, which sets
`block_on_inconclusive: 'true'`. The Action's own default is `false`.

### Signed evidence

ArkWarden can write evidence files that record what a run found and proved, and sign them so an
auditor can verify them later. This is optional.

**Which runs write evidence.** The agent writes evidence through three tools:
`terraform_emit_evidence`, `terraform_emit_oscal` and `terraform_emit_vex`. `ComplianceAudit` always
writes the OSCAL file and writes the evidence bundle or the VEX file when the run calls for them.
`Refactor` and `ModernizeDeprecated` can also record the proof behind their change as an evidence bundle.

**Where the files land.** In the job's workspace, under `compliance/`:

| File | Content |
| --- | --- |
| `compliance/arkwarden-evidence.json` | The evidence bundle (posture, controls, proof). |
| `compliance/arkwarden-evidence.json.sig` | Its detached signature, only if you set `ARKWARDEN_SIGNING_KEY`. |
| `compliance/arkwarden-oscal.json` | The OSCAL assessment-results document. |
| `compliance/arkwarden-vex.cdx.json` | The CycloneDX VEX document. |

The workspace is deleted when the job ends. Keep the files with `actions/upload-artifact` (pin it to a
commit SHA like your other actions):

```yaml
      - uses: actions/upload-artifact@<sha> # pin to a release SHA
        if: always() && hashFiles('compliance/*') != ''
        with:
          name: arkwarden-evidence
          path: compliance/
```

**Install the verify command.** It ships in the `@arkwarden/refactor` npm package as `arkwarden-refactor`:

Install it from outside the repository: `npx` run inside one can pick up a package or `.npmrc` planted there.

```bash
npm install -g @arkwarden/refactor@0.2.25 # x-release-please-version
arkwarden-refactor verify-evidence --help
```

**Sign with a key you hold (works in every workflow).** Generate an Ed25519 keypair once, store the
private half as a repository or org secret, and pass it to the runs that write evidence:

```bash
# one-time: generate the keypair (private key never leaves your secret store)
openssl genpkey -algorithm ed25519 -out arkwarden-signing.pem
openssl pkey -in arkwarden-signing.pem -pubout -out arkwarden-signing.pub.pem   # publish this half
openssl pkey -pubin -in arkwarden-signing.pub.pem -outform DER | sha256sum   # its fingerprint: publish it too
base64 -w0 arkwarden-signing.pem   # → the ARKWARDEN_SIGNING_KEY secret value
```

```yaml
env:
  ARKWARDEN_SIGNING_KEY: ${{ secrets.ARKWARDEN_SIGNING_KEY }}
```

Each evidence file then gets a sibling `.sig`, and the public key and its fingerprint are embedded in the
file's `signature` field. Verify offline, with no network and no private key:

```bash
arkwarden-refactor verify-evidence compliance/arkwarden-evidence.json \
  compliance/arkwarden-evidence.json.sig arkwarden-signing.pub.pem \
  --fingerprint <sha256 of the public key, as published>
```

Exit code 0 means the signature is good. The fingerprint pin is required: without `--fingerprint` the
command exits 2 before reading anything. `--allow-unpinned` verifies against the supplied key as it is
and prints a warning, since a pass then proves only that whoever holds that key signed the file.
Without the secret nothing breaks: the files record `"signature": null`.

#### Keyless signing, kept by ArkWarden Cloud

With no key to manage, ArkWarden zips the evidence files with a checksum list, signs the list with this
workflow's one-time GitHub identity, and uploads the bundle to ArkWarden Cloud. The signature is
recorded in the public [Rekor][rekor] transparency log, so anyone can check that this repository's
workflow produced the files. **This writes your repository and workflow name into that public log**,
which is why it is opt-in.

**Which workflow shape can sign.** Keyless signing works only in a **single job** that has all of:

- `ARKWARDEN_KEYLESS_SIGNING: "true"` in the step's `env:`;
- `permissions: id-token: write` on that same job;
- `API_URL` set to your Cloud, and a Cloud **run token** (an org token is refused). The GitHub App
  path gives the job one;
- **no** `GH_TOKEN`, so the run takes the GitHub App path.

It **cannot** sign in the split-job form (an `identity` job hands a one-time `claim:` to a second
job). The second job redeems the claim and then drops its OIDC identity, so there is nothing left to
sign with: it logs `signed evidence not uploaded: signing needs this job's GitHub OIDC identity` and
uploads nothing. A job with `GH_TOKEN` set cannot sign for the same reason. If you need the split-job
form, sign with your own key instead.

What the bundle holds, for those who need the detail:

- a **flat directory** of the evidence files and a `manifest.json` (schema `arkwarden/evidence-manifest/v1`,
  kind `review`: the repository, the run id, the GitHub workflow run, the commit, and each file's
  role and size);
- **`SHA256SUMS`**, in `sha256sum` format, listing every file by name, `manifest.json` included;
- **`SHA256SUMS.sigstore.json`**, a Sigstore bundle holding a *message signature* over the exact bytes of
  `SHA256SUMS`, made with the workflow's short-lived certificate from [Fulcio][fulcio]. It is never a
  DSSE attestation: the Cloud refuses one.

Only a file that still holds what its tool wrote is signed. A file the agent edited afterwards is left
out and named in the log. The Cloud verifies the signature, the certificate's repository, commit and
workflow run, re-hashes what it stored against `SHA256SUMS`, and keeps the bundle for your plan's
retention period. A plan with no hosted evidence gets a notice, and any other refusal a warning: the
upload never fails the run. To check a downloaded bundle offline:

```bash
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity 'https://github.com/<owner>/<repo>/.github/workflows/<file>@refs/heads/<default-branch>' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS && sha256sum --check SHA256SUMS
```

Pin `--certificate-identity` to the workflow file on your default branch, as above, rather than a
repo-wide pattern: a pattern such as `^https://github.com/<owner>/<repo>/` also accepts a workflow on any
branch or pull request of the repository.

The signed URLs the Cloud answers are followed only to a storage host: the Cloud's own host,
`*.arkwarden.io` and `*.supabase.co` by default, or the comma-separated hosts (exact, or `.suffix` for
every subdomain) in `EVIDENCE_STORAGE_HOSTS` for a self-hosted Cloud. A run signs and uploads at most 50 MiB
of evidence and the upload gives up after five minutes.

[fulcio]: https://github.com/sigstore/fulcio
[rekor]: https://github.com/sigstore/rekor

#### Verifying ArkWarden itself

Evidence over trust applies to us too: don't take the release on faith, check it. Every version tag
publishes a signed inventory of what went into it, attached to the GitHub Release.

```bash
# 1. Download the SBOM and its detached signature from the release.
gh release download vX.Y.Z -p 'arkwarden.cdx.json*'

# 2. Verify the signature offline — no network, no trust in npm or GitHub,
#    using the public key shipped beside it.
#    The key comes from the release itself, so this proves the SBOM is intact and was signed by
#    whoever holds that key, not who that is: --allow-unpinned says so. Pin it with
#    --fingerprint <sha256> instead when you hold the fingerprint from somewhere you trust.
node -e "const s=require('./arkwarden.cdx.json.sig.json');require('node:fs').writeFileSync('pub.pem',s.public_key)"
arkwarden-refactor verify-evidence arkwarden.cdx.json arkwarden.cdx.json.sig pub.pem --allow-unpinned
```

`arkwarden.cdx.json` is a **CycloneDX 1.7 SBOM of the locked dependency tree** — generated from
`pnpm-lock.yaml` (what CI actually installed from), so it describes exactly what a release installs
rather than a re-resolution of it. If you need it for a CRA or procurement dossier, that file plus
the verification above is the artefact set.

> **What this does and does not prove.** The signature binds the inventory to bytes. It does not
> assert the dependencies are free of vulnerabilities — that's what the SBOM is *for*: feed it to
> your own scanner.

<!-- -->

> **Build provenance.** Every release carries SLSA build provenance: GitHub artifact attestations
> cover the bundled action files and the SBOM, and npm attaches a provenance statement to the
> published `@arkwarden/refactor` package. Verify the package with `npm audit signatures`, or check
> the attestations on the release. The Ed25519 signature above is the offline path: it needs no
> sigstore, no transparency log, and no trust in npm. npm **trusted publishing** (OIDC) is in force,
> so this repo holds no long-lived npm token.

## Troubleshooting and FAQ

[`docs/troubleshooting.md`](docs/troubleshooting.md) lists the log messages you are most likely to
see, with the cause and the fix for each, and a list of reasons a run opens no PR. It also answers
the common questions: what a run costs, what the limits are, and how ArkWarden behaves on Dependabot
and fork PRs.

## Documentation

The full guides live on the docs site, **<https://arkwarden.io/docs>**. The repo keeps the
machine-generated references next to the code.

| Doc                                              | What's in it                                                                                                                | Full guide                                 |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [Troubleshooting and FAQ](docs/troubleshooting.md) | Log messages with their cause and fix, why a run opens no PR, cost and limits, Dependabot and fork PRs                    | —                                          |
| [Action inputs & outputs](docs/action-inputs.md) | The complete `action.yml` reference (generated — never drifts)                                                              | —                                          |
| Modes                                            | Every run mode — what it does, whether it commits, and how it proves its change                                             | <https://arkwarden.io/docs/modes>          |
| [Terraform PR review](docs/terraform-code-review.md) | What the scanners decide, what the model writes, the gate, proven suggestions and `@arkwarden apply`                  | <https://arkwarden.io/docs/modes#terraform-code-review> |
| [Azure Pipelines](docs/azure-devops.md) | The read-only findings gate on Azure Repos pull requests: `akw assess --report-to azure-devops`, the status policy and the template. For findings alone, ArkWarden Scan has its own template. | — |
| [GitLab CI](docs/gitlab.md) | The read-only findings gate on GitLab.com merge requests: `akw assess --report-to gitlab`, the service account token and the template. For findings alone, ArkWarden Scan has its own template. | — |
| [After ArkWarden Import](docs/after-arkwarden-import.md) | Optional and **not in a release yet**: ArkWarden Import is a separate product, and if you use both, Refactor can open a tidy PR stacked on an Import PR | — |
| [Configuration](docs/configuration.md)           | Comment-scoped runs, scoping out findings, the plan gate & OIDC roles, BYOK, SARIF, repo config, scheduling, modules        | <https://arkwarden.io/docs/configuration>  |
| [Security model](docs/security-model.md)         | The code-level guardrails and the trust/data-privacy story (generated from `src/mcp/guardrails.ts`)                         | <https://arkwarden.io/docs/security-model> |
| [Native rules](docs/native-rules.md)             | The `source: arkwarden` findings no upstream scanner can produce, and the bands that decide each verdict                    | —                                          |
| [Policy authoring](docs/policy-authoring.md)     | Turning a written standard into reviewable Rego with `policy_author`, enforced by `policy_check`                            | —                                          |
| [MCP server (local)](docs/mcp.md)                | `arkwarden-refactor mcp` in your IDE + pairing with HashiCorp's terraform-mcp-server                                                 | <https://arkwarden.io/docs/mcp>            |
| ArkWarden MCP server                           | `npm install -g @arkwarden/mcp@<version>` outside the repo, then run `arkwarden-mcp`: Cloud findings and evidence in your IDE | <https://arkwarden.io/docs/mcp-cloud>      |
| [Tools](docs/tools.md)                           | Every MCP tool the agent uses, and the CLI binaries they shell out to                                                       | <https://arkwarden.io/docs/tools>          |
| [Supported models](docs/models.md)               | The model catalog and how selection works (generated)                                                                       | —                                          |

## Support

- **Getting started / usage** — this README, [Troubleshooting](docs/troubleshooting.md), the [docs](https://arkwarden.io/docs), and the [`examples/`](examples/) workflows.
- **Bug reports & feature requests** — open a [GitHub issue](https://github.com/arkwarden-io/arkwarden-refactor/issues). Include the run log with secrets removed, the `mode`, and the Action version you pinned.
- **Security vulnerabilities** — **don't** use a public issue; see [Security](#security) below.

## Contributing

Contributions are welcome. ArkWarden standardises on **Node 24** and **pnpm 11**:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

All contributions are accepted under the [Contributor License Agreement](CLA.md) (enforced by the CLA
Assistant on your first PR). Releases are cut automatically from
[Conventional Commits](https://www.conventionalcommits.org) prefixes, so the prefix on your PR title
decides both the changelog section and the version bump. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for the full development, commit, and action-pinning conventions.

## Versioning and pinning

Reference the action at a **tag**, never at `@main`. `main` is the development branch: it moves with every merge, is not release-gated, and can contain changes that were never published.

```yaml
- uses: arkwarden-io/arkwarden-refactor@v0.2.25 # x-release-please-version
```

Every release adds an exact tag, and the examples here name the newest one: each release updates them.
A release also moves two float tags, `v0` and `v0.2`. You can also pin a commit SHA:

| Pin        | Example                | Picks up                          | Use when                                        |
| ---------- | ---------------------- | --------------------------------- | ----------------------------------------------- |
| Exact      | `@v0.2.6`              | nothing until you change it       | **Default.** Dependabot or Renovate proposes each update for you to review. |
| Commit SHA | `@a1b2c3d… # v0.2.6`   | nothing, and the code cannot change | Strictest supply-chain policy.                |
| Minor      | `@v0.2`                | patches, without your review      | You accept new code in this job on its next run. |
| Major      | `@v0`                  | every 0.x release, without your review | Not before 1.0: a breaking change bumps the minor, so `@v0` can break you. |

A float tag runs new code beside your model key and your repository token as soon as the tag moves, so
we do not recommend one.

```yaml
- uses: arkwarden-io/arkwarden-refactor@a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0 # v0.2.6
```

Dependabot and Renovate both understand this form and will raise a PR that rewrites the SHA and the
comment together — so a SHA pin costs you nothing in upkeep but does mean you receive fixes only when
you merge that PR.

**Documentation on `main` can run ahead of the latest release.** An input that is not in a release yet is
ignored, and GitHub warns `Unexpected input(s)`. [`CHANGELOG.md`](CHANGELOG.md) lists what each release
contains. Read it before you move to a new minor version.

Every release is published to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers)
and ships a signed CycloneDX SBOM as a release asset. See [`SECURITY.md`](SECURITY.md) for verification
steps and the supported-version window.

## Security

ArkWarden runs AI coding agents with write access to repositories and CI secrets, and is positioned for
security- and compliance-sensitive use. **Please don't open public issues for vulnerabilities** — report
them privately via [GitHub Security Advisories](https://github.com/arkwarden-io/arkwarden-refactor/security/advisories/new).
See [`SECURITY.md`](SECURITY.md) for scope, supported versions, and response targets.

## Licence

ArkWarden is licensed under the **GNU Affero General Public License v3.0 only** (AGPL-3.0-only).

A commercial licence is also available for organisations that cannot use ArkWarden under the AGPL, for example to embed it in a closed-source product or to run a modified version as a service without publishing the changes. Contact [contact@arkwarden.io](mailto:contact@arkwarden.io).

## Trade marks

ArkWarden™ is a trade mark of ArkWarden Ltd. Terraform is a trademark of HashiCorp, Inc. Azure is a trademark of Microsoft Corporation. GitHub is a trademark of GitHub, Inc. GitLab is a trademark of GitLab Inc. Other names are trademarks of their owners. ArkWarden is not affiliated with, endorsed by or sponsored by any of them; their names are used only to say what the software works with.
