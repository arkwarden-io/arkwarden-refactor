<!-- markdownlint-disable MD013 -->

# How the Terraform PR review works

`mode: terraformcodereview` reviews the Terraform in a human pull request and submits one GitHub review
per push. Two different things decide what that review says, and it matters which is which:

- **The scanners decide what is found and whether the PR passes.** That part is deterministic.
- **The model explains what was found and adds what scanners cannot see.** That part is not, and it
  never moves the gate.

Everything the model writes goes through deterministic checks before it is posted.

## 1. The scan delta — deterministic, no model

Before the model starts, the engine checks out the PR's **base** and **head** and runs the same
scanners over both:

| Scanner | What it contributes |
| --- | --- |
| `terraform fmt` | formatting drift |
| `terraform validate` | configuration that would not validate |
| `tflint` | provider-aware lint rules — off by default (MPL-2.0); add `+tflint` to `tools_enabled` to run it |
| `trivy` | cloud misconfiguration |
| `checkov` | cloud misconfiguration, mapped to compliance controls |
| native rules (`source: infraweaver`) | checks no upstream scanner makes — see [native rules](native-rules.md) |

A scanner that is not installed on the runner is **skipped and reported as not run**, never treated as
clean. The engine does not install scanners itself: the [example workflow](../examples/terraform-code-review.yml)
installs Terraform, trivy and checkov, and with none of them there is no delta to review.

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
| **unchanged** | on both | counted, never commented on |

A resource renamed, or moved into a module, without a `moved {}` block has a new address, so its
findings look introduced. The engine marks those *possibly pre-existing*, and the review says so
rather than calling the misconfiguration new.

### The gate

`findings-gate` is computed from the **introduced** findings only, with the same rule as the baseline
gate: `fail` when an introduced finding is high or critical, or maps to a control in
`required_controls`. A PR is never failed for a finding it did not add. The same tree, configuration
and scanner versions always give the same gate. The model cannot change it: dismissing a finding in
the review does not remove it from the gate.

The workflow's last step turns the gate into the job's status, and that check can be made required
in branch protection. The workflow has no `paths:` filter on purpose. A required check that never
runs holds a PR forever, so a PR that changes no Terraform is skipped in seconds and passes.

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

## 3. Deterministic checks around the model

| What | How |
| --- | --- |
| **Where a comment came from** | The engine adds a scanner-backed comment's source line itself — scanner, rule and mapped controls. The model cannot mislabel a judgement as a scanner finding, or the reverse. |
| **The verdict** | The engine writes the top of the review from the scan: **❌ Blocks merge** or **✅ Passes the gate**, why, and what to do next. It cannot disagree with the check. |
| **Proven suggestions** | Each suggested fix is applied to a scratch copy of the head, then run through `terraform fmt`, `validate` and every scanner. It becomes a committable `suggestion` block, badged **Proven by re-scan**, only when the finding is gone and nothing new appeared. Otherwise it is shown as plain code marked **Unproven**. A judgement's suggestion is always unproven. |
| **Withheld comments** | A comment that fails its audit, cites a resource the file does not declare, or restates a thread already open on the PR is withheld instead of posted. |
| **Fixed findings** | On a later push the engine re-scans. It replies to and resolves the thread of every scanner finding the PR no longer introduces, before the model runs. The model resolves judgement threads the new code plainly addresses. A thread a human opened is never resolved. |
| **One review per commit** | A push reviews only the new commits. When the head commit already has a review — a PR closed and reopened, a re-run — no model runs: the engine re-checks the gate and says where the review is. |

## 4. `@infraweaver apply` — deterministic, no model

When the review has proven suggestions, a comment on the PR whose own line reads

```text
@infraweaver apply
```

commits all of them to the PR's branch as **one commit**. No model runs and the PR's code is never
checked out or executed: each file is read and written through the GitHub API. Then the threads of
the applied suggestions are replied to and resolved.

It is refused, with a reply saying why:

- the commenter cannot push to the repository (checked through the API, not only through the
  workflow's `if:`);
- the PR comes from a fork, whose branch is not the repository's to write — use GitHub's *Commit
  suggestion* there;
- new commits have landed since the review, so the proofs are stale. The branch only moves if it
  still points at the commit the proofs were made on.

The fix commit starts a new review like any push. With the default `GITHUB_TOKEN`, GitHub may hold
that run for approval in the Actions tab, or not start it at all. With the Infraweaver GitHub App the
review re-runs as usual. Set up the command with
[`terraform-code-review-apply.yml`](../examples/terraform-code-review-apply.yml).

## Drafts, forks and non-Terraform PRs

| PR | What happens |
| --- | --- |
| Draft | Skipped until marked ready for review. |
| From a fork | Its token is read-only and its secrets are withheld. The scan delta is published as annotations and a job summary, with no model call. |
| Changes no Terraform | Skipped. The gate reports `pass` and `findings-new-count` is `0`. |

## Permissions

| Workflow | Needs |
| --- | --- |
| Review | `pull-requests: write` to submit the review. `contents: write` too if the engine should resolve the threads of fixed findings: GitHub requires it for resolving threads with `GITHUB_TOKEN`. Without it those threads stay open, and the review's verdict says how many. |
| Apply | `contents: write` for the fix commit, `pull-requests: write` to resolve the applied threads. |

## Outputs

| Output | On a review run |
| --- | --- |
| `findings-new-count` | the number of introduced findings |
| `findings-gate` | `pass` / `fail`, judged on introduced findings only |
| `findings-sarif-path` | SARIF for the head scan |

The full list is in [action inputs & outputs](action-inputs.md).
