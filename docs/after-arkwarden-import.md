<!-- markdownlint-disable MD013 -->

# After ArkWarden Import (opt-in)

> **Not in a release yet.** The `import_branch`, `import_pr` and `import_stage` inputs exist on `main` only
> (the latest release is v0.1.4). On `@v0.1` GitHub warns `Unexpected input(s)` and the Action ignores them.
> Wait for the release that lists them in [`CHANGELOG.md`](../CHANGELOG.md).

ArkWarden Import and ArkWarden Refactor are separate products, and Refactor needs nothing from Import. If you
use both, there is one optional hand-off: when Import opens a pull request of freshly imported Terraform, it can
start your own Refactor workflow, and Refactor opens a **tidy** pull request **stacked on the import branch**.
Nothing happens unless you add the workflow below and enable the hand-off on the Import side.

## What the tidy pull request is

- **Refactor mode only.** A behaviour-preserving modularise or normalise, opened only when the keys-free
  equivalence check proves `equivalent: true` (same resources, same arguments, every move covered, `validate` and
  `fmt` clean). The proof is the same as in any Refactor run.
- **Stacked.** Its base is the import branch, not your default branch, so its diff is only the tidying, and its
  body links the import pull request. Merge the import PR first, then the tidy one.
- **No proof, no PR.** When there is nothing to refactor, or the equivalence check does not pass, the run opens no
  pull request and says so in a comment on the import PR. A run that fails reports there too.
- **Never merged for you.** Like every ArkWarden pull request, it waits for a human.

## What it does not do

**Fix pull requests are not part of the hand-off.** The only stage is `tidy`; any other value is refused. Fixes
to findings come from your normal Remediate runs (see [`examples/remediate.yml`](../examples/remediate.yml)) once
the import pull request has been merged and the Terraform is on your default branch.

## Set it up

1. Copy [`examples/refactor-after-import.yml`](../examples/refactor-after-import.yml) to
   `.github/workflows/arkwarden-refactor-after-import.yml` **on your default branch**. A `workflow_dispatch` can
   only start a workflow that lives there.
2. Add your model secret (the template uses `ANTHROPIC_API_KEY`) and enable *Settings, Actions, General, Allow
   GitHub Actions to create and approve pull requests*.
3. Enable the hand-off in ArkWarden Import and name that workflow file.

The workflow declares three `workflow_dispatch` inputs. This is the contract with Import; the names are fixed:

| Workflow input | Action input | Value |
| --- | --- | --- |
| `arkwarden_import_branch` | `import_branch` | head branch of the import pull request |
| `arkwarden_import_pr` | `import_pr` | number of the import pull request |
| `arkwarden_stage` | `import_stage` | `tidy` |

The template checks out `ref: ${{ inputs.arkwarden_import_branch }}` and forwards the three inputs to the Action
as `with:` values. All three are empty on a manual dispatch, which is then an ordinary Refactor run. The job needs
`contents: write` (push the `arkwarden/refactor-*` branch) and `pull-requests: write` (read the import PR, open the
stacked PR, comment on a no-op).

## What the Action checks before it does anything

The values come from a dispatch, so they are validated rather than trusted. The run is refused, and the job fails
(it never falls back to an ordinary run against your default branch), when:

- the three inputs are not given together, or the event is not a `workflow_dispatch`;
- the branch name has anything but letters, digits and `. _ - /` (no leading `-` or `.`, no `..`, no `refs/`), or
  the pull request number is not a plain positive whole number;
- the stage is not `tidy`, a `mode` other than `Refactor` is pinned, or `base_branch` names another branch;
- the import pull request is not open, comes from a fork, or its head branch is not the one handed over;
- the checked-out commit is not the head of that branch (a branch that moved between the dispatch and the
  checkout is refused rather than tidied from stale code).

The branch and number reach the Action as inputs, never through a shell, so neither can inject a command.
