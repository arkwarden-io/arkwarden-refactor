# Upgrading

What changes behaviour when you move from one minor line to the next. Pin the minor float (`@v0.2`)
for patches only, and read this page before moving it. The full list is in the
[changelog](../CHANGELOG.md).

## From 0.1 to 0.2

The `v0.1` float stops at 0.1.6 and none of the 0.2 fixes reach it. Move to `@v0.2`. A step that
installs the CLI by version (`ARKWARDEN_CLI_VERSION`) moves with it, together with its integrity
hash.

- **The agent job must hold no cloud credential.** A run whose environment holds a cloud
  credential (an AWS key or role, an Azure client secret or federated token, a Google key file)
  fails at start, naming the variables. Remove the cloud login step from that job and plan in a job
  of its own: see [the security model](security-model.md#the-agent-job-holds-no-cloud-credentials)
  and [`examples/remediate-advanced.yml`](../examples/remediate-advanced.yml).
- **`terraform_plan` no longer runs Terraform in an Action run.** It reads a plan bundle from the
  credentials job, and skips with `plan_in_credentials_job` when there is none for this commit.
- **The Action's `pull-requests` output** is new in 0.2.0. The credentials job of the example reads
  it, so the agent job must use `@v0.2`.
- **A review does not approve a pull request whose scan failed.**
- **Committing modes no longer start on their own.** A run that no person asked for (a pull
  request opening or update, a push, a schedule, a check suite, an issue event, a bot's comment) is
  not offered Build, Fix, Task, ResolveConflicts, AddressReviews or a custom mode. Pin the mode
  with the `mode` input to use one on such a trigger; see [Configuration](configuration.md).
- **The review, config and destroy gates fail closed** where they used to pass.

## After 0.2.6

- **The findings baseline is format version 2.** It keys a finding on rule, file and enclosing
  resource instead of rule and file, so a new resource that breaks a rule the baseline accepted for
  another resource fails the gate. A `.arkwarden.baseline.json` of another version is read as no
  baseline, with a warning, and every finding counts as new until you write it again with
  `arkwarden-refactor assess --write-baseline`.
- **Findings in `.tf.json` files are gated** like those in `.tf` files.
- **`details: auto` is the default.** On a public repository, or one whose visibility is unknown,
  annotations, the job summary and pull request comments name only the findings the change
  introduced and count the rest. Set `details: always` to keep naming every finding. See
  [Action inputs](action-inputs.md).
- **The findings gate re-raises findings a pull request suppressed** with a scanner's own skip
  comment or config, so a gate that used to pass can fail.
- **`plan-verdict --post` needs `--expect-sha` and `--expect-sha256`**, so a posted verdict is
  always tied to the commit and the bundle the plan job wrote. The examples already pass both.
