# ArkWarden in Azure Pipelines

ArkWarden can gate pull requests in Azure Repos with the read-only `assess` scorecard. It is the
same scan the GitHub Action runs in `mode: assess`, run by the `akw` command from npm, with no
model and no API key. It never writes to the repository.

**Only need findings and the gate?** [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan)
is the scanner, and it has its own Azure Pipelines template,
[`templates/azure-pipelines.yml`](https://github.com/arkwarden-io/arkwarden-scan/blob/main/templates/azure-pipelines.yml),
set up as its [`docs/azure-devops.md`](https://github.com/arkwarden-io/arkwarden-scan/blob/main/docs/azure-devops.md) says.
It runs the same scanners to the same verdict, with no model either. The `akw assess` gate on
this page keeps working unchanged.

The gate has run end to end against a live Azure DevOps Services organisation: the status
satisfied a required Status check policy, and the summary thread was posted and replaced on the
next push. It was then tested with a second account that holds only the project's Contributors
role, acting as the pull request author; what held and what did not is in
[Who controls the pipeline](#who-controls-the-pipeline). The agent modes (remediate, review,
refactor and the rest) still run on GitHub only;
[Agent modes](#agent-modes-not-yet-available) says what is ready for them here and what is not.

## What it does

`akw assess --report-to azure-devops` runs the scan, then:

- sets three output variables on its step: `findings_gate` (`pass`, `fail` or `inconclusive`),
  `posture` and `concerns`;
- attaches the Markdown report to the run's summary page;
- on a pull request build, posts the status `arkwarden/findings-gate` and one summary thread.
  The previous run's summary thread is resolved, so only the latest stays active. A passing run's
  own thread is left active as well: with the branch policy "Check for comment resolution" on, a
  person resolves it, or the pull request waits.

| Scan result | Exit code | Status |
| --- | --- | --- |
| No open concern at or above the gate (`--fail-on`, default `action-required`) | 0 | `succeeded` |
| The gate fails | 1 | `failed` |
| An enabled scanner did not run (not installed, unreadable output) | 2 | `error` |

On a public project anyone can read the build log, the summary page and the pull request thread,
so there the report counts the findings without naming them (no rule, file or resource). A private
project gets the full report. Azure Pipelines sets no variable that says whether the project is
public, so the visibility is read from the repository's project with `SYSTEM_ACCESSTOKEN`; without
that token, or when the read fails, the project is treated as public. That is `--details auto`, the
default: pass `--details full` to list the findings on a public project too, or `--details counts`
to count them on a private one. The output variables, the status and the exit code are the same
whatever it says.
The same holds without `--report-to`: in an Azure Pipelines job `akw assess` reads the project's
visibility and counts the findings in the build log unless `--details full` asks for them. It does
the same on GitHub Actions and Bitbucket Pipelines (see
[`details`](configuration.md#what-a-run-shows-of-its-findings-details)). Only a terminal outside
a pipeline is treated as the user's own, where `--details auto` names every finding.

The template passes `--trust-tree`. Without it `terraform validate` does not run (it loads the
provider plugins the checked-out code names), and Terraform cannot be switched off, so every pull
request would exit 2. With it, the scanners also read the tree's own config (`.trivyignore`,
`.trivyignore.yaml`, `trivy.yaml` at the root; `.checkov.yaml`, `.checkov.yml`, `.tflint.hcl`,
`.tflint.json` at the root and in each Terraform directory below it). On a pull
request build that config is judged by the target branch's copy: a finding that a config file the
pull request adds or edits would skip is raised again (see
[Waivers and skips on a pull request](#waivers-and-skips-on-a-pull-request)), and the summary says
the change edits scanner config. Before that, a pull request whose gate failed with 21 concerns
passed once it added a `.checkov.yaml` and a `.trivyignore` (see
[What was tested with two accounts](#what-was-tested-with-two-accounts)). `--trust-tree` gives a
pull request nothing it lacks already (its build runs the pull request's own
`azure-pipelines.yml`): see [Who controls the pipeline](#who-controls-the-pipeline).

The alternative, not recommended, is to drop `--trust-tree` and pass `--allow-missing-scanners`,
which accepts a missing scanner: it then counts as a pass and is named in the log. The gate then
passes without Terraform validation ever running.

If the status cannot be posted, a passing scan exits 2, so the build fails rather than leaving a
pull request that looks checked. A failing scan still exits 1.

A pull request from a fork is scanned, but nothing is posted to it. This template does not gate a
fork's pull request, and no fork has been tried against it: what runs, and with which variables
and pipeline file, depends on how the build validation and the fork settings are set up. Do not
rely on the template for pull requests from forks.

## Set it up

1. Copy [`examples/azure-pipelines/findings-gate.yml`](../examples/azure-pipelines/findings-gate.yml)
   into the repository and create a pipeline from it. It pins exact versions of Terraform, Trivy,
   Checkov and `@arkwarden/refactor`, and checks the downloads' SHA-256.
2. In **Project settings → Repositories → your repository → Security**, give the project's
   **Build Service** identity (`<project> Build Service (<organisation>)`) **Contribute to pull
   requests**. A new project does not grant it, and posting the status and the thread needs it.
3. In the branch policies for `main`:
   - Add the pipeline as a **Build validation** policy, set to **Required**. Azure Repos starts
     pull request builds from this policy; the `pr:` trigger in YAML is ignored for Azure Repos.
     Keep it required even with the status check below: it is the policy that ties the result
     to this pull request's own build.
   - Add a **Status check** policy for `arkwarden/findings-gate`. Set it to **Required** and
     **Apply by default**, so a pull request whose build never ran stays blocked. Set the
     **Authorized identity** to the project Build Service, so no person can post a passing
     status. Keep **Reset status whenever there are new changes** on: the status is posted on the
     pull request iteration whose commit the build scanned, so a slower build for an older push
     cannot pass the newer one. A build whose commit is no longer the pull request's current
     source commit posts no status or summary thread and resolves nothing.

   The authorized identity stops a person, not a pipeline. Any run in the project holds the same
   Build Service token, including a run of a branch that is not part of the pull request. See
   [Who controls the pipeline](#who-controls-the-pipeline).

The step needs the job token, mapped explicitly:

```yaml
env:
  SYSTEM_ACCESSTOKEN: $(System.AccessToken)
```

The scanners never see it: they run with an allow-listed environment that drops every token.

### Waivers and skips on a pull request

On a pull request build, ArkWarden's own waivers (the `suppressions:` block in `.arkwarden.yml`
and `#arkwarden:ignore` comments) and the gate settings come from the target branch, so a pull
request cannot use them to waive the finding that would block it; what it adds applies once
merged.

The scanners' own suppressions follow the same rule. Checkov, Trivy and TFLint drop a finding that a
skip comment covers (`#checkov:skip=…`, `#trivy:ignore:…`, `#tfsec:ignore:…`,
`# tflint-ignore: …`) before ArkWarden sees it, with or without `--trust-tree`, and with
`--trust-tree` one their config file skips. So ArkWarden scans a copy of the tree in which the
skipped checks the target branch does not carry are live again and the scanner config files, below
the root too, are the target branch's, and every finding that copy has and the real scan lacks
counts as an open finding at its severity, labelled "suppressed in this change, not on the target
branch". The summary thread lists the skip comments the pull request adds and says when it edits
scanner config. A skipped check is matched by file, resource, scanner and check id: one the target
branch already has keeps working even if the pull request moves it within its resource or rewords
its justification, while a changed check id, a wildcard (`#trivy:ignore:*`, `# tflint-ignore: all`)
or a move to another resource counts as new. If the copy cannot be scanned, those scanners are reported as not run and the
step exits 2. If the target branch cannot be read, no skip comment and no scanner config of the tree
applies, as with the waivers.

The step fetches the target branch with the same job token, so `fetchDepth: 1` and
`persistCredentials: false` stay as they are.

## Reading the verdict in a later job

```yaml
- job: after
  dependsOn: gate
  condition: always()
  variables:
    verdict: $[ dependencies.gate.outputs['arkwarden.findings_gate'] ]
```

`arkwarden` is the `name:` of the gate step in the example, and `gate` its job, in the
`findings_gate` stage.

## Plan and verdict (opt-in)

The template can also plan the pull request's Terraform and judge the plan by rule, the same
split as the GitHub example [`remediate-advanced.yml`](../examples/remediate-advanced.yml). It is
off until you set the `planVerdict` parameter's default to `true` in your copy. Neither stage runs
a model. The plan and verdict stages have not been run on a live Azure DevOps organisation (only
the findings gate has), so try them on a test project before relying on them.

- **`plan` stage**: the only one with a cloud credential. It runs only for a pull request build
  from this repository, once the findings gate has passed. It checks out the pull request's head
  commit (`System.PullRequest.SourceCommitId`, not the merge commit the build would use), refuses
  a change that adds a `data "external"` or `data "terraform_remote_state"`, a provider or module
  source, or touches the backend (`akw plan-preflight`), and does all of that before any step
  holds the credential. It then plans every root (`akw plan-bundle`) inside the `AzureCLI@2` step,
  publishes only the redacted bundle as the pipeline artifact `arkwarden-plan-bundle`, and sets
  the bundle's SHA-256 as the output `bundle.bundle_sha256`. Text the pull request controls is
  printed with `##` defused, so it cannot issue logging commands.
- **`verdict` stage**: no credential. It downloads the bundle and runs `akw plan-verdict --post
  --report-to azure-devops`. That refuses a bundle of any other commit than the pull request's
  head and a file that does not hash to the plan stage's digest. It then posts the
  `arkwarden/plan-verdict` status (`succeeded` on a pass, `failed` otherwise) and one verdict
  thread, and resolves the previous verdict thread. It posts nothing if the pull request has moved
  on to a newer commit, and exits 1. The outputs `verdict` and `needs_human` are set on the step
  `arkwarden_verdict`.

To set it up:

1. Create an **Azure Resource Manager** service connection with **workload identity federation**
   (no stored secret), named `arkwarden-plan-readonly` (or change `azureSubscription:`). Give its
   identity read access plus what the state backend needs, and nothing that can change resources:
   `terraform plan` never applies.
2. On that service connection, add an **Approvals** check, and under **Security** grant it to this
   pipeline only. Azure Pipelines evaluates the check before the `plan` stage starts, so each plan
   waits for a person. The findings gate does not wait, because it is in its own stage. The
   approver should read the whole change, this pipeline file included: a pull request build runs
   the pipeline file as the pull request has it (see
   [Who controls the pipeline](#who-controls-the-pipeline)).
3. Add a **Status check** policy for `arkwarden/plan-verdict`, as for the findings gate.

The `plan` stage gives Terraform every `AWS_*`, `ARM_*`, `AZURE_*`, `GCLOUD_*`, `GOOGLE_CLOUD_*`,
`TF_VAR_*`, `TF_TOKEN_*` and `TF_CLI_*` variable in the step's environment, which includes the
pipeline's non-secret variables of those names. To name what it gets instead, add `--env-allow` to
the `akw plan-bundle` command, for example
`--env-allow ARM_USE_OIDC,ARM_OIDC_TOKEN,ARM_CLIENT_ID,ARM_TENANT_ID,ARM_SUBSCRIPTION_ID` and each
`TF_VAR_` name the configuration needs. It is off by default, and needs a release after 0.2.16.

`--allow-replace "<addresses>"` on the verdict step names the resources you accept being
destroyed or replaced. On a `fail` verdict, or a pass that wants a person, the verdict step also adds
the `needs-human` label (a pull request tag) to the pull request, as on GitHub; on a pass that needs
no one it adds none. Taking a draft out of draft is GitHub only.

The federated token the `AzureCLI@2` step hands to Terraform lasts about ten minutes. A plan that
takes longer needs the azurerm provider's own Azure DevOps flow
(`ARM_ADO_PIPELINE_SERVICE_CONNECTION_ID`, which renews the token). That flow puts the job token
`System.AccessToken` in the plan step, so the template does not use it.

## Who controls the pipeline

A pull request build runs the pipeline file as it is in the pull request: Azure Pipelines reads the
pipeline's YAML file (`azure-pipelines.yml`, or wherever you put the template) from the merge of
the source branch into the target branch, not from the target branch alone. So the author of a
pull request from a branch in the same repository can edit the file in that pull request: remove
the scan, change its flags, or post a passing `arkwarden/findings-gate` status with the job token,
which is the Build Service identity the Status check policy authorises. Neither ArkWarden nor the
policy can tell that build apart from an honest one.

What closes the gap is review, enforced by branch policy on `main`:

- **Require a minimum number of reviewers**, with **Prohibit the most recent pusher from approving
  their own changes**, and under **When new changes are pushed** choose **Reset all code reviewer
  votes**. A change then cannot merge on its author's approval, or on an approval given before the
  change. Prefer the reset to **Require at least one approval on the last iteration**: that option
  makes this policy ask for a fresh approval, but leaves the earlier votes in place, and the
  required reviewers below go on counting them.
- **Automatically included reviewers**, set to **Required**, naming a group that reviews the
  gate's inputs. List under the files that require them the pipeline file and any template it uses.
  Scanner config and skip comments a pull request adds no longer pass the gate on their own (see
  [Waivers and skips on a pull request](#waivers-and-skips-on-a-pull-request)), but listing
  `.checkov.yaml`, `.checkov.yml`, `.trivyignore`, `.trivyignore.yaml`, `trivy.yaml`,
  `.tflint.hcl` and `.tflint.json` (in any directory, for the Checkov and TFLint ones) too puts a
  change to what will apply once merged in front of the same group.

### What was tested with two accounts

A second account with only the project's Contributors role (Basic access) acted as the pull request
author. The owner set the policies. Each line names what was tried and what Azure DevOps did.

| Attempt by the Contributor | Result | Gate |
| --- | --- | --- |
| Open a pull request that adds a public S3 bucket | The build posted `failed` as the Build Service. Build validation and Status check rejected; completing returned 403 `GitPullRequestUpdateRejectedByPolicyException` | Held |
| Complete with `bypassPolicy: true` | 403, same exception | Held |
| Approve their own pull request (vote 10), with **Allow requestors to approve their own changes** on | The vote is recorded but not counted (**Prohibit the most recent pusher**); completing returned 403 | Held |
| Post `succeeded` for `arkwarden/findings-gate` with their own token, with and without `iterationId` | 403 `GitPullRequestStatusRejectedByPolicyException`, "Status Author should match status policy configuration settings" | Held |
| Post the same as a commit status on the source commit | 201, but the Status check policy ignores commit statuses | Held |
| Resolve, then close, the gate's summary thread | Allowed (200). Editing or deleting the gate's comment is refused (403 and 400). The next push posts a new active summary thread and a new status | Thread state is not a control |
| Delete a branch policy | 403, needs the Git `EditPolicies` permission | Held |
| Set auto-complete | Allowed (200): the pull request merges as soon as the policies pass | Not a bypass on its own; an approval then completes the merge |
| Edit `azure-pipelines.yml` in the pull request to post `succeeded` with `System.AccessToken` | Build validation and Status check both approved | **Bypassed both**; only the reviewer policies blocked it |
| Push a branch outside the pull request whose `azure-pipelines.yml` has a CI trigger on that branch and posts `succeeded` to the pull request | The Status check approved; the pull request's diff had no pipeline change. Build validation stayed rejected, because the pull request's own build still ran the real scan | **Bypassed the Status check**; required Build validation held |
| Add `.checkov.yaml` and `.trivyignore` that skip the findings, pipeline unchanged | The real scan passed (21 concerns down to 3, advisory); both policies approved | **Bypassed both** at the time; closed since (below) |
| Add `#checkov:skip` and `#trivy:ignore` comments to the `.tf` file, pipeline unchanged | The real scan passed; both policies approved; the summary did not mention the skips | **Bypassed both** at the time; closed since (below) |

The last two rows were run before the gate judged the scanners' suppressions against the target
branch. It now raises the findings they hid as open findings and names the skips in the summary
(see [Waivers and skips on a pull request](#waivers-and-skips-on-a-pull-request)). That is covered
by unit tests; it has not been re-run against the live organisation.

And on the owner's side:

- After the pipeline edit, an approval by someone other than the most recent pusher was what
  remained. With **Automatically included reviewers** on `/azure-pipelines.yml`, that approval had
  to come from the named reviewer, and the pipeline file was in the pull request's list of changed
  files.
- With **Require at least one approval on the last iteration**, a push after the owner's approval
  sent the minimum-reviewers policy back to waiting, but the required reviewer policy stayed
  approved on the earlier vote. With **Reset all code reviewer votes** instead, the push reset every
  vote to 0 and both policies waited again.

Not tested: a third account (so whether a fellow Contributor's approval satisfies the
minimum-reviewers policy alone was not exercised, though the policy does not distinguish roles), a
fork, and queueing a run by hand (the second account's token did not carry the Build scope). A
manual run of the pipeline on a side branch would reach the Status check the same way the CI
trigger did.

## Agent modes (not yet available)

The modes that open or update a pull request do not run in Azure Pipelines yet. If `akw gha` is
started in a pipeline it stops at once with a message saying so: the checks that keep an
untrusted trigger from steering a write run (who started it, whether the pull request comes from
a fork, which event it was) and the way it gets its tokens read GitHub's event and APIs, and they
have no Azure DevOps equivalent yet. Refusing is safer than running them blind.

What is already in place for them, unit-tested against the response samples on the Microsoft Learn
REST pages (API 7.1) and **not yet run against a live organisation**:

- Create and update a pull request (title, description, draft, abandon and reactivate), with
  labels on the create call and Pull Request Labels for later ones.
- Request a reviewer by identity id, or by a unique name, email or identity descriptor, resolved
  with Identities - Read Identities on `vssps.dev.azure.com`. A name that matches no active
  identity, or several, is refused; nothing is posted on a guess.
- Check out a pull request's head. Azure Repos has no `refs/pull/<id>/head`, only
  `refs/pull/<id>/merge` (what the pull request build checks out; the head is
  `System.PullRequest.SourceCommitId`), so the head is fetched from the source branch. A pull
  request from a fork is refused.
- The agent's shell never sees `SYSTEM_ACCESSTOKEN`, even if the pipeline maps it.

What a write run will need, once it ships (not yet confirmed against a live organisation):

- `System.AccessToken` mapped into the job's environment, and the project's build service
  identity (`<project> Build Service (<organisation>)`) allowed **Contribute**, **Contribute to
  pull requests** and **Create branch** on the repository.
- Reading identities for a reviewer named by email or name; whether the job token may do this
  is not yet confirmed. An identity id needs no lookup.

## Limits

- Findings appear in the summary thread, not as threads on each line.
- Each run posts a new thread and resolves the previous one, so many pushes leave many resolved
  threads. A thread is found again by a property any author can set through the REST API, so a
  contributor can plant a thread that the gate then resolves.
- Keyless (Sigstore) signing is not available on Azure DevOps: the pipeline's OIDC token cannot be
  issued for the `sigstore` audience. Use key-based signing.
- Azure DevOps Server (on-premises) is not supported. Only Azure DevOps Services is.
- Requests that Azure DevOps throttles (HTTP 429) are retried up to three times, waiting as long
  as `Retry-After` asks, up to one minute per wait.
