# Troubleshooting and FAQ

Start with the run log of the ArkWarden step and its job summary. The messages below are quoted from them. If your problem
is not here, open a [GitHub issue](https://github.com/arkwarden-io/arkwarden-refactor/issues) and
include the log with secrets removed, the `mode`, and the Action version you pinned.

## Troubleshooting

| What you see | Cause | Fix |
| --- | --- | --- |
| ``missing `permissions: id-token: write` on the ArkWarden workflow job`` | The step has no `GH_TOKEN` and the job cannot get an OIDC token. ArkWarden reads `GH_TOKEN` only; a `GITHUB_TOKEN` entry in `env:` is not used. | Add `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}` to the step's `env:`. Or install the ArkWarden GitHub App and add `id-token: write` to the job. |
| `checks_note: commit statuses were not read: the token lacks statuses: read` (on a remediation PR in the self-heal sweep), or `» the GitHub App installation does not grant statuses: read` | The CI read looks at check runs and at commit statuses, which Terraform Cloud, Atlantis, Spacelift and Azure Pipelines post instead of check runs. The token has no `statuses: read`, so a red status from those is not reflected in `checks_state`. | Add `statuses: read` to the workflow's `permissions:` (job-token runs), or grant the ArkWarden GitHub App the read-only `Commit statuses` permission. |
| `This run has no mode pinned and no task to run.` | Neither `mode:` nor `prompt:` is set. | Set `mode:`. See [Which mode?](../README.md#which-mode). |
| `» fell back from <model> to opencode/big-pickle — no provider key present in runner env` (with no `model` pinned, the log says `» model: opencode/big-pickle (auto-selected — preferred curated match)` instead) | No model key reached the step. The secret is missing or empty, or the step's `env:` does not pass it. A workflow started by Dependabot or from a fork also sees empty secrets. **The run used a free hosted model, so your Terraform was sent to it.** | Add the provider secret and pass it in the step's `env:`. See [What leaves the runner](../README.md#what-leaves-the-runner). |
| `The free hosted model is not used here: …` | No model key reached the step, and the repository is private (or its visibility could not be read) or connected to ArkWarden Cloud, where the free hosted model is opt-in, whether the run fell back to it or named it. Nothing was sent to it. A Terraform review ran without a model instead, with a note saying so. | Add the provider secret and pass it in the step's `env:`, use the managed models, or set `allow_free_model: true` on the step. See [What leaves the runner](../README.md#what-leaves-the-runner). |
| `This model is not available in your organisation's inference zone.` (code `model_not_in_zone`) | The run has no key of its own and named a managed model (a GPT-6.x or Gemini 4 model, on the Business or Enterprise plan) that the organisation's inference zone does not serve. An Admin sets the zone in ArkWarden Cloud (EU, US, Australia or Japan). The run stopped before any model call and was not moved to another model or zone. | Set `model` to one the zone serves, or ask an Admin to change the zone. See [Managed models](models.md). |
| `This repository has too many managed-model runs waiting to start.` (code `prepaid_repo_limit`) | The organisation pays from a prepaid balance, and this repository already has 3 managed-model tokens with nothing charged against them yet. The run asked again, then stopped before any model call and was not moved to the free model. | Wait for one of those runs to make a model call or to finish, then run again, or set your own model key. A `concurrency:` group stops runs starting all at once. |
| `model "<model>" is not available to your <Provider> key.` | The key is valid but cannot use the model you named, or the name is mistyped. | Set `model` to one of the slugs the message lists. |
| `No credential reached the model provider.` | The run ended up on a provider you have no key for. | Add a key for that provider, or set `model` to one you have a key for. Nothing was billed. |
| `invalid max_run_cost_usd: "$5" is not a number this limit can read.` | A limit is not a plain number. | Write `"5"`, with no currency sign. The same applies to the other limit inputs. |
| The run succeeded but opened no PR | See [Why no PR was opened](#why-no-pr-was-opened). | |
| `GitHub Actions is not permitted to create or approve pull requests.` (GitHub's message) | The repository or organisation setting is off. | **Settings → Actions → General → Workflow permissions →** tick **Allow GitHub Actions to create and approve pull requests**. An organisation owner may need to allow it at org level first. |
| The PR opened, but your own CI never ran on it | GitHub does not start workflows for events made with `GITHUB_TOKEN`. | Close and reopen the PR, or put a personal access token or GitHub App token in `GH_TOKEN`. |
| ``Unexpected input(s) 'import_branch', valid inputs are …`` | The docs describe an input that is not in the release you pinned. `import_branch`, `import_pr` and `import_stage` are not in a release yet. | Remove the input, or wait for the release that has it. See [Versioning](../README.md#versioning-and-pinning). |
| `findings-gate` is `inconclusive`, or your gate step fails with `not checked — the gate did not pass (a fork pull request cannot run terraform, or the scan did not finish). Re-run from a trusted branch or have a maintainer override.` (that line is printed by the gate step of the [example workflows](../examples/terraform-code-review.yml), not by the Action) | A scanner is missing, `terraform init` failed, the PR is from a fork, or the scan did not finish. `inconclusive` is never a pass. | Install the scanners in the workflow. For forks see [Fork pull requests](#fork-pull-requests). By default the Action only sets the `findings-gate` output and leaves blocking to your workflow. Set `block_on_inconclusive: "true"` to make the step fail on `inconclusive`. |
| `» repo settings unavailable (…); using defaults — Cloud policy … is NOT applied for this run`, with a warning above it that starts ``ArkWarden Cloud rejected this run (HTTP 401) and NO GitHub Actions OIDC token was available`` or ``ArkWarden Cloud rejected this run's GitHub OIDC identity (HTTP 401)`` | Cloud is configured (`API_URL` is set) but the run did not authenticate to it. | If you do not use Cloud, unset `API_URL`. If you do, add `api_token`, or add `id-token: write` to the job. If the OIDC token was sent and rejected, check that the ArkWarden GitHub App is installed on the repository's owner. The run still completes. |
| `write_permissions_not_allowed_for_event` | A single job with `id-token: write` (no `claim:`) on a `pull_request`, `issue_comment` or other event anyone can start: Cloud will not mint an installation token with `contents: write` there. | Use the split-job form (an `identity` job and a job passed `api_token: claim:<id>`, see `examples/terraform-code-review-cloud.yml`), or set `GH_TOKEN` to your own token. |
| `write_permissions_not_allowed_for_ref` | A single job with `id-token: write` (no `claim:`) on a branch other than the default branch: Cloud only gives a token with `contents: write` to a run on the default branch. | Use the split-job form (an `identity` job and a job passed `api_token: claim:<id>`, see `examples/terraform-code-review-cloud.yml`), or set `GH_TOKEN` to your own token. |
| `write_tokens_not_enabled` | A run that can write code used the ArkWarden App token, and write tokens are off for the repository (the default). | Ask an Admin to turn on "Allow write tokens" on the repository's page in ArkWarden Cloud. A read-only mode or `push: disabled` needs no write token. |
| `push: disabled cannot run without id-token: the job's GITHUB_TOKEN cannot be narrowed to read-only` | `push: disabled` with a job that redeemed a Cloud `claim:` and has no OIDC identity. | Set `GH_TOKEN` to a read-only token, or keep `id-token: write` on the job. |
| The run stops and is reported `INCOMPLETE` | It reached `max_run_cost_usd`, `max_run_tokens`, `max_llm_calls` or `timeout`. | Raise the limit, or narrow the scope with `scan_scope: diff` or a higher `severity_threshold`. See [Cost and limits](../README.md#cost-and-limits). |
| A model provider returns 429, or GitHub API rate limits | Too many parallel runs or subagents. | Add a `concurrency:` group so scheduled and manual runs queue. On the Claude Code harness the Action allows 4 parallel subagents; lower it with `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` in `env:`. Use `pr_hourly_limit` to slow PR creation. |
| The agent's shell does not run, and the summary says why | The sandbox needs `unshare --net`, `ip` and `setpriv`. Some self-hosted runners do not have them. | Install them on the runner, or see `shell_network` in [Configuration](configuration.md). |
| `signed evidence not uploaded: signing needs this job's GitHub OIDC identity (permissions: id-token: write), which this job does not hold` | Keyless signing is on, but this job has no OIDC identity. A job that redeemed a `claim:` token, or one with `GH_TOKEN` set, has none. | Use a single job with `id-token: write` and no `GH_TOKEN`, or sign with your own key. See [Signed evidence](../README.md#signed-evidence). |
| `the evidence this run emitted is not signed or uploaded: set ARKWARDEN_KEYLESS_SIGNING=true` | The run wrote evidence but keyless signing is off. | Nothing is wrong. Set the variable to sign, or ignore it. |
| `verify-evidence` exits 2: `refusing to verify without a pinned signer` | No `--fingerprint` was given. The signer pin is required. | Pass `--fingerprint <sha256>` with the key fingerprint the publisher gave you, or `--allow-unpinned` to accept the supplied key as it is (a warning says the signer was not checked). |
| `verify-evidence` fails | You passed the wrong public key, or the file was edited after signing. | Check you are using the public half of the key that signed it, and the unedited file next to its `.sig`. |

## Why no PR was opened

A run with `mode: remediate`, `refactor` or another writing mode can finish green with no PR. Check
these in order:

1. **Nothing to fix.** No finding is at or above `severity_threshold`, or `scan_scope: diff` found no
   changed Terraform.
2. **A scanner is missing.** The gate is `inconclusive` and nothing was acted on. Install terraform,
   Trivy and Checkov in the workflow. tflint also needs `tools_enabled: +tflint`. `refactor` needs only
   terraform, unless `refactor_source` is `third-party`.
3. **A PR limit was reached.** `max_prs` for this run, or `pr_concurrent_limit` (default 10 open ArkWarden
   PRs: `remediate/*`, `remediate-refactor/*` and the `arkwarden/refactor-*`, `update-deps-*`, `modernize-*`,
   `cost-*` and `generate-*` branches; a person's own `arkwarden/…` branch is not counted). More than 30
   open ArkWarden PRs against one base also stops Refactor, UpdateDependencies, ModernizeDeprecated and
   CostOptimization, because a new change cannot be compared with all of them. The job summary then says
   **No pull request was opened**, with the count and what to merge or close.
   Held-back groups are listed in the Remediation Dashboard issue, which needs `issues: write`.
4. **A guardrail refused the push.** The file is outside `allowed_paths` (only Terraform is edited, so
   Dockerfile or Kubernetes findings are reported but not fixed), it is in `protected_paths`, the fix
   would destroy or replace stateful data without `allow_replace`, it is a provider or module major
   bump without `allow_major_upgrade`, or it would inline a secret (a literal in a secret-named attribute
   such as `password`, `master_password`, `administrator_login_password`, `primary_access_key` or `sas_token`,
   in HCL or JSON). For UpdateDependencies, ModernizeDeprecated and CostOptimization the push also needs a
   passing `terraform_validate` of the exact tree, and, for the first two, a proof (an equivalence check, a
   reviewed plan of that tree, or `proposed_unproven`). A file whose only change is formatting is refused:
   restore it. The job log names the guardrail, for example `tool error: blocked by the formatting guardrail`.
   On a public repository it leaves out file names and findings: set `details: full`, or re-run the job with
   debug logging, to see the whole message.
5. **Pushing is off, or the branch is protected.** `push: disabled`, or branch protection rejected the
   push.
6. **Refactor found no proof.** Refactor opens a PR only when the equivalence check proves nothing
   changes. No proof, no PR.
7. **The repository forbids it.** See the `not permitted to create or approve pull requests` row above.
8. **RefreshRemediation closed it.** The fix was already resolved on the base branch, so the sweep closed
   the PR instead of updating it.

## The pull request opened as a draft

That is expected, not a failure. A PR that changes infrastructure opens as a draft until a `terraform plan`
of its exact commit has been reviewed, and the agent job cannot plan. The PR body opens with a note that says
so. Click **Ready for review** after you have read the diff and the validation, or add the plan and verdict
jobs from [`examples/remediate-advanced.yml`](../examples/remediate-advanced.yml) so `plan-verdict` takes it
out of draft.

## FAQ

### What does a run cost, and what stops it?

ArkWarden does not publish a typical cost per run. It depends on the size of the repository, the mode
and the model. A run stops at whichever limit it reaches first, and is then reported as `INCOMPLETE`:

| Input | Default |
| --- | --- |
| `max_run_cost_usd` | `200` (a ceiling, not an estimate; `0` disables it) |
| `max_run_tokens` | `10000000` (`0` disables it) |
| `max_llm_calls` | no cap |
| `timeout` | `1h` |
| `max_prs` | `1` |

For a first run, set `max_run_cost_usd: "5"` and check the spend on your model provider's usage page.
On the Claude Code harness the Action holds back part of the limit so a half-finished review can still
be posted. That share comes out of the limit, not on top of it. `max_run_cost_usd`, `max_run_tokens` and `max_llm_calls` are read from
the workflow only. A pull request cannot raise them.

### Does ArkWarden send my code anywhere?

Your Terraform goes to the model provider you configure. With no model key it goes to a free hosted
model instead. See [What leaves the runner](../README.md#what-leaves-the-runner).

### Can I run it without ArkWarden Cloud?

Yes. The quickstart needs no Cloud account. Cloud adds a dashboard and hosted evidence; results
otherwise stay in your CI (the PR, the job summary and SARIF).

### What about Dependabot pull requests?

GitHub gives a workflow that Dependabot starts a read-only `GITHUB_TOKEN`, and lets it read only
**Dependabot secrets**, not your Actions secrets. So `${{ secrets.ANTHROPIC_API_KEY }}` is empty,
and an ArkWarden review of a Dependabot PR has no model key. That is GitHub's rule, not ArkWarden's.
Choose one:

- Add the model key under **Settings → Secrets and variables → Dependabot** as well. The review then
  runs with your key, with a read-only token.
- Skip the review for Dependabot, for example with `if: github.actor != 'dependabot[bot]'` on the
  job. The findings gate (a required check) must then not depend on that job.

Do not leave it as is. A run with no key on a public repository falls back to the free hosted model and
sends the PR's Terraform to it (a private repository does not fall back unless you set
`allow_free_model: true`).

### Fork pull requests

`TerraformCodeReview` runs on the `pull_request` event. For a PR from a fork GitHub gives the run a
read-only token and withholds your secrets. ArkWarden then scans the changes without a model, shows
the findings as annotations and a job summary, and sets `findings-gate` to `inconclusive`. A required
check therefore never turns green on a PR nobody checked. A maintainer can re-run it from a trusted
branch.

ArkWarden does not read `pull_request_target` as a pull request event. Do not use it to run ArkWarden:
it runs your workflow with your secrets next to a fork's code. The modes that write Terraform
(`remediate`, `refactor` and the others) belong on `schedule`, `workflow_dispatch` or a comment from
someone with push access, not on pull requests from forks.

### Which languages can it fix?

It edits Terraform and OpenTofu only. Findings in other files (Dockerfiles, Kubernetes, CloudFormation)
can be assessed and reported, and are fixed by hand.

### Is there a way to see what a run would do before it writes anything?

Yes: run `mode: assess`, which is read-only (it is deprecated in favour of ArkWarden Scan, which replaces it from its first release; it still works for now). For a PR review use `mode: terraformcodereview`, which
never commits unless someone comments `@arkwarden apply`.
