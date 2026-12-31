<!-- markdownlint-disable MD013 -->

# How the Terraform PR review works

`mode: terraformcodereview` reviews the Terraform in a human pull request and submits one GitHub review
per push. Two different things decide what that review says, and it matters which is which:

- **The scanners decide what is found and whether the PR passes.** That part is deterministic.
- **The model explains what was found and adds what scanners cannot see.** That part is not, and it
  never moves the gate.

Everything the model writes goes through deterministic checks before it is posted.

## 1. The scan delta — deterministic, no model

Before the model starts, the Action checks out the PR's **base** and **head** and runs the same
scanners over both:

| Scanner | What it contributes |
| --- | --- |
| `terraform fmt` | formatting drift |
| `terraform validate` | configuration that would not validate |
| `tflint` | provider-aware lint rules — off by default (MPL-2.0); add `+tflint` to `tools_enabled` to run it |
| `trivy` | cloud misconfiguration |
| `checkov` | cloud misconfiguration, mapped to compliance controls. Open-source checkov reports no severity, so each check carries the Action's own rating: trivy's for the same misconfiguration where one exists, otherwise by what the check guards (public exposure and broad access high, a missing log medium, tags low). A severity checkov does report, with a Prisma Cloud key, is kept |
| native rules (`source: arkwarden`) | checks no upstream scanner makes — see [native rules](native-rules.md) |
| `betterleaks` (opt-in) | secrets the PR's commits add, in any file — see [Secrets](#secrets) |

A scanner that is not installed on the runner is **skipped and reported as not run**, never treated as
clean. The Action does not install scanners itself: the [example workflow](../examples/terraform-code-review.yml)
installs Terraform, trivy and checkov, and with none of them there is no delta to review.

### Variable files

trivy and checkov evaluate variables, so a value set in a `.tfvars` file — an open CIDR, a public
flag — is a finding only when the scan loads that file, for the root module that uses it. Each root
is scanned with the files Terraform loads by itself (`terraform.tfvars`, `*.auto.tfvars`), then once
more with each other variable file that belongs to it, so a misconfiguration in any environment's
values is found. A finding that only one file's values produce names that file.

A variable file Terraform does not load by itself — `prod.tfvars` beside the root,
`envs/prod/vars/prod.tfvars`, `config/staging.tfvars` — is passed with `-var-file` in CI, so the
Action matches it to the root that declares its variables: the root it lives under first, then the
root whose path shares its name (`config/staging.tfvars` → `envs/staging`). A file that fits several
roots, such as one shared by every environment, is not guessed at: the log names it, and `var_files`
names its root.

```yaml
# .arkwarden.yml — read from the base branch on a pull request
var_files:
  - envs/prod=config/shared.tfvars
  - envs/staging=config/shared.tfvars
```

### Secrets

With `tools_enabled: +betterleaks` and [betterleaks](https://github.com/betterleaks/betterleaks) v2 on
the runner, the review also scans the lines the PR's commits add for credentials, in every file the PR
changes, Terraform or not. Each one is an introduced finding, rated critical, so it fails the gate (one
betterleaks itself rates low-confidence is medium). A secret added and then deleted in a later commit is
still reported: it stays in the branch history. A match on a line that is nothing but one assignment
of a secret store's name (a Secrets Manager or SSM ARN, a GCP Secret Manager name, a Key Vault secret
URI or an SSM parameter path), read as the commit that added it, is not reported: pointing at a secret
store is the remedy. The report does not say where on the line the match is, so a line with anything
else on it, a second value or a comment included, is reported.

Nothing leaves the runner: betterleaks can check a found credential against its provider, and the Action
switches that off explicitly. The report is redacted, so the value never reaches a log, a file or a
comment, and the reviewer is told never to quote it. The [example workflow](../examples/terraform-code-review.yml)
has the install step, checksum-verified, commented out. betterleaks v1 is not supported: v2 changed the
report format.

Only files under the scanned directory are reported: with `cwd` set below the repository root, a secret
added outside it is missed.

The scan reads every commit from the fork point to the head. Lines added only in a merge commit, for
example while resolving a conflict with the base branch, are not read. A shallow checkout such as the
example's `fetch-depth: 2` is enough, on a private repository too: before the scan, the Action fetches
the missing commits with the run's GitHub token (`contents: read` is enough). git gets the token over
`GIT_ASKPASS`; it is not written to `.git/config` or put on a command line. If the commits cannot be
fetched, the secrets are not scanned, the gate is `inconclusive` and the job log says what to do:
`fetch-depth: 0` on `actions/checkout` needs no further fetch.

