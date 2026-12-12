# ArkWarden in Azure Pipelines

ArkWarden can gate pull requests in Azure Repos with the read-only `assess` scorecard. It is the
same scan the GitHub Action runs in `mode: assess`, run by the `akw` command from npm, with no
model and no API key. It never writes to the repository.

The gate has run end to end against a live Azure DevOps Services organisation: the status
satisfied a required Status check policy, and the summary thread was posted and replaced on the
next push. The agent modes (remediate, review, refactor and the rest) still run on GitHub only;
[Agent modes](#agent-modes-not-yet-available) says what is ready for them here and what is not.

## What it does

`akw assess --report-to azure-devops` runs the scan, then:

- sets three output variables on its step: `findings_gate` (`pass`, `fail` or `inconclusive`),
  `posture` and `concerns`;
- attaches the Markdown report to the run's summary page;
- on a pull request build, posts the status `arkwarden/findings-gate` and one summary thread.
  The previous run's summary thread is resolved, so only the latest stays active.

| Scan result | Exit code | Status |
| --- | --- | --- |
| No open concern at or above the gate (`--fail-on`, default `action-required`) | 0 | `succeeded` |
| The gate fails | 1 | `failed` |
| An enabled scanner did not run (not installed, unreadable output) | 2 | `error` |

The template passes `--trust-tree`. Without it `terraform validate` does not run (it loads the
provider plugins the checked-out code names), and Terraform cannot be switched off, so every pull
request would exit 2. With it, the tree's own `.trivyignore` and `.checkov.yaml` also apply. That
gives a pull request nothing it lacks already: its build runs the pull request's own
`azure-pipelines.yml` (see [Who controls the pipeline](#who-controls-the-pipeline)). Waivers in
`.arkwarden.yml` still come from the target branch.

The alternative, not recommended, is to drop `--trust-tree` and pass `--allow-missing-scanners`,
which accepts a missing scanner: it then counts as a pass and is named in the log. The gate then
passes without Terraform validation ever running.

If the status cannot be posted, a passing scan exits 2, so the build fails rather than leaving a
pull request that looks checked. A failing scan still exits 1.

A pull request from a fork is scanned, but nothing is posted to it. The build result still gates
it.

## Set it up

1. Copy [`examples/azure-pipelines/findings-gate.yml`](../examples/azure-pipelines/findings-gate.yml)
   into the repository and create a pipeline from it. It pins exact versions of Terraform, Trivy,
   Checkov and `@arkwarden/refactor`, and checks the downloads' SHA-256.
2. In **Project settings → Repositories → your repository → Security**, give the project's
   **Build Service** identity (`<project> Build Service (<organisation>)`) **Contribute to pull
   requests**. A new project does not grant it, and posting the status and the thread needs it.
3. In the branch policies for `main`:
   - Add the pipeline as a **Build validation** policy. Azure Repos starts pull request builds
     from this policy; the `pr:` trigger in YAML is ignored for Azure Repos.
   - Add a **Status check** policy for `arkwarden/findings-gate`. Set it to **Required** and
     **Apply by default**, so a pull request whose build never ran stays blocked. Set the
     **Authorized identity** to the project Build Service, so no one else can post a passing
     status. Keep **Reset status whenever there are new changes** on: the status is posted on the
     pull request iteration whose commit the build scanned, so a slower build for an older push
     cannot pass the newer one.

The step needs the job token, mapped explicitly:

```yaml
env:
  SYSTEM_ACCESSTOKEN: $(System.AccessToken)
```

The scanners never see it: they run with an allow-listed environment that drops every token.

On a pull request build, waivers (the `suppressions:` block in `.arkwarden.yml` and inline skip
comments) and the gate settings come from the target branch, so a pull request cannot waive the
finding that would block it; what it adds applies once merged. The step fetches the target branch
with the same job token, so `fetchDepth: 1` and `persistCredentials: false` stay as they are.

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
a model.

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

`--allow-replace "<addresses>"` on the verdict step names the resources you accept being
destroyed or replaced. Labels (`needs-human`) and taking a draft out of draft are GitHub only.

The federated token the `AzureCLI@2` step hands to Terraform lasts about ten minutes. A plan that
takes longer needs the azurerm provider's own Azure DevOps flow
(`ARM_ADO_PIPELINE_SERVICE_CONNECTION_ID`, which renews the token). That flow puts the job token
`System.AccessToken` in the plan step, so the template does not use it.

`plan-verdict --report-to` first ships in the release after 0.2.0.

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
  their own changes**, and under **When new changes are pushed** either **Require at least one
  approval on the last iteration** or **Reset all code reviewer votes**. A change to the pipeline
  file then cannot merge on its author's approval, or on an approval given before the change.
- **Automatically included reviewers**, set to **Required**, listing the pipeline file (and any
  template it uses) under the files that require them, so a named group approves every change to
  it.

With those on, an edited pipeline file can still post a passing status, but it cannot merge
without someone else approving the edit.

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
- Keyless (Sigstore) signing is not available on Azure DevOps: the pipeline's OIDC token cannot be
  issued for the `sigstore` audience. Use key-based signing.
- Azure DevOps Server (on-premises) is not supported. Only Azure DevOps Services is.
- Requests that Azure DevOps throttles (HTTP 429) are retried up to three times, waiting as long
  as `Retry-After` asks, up to one minute per wait.
