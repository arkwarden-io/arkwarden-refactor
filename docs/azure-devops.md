# ArkWarden in Azure Pipelines

ArkWarden can gate pull requests in Azure Repos with the read-only `assess` scorecard. It is the
same scan the GitHub Action runs in `mode: assess`, run by the `akw` command from npm, with no
model and no API key. It never writes to the repository.

The gate has run end to end against a live Azure DevOps Services organisation: the status
satisfied a required Status check policy, and the summary thread was posted and replaced on the
next push. The agent modes (remediate, review, refactor and the rest) still run on GitHub only.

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

`arkwarden` is the `name:` of the gate step in the example.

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

## Limits

- Findings appear in the summary thread, not as threads on each line.
- Keyless (Sigstore) signing is not available on Azure DevOps: the pipeline's OIDC token cannot be
  issued for the `sigstore` audience. Use key-based signing.
- Azure DevOps Server (on-premises) is not supported. Only Azure DevOps Services is.
- Requests that Azure DevOps throttles (HTTP 429) are retried up to three times, waiting as long
  as `Retry-After` asks, up to one minute per wait.