A pull request that changes no Terraform and no scanner setting gets this scan alone: no Terraform tool
runs and no model is called. The findings, annotations, job summary and gate are reported as on any other
pull request, and no review is posted. If betterleaks is missing or fails, or the scanned directory holds
no Terraform configuration, the gate is `inconclusive`, never `pass`. A draft is not scanned until it is
marked ready for review.

### What is scanned

Both scans cover only the root modules the PR can reach. A root is reached when a changed file is in
its directory or one of its local modules (or beneath them), is one of its variable files, or is a
file its configuration reads by name, such as a policy loaded with `file()`. A root the PR cannot
reach has the same findings on both sides, so leaving it out changes no count the review reports and
not the gate — only the time. A change to a scanner's settings (`.checkov.yaml`, `.trivyignore`,
`.tflint.hcl`, `.arkwarden.yml`) scans every root, also when the PR changes no Terraform. The base and the head are scanned at the same
time.

The two scans are matched by **rule, module directory and resource address, never by line
number**, so moving code around does not create or hide a finding. A finding outside a resource is
matched on its block (`provider "aws"`, `variable "region"`, `terraform`), so moving those blocks to
`providers.tf` or `variables.tf` is not new either. `moved {}` blocks are followed, including moves
into and out of a local module. Terraform in JSON syntax (`*.tf.json`) is judged like any other.
Every finding lands in one bucket:

| Bucket | Meaning | In the review |
| --- | --- | --- |
| **introduced** | on the head, not on the base: the PR added it | must be commented on or dismissed |
| **resolved** | on the base, not on the head: the PR fixed it | counted in the summary |
| **unchanged** | on both | counted (in the roots the PR reaches), never commented on |

A resource renamed, or moved into a module, without a `moved {}` block has a new address, so its
findings look introduced. The Action marks those *possibly pre-existing* and pairs each with the
resource that vanished. The verdict names every such rename once — old address, new address, how
many findings ride on it — and says that without a `moved` block `terraform apply` destroys the old
resource and creates the new one, whether or not the gate fails. Those findings still count toward
the gate until the `moved` block lands, at which point they match their base.

### The gate

`findings-gate` is computed from the **introduced** findings only, with the same rule as the baseline
gate: `fail` when an introduced finding is high or critical, or maps to a control in
`required_controls`. A PR is never failed for a finding it did not add. The same tree, configuration
and scanner versions always give the same gate. The model cannot change it: dismissing a finding in
the review does not remove it from the gate.

The workflow's last step turns the gate into the job's status, and that check can be made required
in branch protection. Only `pass` passes: `fail` and `inconclusive` both fail the step. On a fork
pull request Terraform cannot run, so the gate is always `inconclusive` and the step fails with
"not checked — the gate did not pass (a fork pull request cannot run terraform, or the scan did not finish). Re-run from a trusted branch or have a maintainer override.". A
required check therefore never goes green on a PR that was not checked. The workflow has no `paths:` filter on purpose. A required check that never
runs holds a PR forever, so a PR that changes no scanner setting and nothing the configuration reads
is skipped in seconds and passes. With betterleaks enabled it still gets the [secret scan](#secrets),
and a secret fails it.

When the gate could not check everything, the review says **Not verified**, not passed. That
blocks in the workflow ArkWarden Cloud hands out, which sets `block_on_inconclusive: 'true'`. The
Action's own default is `false`: in your own workflow, set the input or read the two gate outputs.

## 2. The review — the model

The model is given the diff and the introduced findings, each with an id. Then:

1. **Every introduced finding is commented on or dismissed.** A comment explains the concrete
   consequence in this configuration, not the rule's generic text. A dismissal needs a specific
   reason, for example that a named sibling resource already enforces the control, or that the
   resource is not instantiated (`count = 0`). The review tool refuses to submit while any
   introduced finding has neither. Several findings with one root cause, such as two scanners
   flagging the same open ingress rule, get one comment.
2. **Review judgements** cover what scanners cannot see:
   - a forced replace of a stateful resource, or a move with no `moved {}` block;
   - loosened provider or module constraints, or an unpinned module source;
   - a variable that lost its validation, or a sensitive output not marked `sensitive`;
   - configuration that would not pass `terraform validate`.

   Judgements are labelled *Review judgement*, need a written audit before they are posted, and
   **never affect the gate**.

The wording, the dismissals and the judgements can differ between two runs on the same commit. The
counts and the gate cannot.

On a public repository, [`details`](configuration.md#what-a-run-shows-of-its-findings-details)
decides which findings the review names. Not covered: what the agent writes itself, in the review
body, its progress comment and its summary, is its own text and is not filtered. `details: counts`
stops the inline comments.

## 3. Deterministic checks around the model

| What | How |
| --- | --- |
| **Where a comment came from** | The Action adds a scanner-backed comment's source line itself — scanner, rule, its severity, whether it fails the gate, and the mapped controls. The model cannot mislabel a judgement as a scanner finding, or the reverse. |
| **Two severities, one gate** | The marker a comment opens with (🚨 ⚠️ ℹ️) is the reviewer's reading of the risk *in this configuration* — an unencrypted volume with no data on it can be ℹ️. The gate counts the **scanner's** severity (and `required_controls`), so the source line says `fails the gate` or `below the gate`, and says so explicitly when the two disagree. |
| **The verdict** | The Action writes the top of the review from the scan: **❌ Blocks merge** or **✅ Passes the gate**, why, and what to do next. It cannot disagree with the check. |
| **Proven suggestions** | Each suggested fix is applied to a scratch copy of the head, then run through `terraform fmt`, `validate` and every scanner. It becomes a committable `suggestion` block, badged **Proven by re-scan**, only when the finding is gone and nothing new appeared. Otherwise it is shown as plain code marked **Unproven**. A judgement's suggestion is always unproven. A proof holds for the commit it was made on: after a push, the next review re-proves every open proven suggestion at its thread's current lines and replies **Still proven by re-scan on `<commit>`**; one that no longer holds gets no reply. |
| **Withheld comments** | A comment that fails its audit, cites a resource the file does not declare, or restates a thread already open on the PR is withheld instead of posted. |
| **Comment limit** | One review posts at most `review_comment_limit` inline comments (default 25; `0` for no limit). Past it, the comments on the most severe findings stay inline — a scanner-backed comment ranks by its finding's scanner severity, a judgement by its 🚨/⚠️/ℹ️ marker — with a proven fix ahead of an equal one without. The others are listed in full in the review body, each collapsed under its `file:line`, suggestion and proof included; only past the body size GitHub allows is the remainder cut to place and first line, and past that to a count, and the review says so. A folded finding keeps its hidden marker at every step. A folded finding opens no thread, so the Action itself refuses a later approval while the PR still introduces it, unless that review dismisses it with a reason. The gate is unaffected. The setting is read from the base branch, so a PR cannot lower it for itself. |
| **Fixed findings** | On a later push the Action re-scans. It replies to and resolves the thread of every scanner finding the PR no longer introduces, before the model runs. The model resolves judgement threads the new code plainly addresses. A thread a human opened is never resolved. |
| **One review per commit** | A push reviews only the new commits. When the head commit already has a review — a PR closed and reopened, a re-run — no model runs: the Action re-checks the gate and says where the review is. |

### The diagram

Set `diagram: "true"` to add a collapsible diagram to the review comment: the resources the pull
request changes, the resources they refer to or that refer to them, and a mark by severity on each
resource that has an introduced finding. It is off by default.

- **When it is drawn.** Only when the checked-out repository has an ArkWarden Import graph at
  `_reports/evidence/graph.json`, the one an ArkWarden Import run that signs its evidence commits. The
  changed resources are the ones the diff adds or removes and the ones the introduced findings sit in,
  matched to the graph by address. A graph written with hashed or dropped addresses cannot be matched,
  so it gets no diagram.
- **When it is not.** With no graph there is no diagram, and nothing in the log. If anything else goes
  wrong (the graph is not valid, the download fails, the diagram is refused) the log says
  so once and the review is posted without it; the review never fails because of the diagram.
- **The graph is untrusted.** It is read as data from `_reports/evidence/graph.json`, in the form
  ArkWarden Import writes it, and the signature of the evidence it belongs to is not checked: whoever can
  change that file in the pull request can change what is drawn. Treat the diagram as a picture, not
  as evidence.
- **The renderer.** With `diagram: "true"` the action downloads one pinned file itself, in the action
  process before the model runs, and keeps it in memory. The URL and sha256 are pinned in the action;
  the hash is checked when the file is downloaded, and the checked bytes are handed to each run on its
  standard input, so no file is written that anything else could replace. The file is run only as a
  separate `node` process, never loaded into the action, in the same sandbox as Terraform (its own
  namespaces and seals, no credentials) with no network and a 30-second limit, so a large graph in the
  pull request cannot stall the review. Where a runner cannot give that sandbox, the diagram is left out.
  With `diagram` off, nothing is downloaded. A failed or slow download (it is given 15 seconds) or a hash
  that does not match is one warning in the log, and the review is posted without a diagram. There is
  no workflow step to add.
- **Limits.** The graph is read as data from the pull request's head: it must be a regular file inside
  the checkout, no larger than 8 MiB. A diagram of more than 45,000 characters, one with a code fence
  in it, or one that would not leave the review body room for its footer is not added.

## 4. `@arkwarden apply` — deterministic, no model

When the review has proven suggestions, a comment on the PR whose own line reads

```text
@arkwarden apply
```

commits all of them to the PR's branch as **one commit**. No model runs and the PR's code is never
checked out or executed: each file is read and written through the GitHub API. Then the threads of
the applied suggestions are replied to and resolved. A suggestion proved on an earlier commit is
applied only once a review has re-proved it on the current one, at the lines that re-proof names.

It is refused, with a reply saying why:

- the commenter cannot push to the repository (checked through the API, not only through the
  workflow's `if:`);
- the PR comes from a fork, whose branch is not the repository's to write — use GitHub's *Commit
  suggestion* there;
- the PR's branch is the repository's default branch and the run does not set `push: enabled` — use
  *Commit suggestion*, which commits as you (a protected branch may refuse it);
- a suggestion's proof is from an earlier commit and no review has re-proved it on this one;
- new commits land while the command runs: the branch only moves if it still points at the commit
  the command read.

The fix commit starts a new review like any push. With the default `GITHUB_TOKEN`, GitHub may hold
that run for approval in the Actions tab, or not start it at all. With the ArkWarden GitHub App the
review re-runs as usual. Set up the command with
[`terraform-code-review-apply.yml`](../examples/terraform-code-review-apply.yml).

## Run time

Most of a review's time goes to the scans and to the model. The scans cover only the roots the PR
reaches, base and head together, and a suggestion is re-scanned only in the roots its file reaches.
The example workflow caches checkov's install, so it is not fetched again on every push. Terraform's
providers are not cached between runs: `init` runs in the sandbox, which has a plugin cache of its own for
the run (shared by its roots) and does not use the runner's, so each run downloads them through the egress
proxy (see [the security model](security-model.md)). On a large PR the model stages its
comments and dismissals in batches before it submits the review, so one oversized call cannot cost
the whole review.

## Drafts, forks and non-Terraform PRs

| PR | What happens |
| --- | --- |
| Draft | Skipped until marked ready for review. |
| From a fork | Its token is read-only and its secrets are withheld. The scan delta is published as annotations and a job summary, with no model call. They name the findings the pull request introduced; `details: counts` counts them instead. |
| Changes no Terraform, no scanner setting and nothing the configuration may read | Skipped. The gate reports `pass` and `findings-new-count` is `0`. With `betterleaks` enabled, the [secret scan](#secrets) runs first, with no model call, and decides the gate. |
| Changes no Terraform, but a file in or under a directory that holds Terraform (other than Markdown, `LICENSE` or `NOTICE`), or a file the configuration names | Scanned without a model. The gate reports what the scan found. A change that reaches no root module has the whole tree scanned, so findings that were there before do not count against it. |
| Changes a `.tofu.json` file | The scanners do not judge that form yet, so a gate that would pass is `inconclusive`. It is also `inconclusive` when the tree holds such a file and the scan finds nothing else to read. |

## Permissions

| Workflow | Needs |
| --- | --- |
| Review | `pull-requests: write` to submit the review. `contents: write` too if the Action should resolve the threads of fixed findings: GitHub requires it for resolving threads with `GITHUB_TOKEN`. Without it those threads stay open, and the review's verdict says how many. The ArkWarden App token of a review is always read-only on code, so with it they stay open. |
| Apply | `contents: write` for the fix commit, `pull-requests: write` to resolve the applied threads. |

A review is posted as a comment: the findings gate (the check) carries the decision. To let it submit a binding verdict instead (APPROVE, or REQUEST_CHANGES), set `pr_approve: "true"` in the workflow. It is read only from the workflow file, never from `.arkwarden.yml` or the Cloud, and a run steered by someone below write access never approves. An approval also needs both gates to have passed on the commit the review covers: a failed or Not verified policy gate, or a commit pushed after the run started, leaves a comment. So does a checkout that is not that commit (or its merge commit), or one with changed Terraform or Rego files. The verdict is also judged on the pull request itself when it is submitted: on a pull request from a fork, or by an author who is not an owner, member or collaborator, or in a run bound to no pull request (`workflow_dispatch`, a schedule, the CLI), it is posted as a comment; on any pull request other than the one the run is bound to, it is refused.

## Outputs

| Output | On a review run |
| --- | --- |
| `findings-new-count` | the number of introduced findings |
| `findings-gate` | `pass` / `fail` / `inconclusive`, judged on introduced findings only; `inconclusive` when a scanner did not run, or the base and head ran different scanners |
| `findings-sarif-path` | SARIF for the head scan, over the roots the PR reaches |

The full list is in [action inputs & outputs](action-inputs.md).
