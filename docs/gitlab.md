# ArkWarden in GitLab CI

ArkWarden can gate merge requests on GitLab.com with the read-only `assess` scorecard. It is the
same scan the GitHub Action runs in `mode: assess`, run by the `akw` command from npm, with no
model and no API key. It never writes to the repository.

**Only need findings and the gate?** [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan)
is the scanner, and it has its own GitLab CI template,
[`templates/gitlab-ci.yml`](https://github.com/arkwarden-io/arkwarden-scan/blob/main/templates/gitlab-ci.yml),
set up as its [`docs/gitlab.md`](https://github.com/arkwarden-io/arkwarden-scan/blob/main/docs/gitlab.md) says.
It runs the same scanners to the same verdict, with no model either. The `akw assess` gate on
this page keeps working unchanged.

The gate has run end to end against a live GitLab.com project on its shared runners: a merge
request with a public bucket failed the job, the fix passed it, and each run's summary thread
replaced the last. The agent modes (remediate, review, refactor and the rest) still run on GitHub
only; [Agent modes](#agent-modes-not-yet-available) says what is ready for them here. Only
GitLab.com is supported; self-managed GitLab is not.

## What it does

`akw assess --report-to gitlab` runs the scan, then:

- writes three outputs to `arkwarden.env`: `findings_gate` (`pass`, `fail` or `inconclusive`),
  `posture` and `concerns`. The template publishes the file as a dotenv report, so a later job
  that lists this one under `needs:` reads them as variables;
- writes the Markdown report to `arkwarden-findings-gate.md`, which the template publishes as a
  job artifact;
- on a merge request pipeline, posts one summary thread. The previous run's summary thread is
  resolved, so only the latest stays open. A job whose commit is no longer the merge request's head
  (a newer push replaced it) posts nothing and resolves nothing, and a run never resolves the thread
  of a newer job; its own result still gates. A run that passes resolves its own thread at once, so
  "All threads must be resolved" holds a merge back only while the gate does not pass.

| Scan result | Exit code | Job |
| --- | --- | --- |
| No open concern at or above the gate (`--fail-on`, default `action-required`) | 0 | passes |
| The gate fails | 1 | fails |
| An enabled scanner did not run (not installed, unreadable output) | 2 | fails |

The failed job is the gate: with **Pipelines must succeed** on, GitLab will not merge a merge
request whose job failed. ArkWarden posts no commit status of its own.

On a public project anyone can read the job log, the report artifact and the merge request thread,
so there the report counts the findings without naming them (no rule, file or resource). An
internal project counts as public, on GitLab.com and on a self-managed instance alike: every
signed-in user of the instance can read it, and on GitLab.com anyone can sign up. A private
project gets the full report. The project's visibility comes from `CI_PROJECT_VISIBILITY`, which
GitLab sets in every job, or else from the API with
`ARKWARDEN_GITLAB_TOKEN`; a project whose visibility cannot be read is treated as public. That is
`--details auto`, the default: pass `--details full` to list the findings on a public project too,
or `--details counts` to count them on a private one. The outputs and the exit code are the same
whatever it says.
The same holds without `--report-to`: in a GitLab CI job `akw assess` reads the project's
visibility and counts the findings in the job log unless `--details full` asks for them. It does
the same on GitHub Actions and Bitbucket Pipelines (see
[`details`](configuration.md#what-a-run-shows-of-its-findings-details)). Only a terminal outside
a pipeline is treated as the user's own, where `--details auto` names every finding.

The template passes `--trust-tree`. Without it `terraform validate` does not run (it loads the
provider plugins the checked-out code names), and Terraform cannot be switched off, so every merge
request would exit 2. With it, the scanners also read the tree's own config (`.checkov.yaml`,
`.trivyignore`, `trivy.yaml`, `.tflint.hcl` and the rest). On a merge request pipeline that config
is judged by the target branch's copy, as described below. `--trust-tree` gives a merge request
nothing it lacks already: a merge request pipeline runs the `.gitlab-ci.yml` of its source branch
(see [Who controls the pipeline](#who-controls-the-pipeline)). Waivers in `.arkwarden.yml` still
come from the target branch.

GitLab.com runs the job as root, and the sandbox that runs `terraform validate` and the scanners
refuses root, because a root command could undo its seals. As root, validation and Checkov do not
run and every merge request exits 2. So the template installs `sudo` and `iproute2`, hands the
checkout to the image's `node` user, lets that user use `sudo` (as on a GitHub-hosted runner, which
the sandbox is built for) and runs `akw` as `node`. Keep those lines if you copy the job.

The alternative, not recommended, is to drop `--trust-tree` and pass `--allow-missing-scanners`,
which accepts a missing scanner: it then counts as a pass and is named in the log. The gate then
passes without Terraform validation ever running.

If the summary thread cannot be posted (a missing or wrong token, say), a passing scan exits 2, so
the job fails rather than leaving a merge request that looks checked. A failing scan still exits 1.
Resolving an older thread is housekeeping: if the token may comment but not resolve, the summary is
still posted and the resolve is named as a warning.

A merge request from a fork is scanned, but nothing is posted to it, and it needs no token. This
template does not gate a fork's merge request: a fork's pipeline runs the fork author's own
`.gitlab-ci.yml`, so its job can be made to pass (see
[Who controls the pipeline](#who-controls-the-pipeline)), and a fork has not been tried against
the template. A merge request counts as from this project only when the pipeline's
project (`CI_PROJECT_ID`), the merge request's project (`CI_MERGE_REQUEST_PROJECT_ID`) and its
source project (`CI_MERGE_REQUEST_SOURCE_PROJECT_ID`) are one id; a different or missing id is
treated as a fork.

## Set it up

1. Copy [`examples/gitlab-ci/findings-gate.gitlab-ci.yml`](../examples/gitlab-ci/findings-gate.gitlab-ci.yml)
   into the repository as `.gitlab-ci.yml`, or copy its job into yours. It pins exact versions of
   Terraform, Trivy, Checkov and `@arkwarden/refactor`. Terraform and Trivy are checked by SHA-256,
   and Checkov and its dependencies are installed from a requirements file checked by SHA-256, with
   every package's hash required (`pip install --require-hashes`, wheels only). That file is built
   for Python 3.13, so the job runs on `node:24-trixie`. `@arkwarden/refactor` is pinned to an
   exact version, not to a digest. The requirements URL and its digest move together when that file
   changes. Keep its `rules:` in that file: a rule that only lives in an `include` does not start
   merge request pipelines.
2. Give the job a token that can post. GitLab's own job token (`CI_JOB_TOKEN`) cannot: it is
   read-only for merge request notes and cannot create them. So:
   - In the group, **Settings → Service accounts**, create a service account (free, uses no
     seat) and add it to the project. A role of Developer lets it resolve threads; Reporter may
     comment but not resolve (the live run used a higher role, so this part is not confirmed).
   - Create a personal access token for the service account with the `api` scope and the
     shortest expiry you can live with.
   - In the project, **Settings → CI/CD → Variables**, add `ARKWARDEN_GITLAB_TOKEN` with that
     token. Make it **masked and hidden**, and **not protected**: a protected variable reaches a
     merge request pipeline only when both branches are protected, which feature branches are not.
3. Under **Settings → Merge requests → Merge checks**, turn on **Pipelines must succeed**. That is
   what turns a failed job into a blocked merge, and it also blocks a merge request with no
   pipeline. Turn on **All threads must be resolved** too if you want an unresolved summary
   thread to block.

The scanners never see the token: they run with an allow-listed environment that drops it. The
install steps do not see it either: GitLab puts every CI/CD variable in the job's environment, so
`apt-get`, `curl`, `pip` and `npm` run under `env -u ARKWARDEN_GITLAB_TOKEN -u CI_JOB_TOKEN`, and only
`akw` gets the tokens. Keep that when you copy the job.

On a merge request pipeline, ArkWarden's own waivers (the `suppressions:` block in `.arkwarden.yml`
and `#arkwarden:ignore` comments), the gate settings in `.arkwarden.yml` and the findings baseline
(`.arkwarden.baseline.json`) come from the target branch, so a merge request cannot use them to
waive the finding that would block it or rewrite the baseline it is compared with; what it adds
applies once merged. The scanners' own suppressions follow the same rule. Checkov, Trivy and TFLint
drop a finding that a skip comment covers (`#checkov:skip=…`, `#trivy:ignore:…`, `#tfsec:ignore:…`,
`# tflint-ignore: …`), and with `--trust-tree` one their config file skips, before ArkWarden sees
it; a merge request that added them used to pass the gate (shown live on Azure DevOps, see
[`docs/azure-devops.md`](azure-devops.md#waivers-and-skips-on-a-pull-request)). ArkWarden now scans a
copy of the tree in which the skipped checks the target branch does not carry are live again and the
scanner config files (Trivy's at the root, Checkov's and TFLint's in every Terraform directory) are
the target branch's, and every finding that copy has and the real scan lacks counts as an open
finding at its severity, labelled "suppressed in this change, not on the target branch". A skipped
check is matched by file, resource, scanner and check id, so a reworded justification keeps
working, while a changed check id, a wildcard (`#trivy:ignore:*`, `# tflint-ignore: all`) or a move
to another resource counts as new. The summary lists the skip comments the merge request adds and
says when it edits scanner config. If the copy cannot be scanned, those scanners are reported as not run and the job
exits 2. The job fetches the target branch with `CI_JOB_TOKEN` (the `gitlab-ci-token` user), sent
only to the host in `CI_SERVER_URL`, so `GIT_DEPTH: "1"` stays as it is. If the target branch
cannot be fetched, no waiver, skip comment or scanner config of the tree applies and the report has
no baseline, with a warning.
Only a `push`, `schedule`, `web`, `api` or `trigger` pipeline is read from its own checkout; any
other pipeline source, or one that carries merge request or external pull request variables, is
treated as a merge request pipeline. The base is read only from `refs/remotes/origin/<target>`, never
from a local branch or tag of that name.

### What the token can do

The `api` scope is broad, and it cannot be narrowed per run. Anyone who can edit the pipeline file
in a merge request from the same project can make the job print or send it. Limit it by project
membership: add the service account to this one project, with the lowest role that works. Where
your plan offers project or group access tokens (Premium and Ultimate on GitLab.com), use one
instead of a service account token; the variable is the same.

## Plan and verdict (opt-in, Premium)

The template can also plan the merge request's Terraform and judge the plan by rule, the same
split as the GitHub example [`remediate-advanced.yml`](../examples/remediate-advanced.yml). It is
off until you set the CI/CD variable `ARKWARDEN_PLAN_VERDICT` to `true`. Neither job runs a model.
The plan and verdict jobs have not been run on a live GitLab project (only the findings gate
has), so try them on a test project before relying on them.

- **`arkwarden-plan`**: the only job with a cloud credential, a GitLab ID token
  (`id_tokens:`, audience `sts.amazonaws.com`) that the AWS provider exchanges for a plan-only
  role. The job is manual, runs only for a merge request from this project, and only once the
  findings gate has passed. Until someone runs it the pipeline is blocked, so **Pipelines must
  succeed** holds the merge. It refuses a change that adds a `data "external"` or
  `data "terraform_remote_state"`, a provider or module source, or touches the backend
  (`akw plan-preflight`, measured against `CI_MERGE_REQUEST_DIFF_BASE_SHA`). Then it plans every
  root (`akw plan-bundle`). Only the redacted bundle `arkwarden-plan-bundle.json` leaves the job
  as an artifact, and its SHA-256 goes out as the dotenv variable `bundle_sha256`. The installs and
  downloads run with the ID token and the GitLab tokens removed from their environment.
  `plan-bundle` runs `terraform init` and `plan` in the same sandbox as the findings gate's
  `validate`, and the sandbox refuses root, so the job does what the gate does: it installs `sudo` and `iproute2`, gives the image's `node` user
  passwordless sudo, hands it the checkout, and runs both `akw` commands as `node`. The ID token
  file is chowned to `node` so the plan can read it. As root, Terraform does not run and the job
  fails. The rule is
  `NOPASSWD: ALL` in both job images: `akw`, and anything it starts outside the sandbox, can become
  root in the job container. Commands inside the sandbox cannot (`no_new_privs`). A narrower rule
  would not change that, because the sandbox starts through `sudo env`.
- **`arkwarden-plan-verdict`**: no credential. It runs `akw plan-verdict --post --report-to gitlab
  --exit-code`. That refuses a bundle of any other commit than the merge request's head and a file
  that does not hash to the plan job's digest. It then posts one verdict thread and resolves the
  previous one, and resolves its own at once on a pass that needs no one. It fails the job on a
  `fail` verdict. As for the findings gate, the job result is the gate and no commit status is
  posted. It posts nothing if the merge request has moved on to a newer commit, and fails.
  `verdict` and `needs_human` go to its `arkwarden.env`.

**Why Premium.** A merge request pipeline runs the `.gitlab-ci.yml` of the source branch (see
[Who controls the pipeline](#who-controls-the-pipeline)), so the person who pushed the branch can
rewrite the plan job. The credential is only as guarded as the cloud role's trust policy. Pin that
policy to the **protected environment** `arkwarden-plan`: the token's `environment` claim is
`arkwarden-plan` and `environment_protected` is `true`. **Allowed to deploy** then decides who can
run a job that gets the role, whatever the job says. Protected environments are Premium and
Ultimate only. On Free, anyone who can push a branch could run a job that assumes the role, so
leave this off.

To set it up:

1. In **Settings → CI/CD → Protected environments**, protect `arkwarden-plan` and list under
   **Allowed to deploy** the people who review plans. They should read the whole change, the
   pipeline file included, before they run the job.
2. Create the plan-only AWS role with GitLab as an OIDC identity provider (`gitlab.com`, audience
   `sts.amazonaws.com`). Trust only this project's `project_path`, the `environment` claim
   `arkwarden-plan` and `environment_protected` `true`. Give it read access plus what the state
   backend needs, then put its ARN in `AWS_ROLE_ARN` in the job.
3. Set `ARKWARDEN_PLAN_VERDICT` to `true`. The verdict job posts with `ARKWARDEN_GITLAB_TOKEN`, the
   same token as the gate.

The plan job gives Terraform every `AWS_*`, `ARM_*`, `AZURE_*`, `TF_VAR_*`, `TF_TOKEN_*` and
`TF_CLI_*` variable it can see, and GitLab gives every job every CI/CD variable of the project
(unprotected ones included, in a merge request pipeline). A deploy key or a `TF_VAR_` secret kept
as a project variable would therefore reach the merge request's Terraform, and a static
`AWS_ACCESS_KEY_ID` is used before the web identity token, so the plan would run with it instead
of the read-only role. Scope such variables to the environment of the job that needs them, and
keep static cloud keys out of the project.

To name what Terraform gets instead, add `--env-allow` to the `akw plan-bundle` command, for
example `--env-allow AWS_ROLE_ARN,AWS_WEB_IDENTITY_TOKEN_FILE,AWS_REGION` and each `TF_VAR_` name
the configuration needs. Of the families above, only the named variables then reach Terraform. It
is off by default, and needs a release after 0.2.16.

`--allow-replace "<addresses>"` on the verdict command names the resources you accept being
destroyed or replaced. On a `fail` verdict, or a pass that wants a person, the verdict job also adds
the `needs-human` label to the merge request, as on GitHub; on a pass that needs no one it adds
none. A fork's merge request is never
planned, not even when a member runs its pipeline in this project: the rule requires the source
project to be this one. In a merged results pipeline the checked-out commit is not the merge
request's head, so the verdict refuses the bundle (see [Limits](#limits)).

## Who controls the pipeline

A merge request pipeline runs the `.gitlab-ci.yml` of the merge request's source branch, not the
target branch's. So the author of a merge request from a branch in the same project can edit the
job in that merge request: remove the scan, change its flags, or make it exit 0. With **Pipelines
must succeed** on, GitLab sees a passing pipeline either way.

A merge request from a fork runs in the fork, with the fork's configuration and variables, so it
never sees `ARKWARDEN_GITLAB_TOKEN`. The exception is a member of this project selecting **Run
pipeline** on the fork's merge request: that pipeline runs here, with the fork's `.gitlab-ci.yml`
and this project's variables, token included. GitLab shows a warning first. Review the change,
the pipeline file especially, before accepting it, or turn the option off with the projects API
setting `ci_allow_fork_pipelines_to_run_in_parent_project`.

What closes the gap for same-project merge requests is review before merge:

- Protect the target branch and limit **Allowed to merge** to the people who review.
- On Premium and Ultimate, add `.gitlab-ci.yml` to `CODEOWNERS` and turn on **Require approval
  from code owners** for the branch, so a named group approves every change to the pipeline.

With those on, an edited pipeline can still pass, but it cannot merge without a reviewer accepting
the edit.

## Reading the verdict in a later job

```yaml
after:
  needs:
    - job: arkwarden-findings-gate
      artifacts: true
  script:
    - echo "gate: $findings_gate, posture: $posture, concerns: $concerns"
```

## Agent modes (not yet available)

The modes that open or update a merge request do not run in GitLab CI yet. If `akw gha` is
started in a pipeline it stops at once with a message saying so: the checks that keep an
untrusted trigger from steering a write run (who started it, whether the merge request comes from
a fork, which event it was) and the way it gets its tokens read GitHub's event and APIs, and they
have no GitLab equivalent yet. Refusing is safer than running them blind.

What is already in place for them, unit-tested against the shapes on the GitLab REST reference
pages and **not yet run against a live project**:

- Create and update a merge request. GitLab has no draft flag, so a draft is a title starting with
  `Draft:`. Labels go on the create call (`labels`) or later with `add_labels`.
- The description is made inert before it is sent: GitLab runs a quick action (`/merge`,
  `/approve`) written in a description, with the token's rights, so such a line, and any mention
  or reference, is neutralised as it already is in comments.
- Request a reviewer by user id, or by username, resolved with the Users API; a username that
  matches no user, or several, is refused. Reviewers already on the merge request are kept.
- Check out a merge request's head through `refs/merge-requests/<iid>/head`, which GitLab keeps in
  the target project for fork merge requests too.
- The agent's shell never sees `CI_JOB_TOKEN` or `ARKWARDEN_GITLAB_TOKEN`.

What a write run will need, once it ships (not yet confirmed against a live project):

- A token that can push and open merge requests. `CI_JOB_TOKEN` cannot: it cannot create a merge
  request, it pushes only if the project turns on job-token pushes, and a job-token push starts
  no pipeline. Use a project access token (Premium and Ultimate), or a service account's personal
  access token, with the `api` and `write_repository` scopes and the Developer role, in the same
  `ARKWARDEN_GITLAB_TOKEN` variable. That widens what the token can do beyond the gate's needs, so
  [What the token can do](#what-the-token-can-do) applies with more force: keep the target branch
  protected so the token cannot push to it.

## Limits

- Findings appear in the summary thread, not as threads on each line.
- A thread counts as ours only when its author is the token's current user. If you rotate the
  token to a different service account, resolve the old account's open threads by hand, or "All
  threads must be resolved" keeps holding the merge request.
- Each run posts a new thread and resolves the previous one, so many pushes leave many resolved
  threads.
- Only GitLab.com. A job on a self-managed instance stops with a message saying so, because the
  token is only ever sent to GitLab.com.
- The summary thread is found again by a hidden line at the end of its first comment (an HTML
  comment) and by its author, the token's own user. Comments from anyone else are never taken for
  ours. GitLab keeps it as an HTML comment in the rendered note, so the merge request page does not
  show it; editing the comment or reading it through the API does.
- GitLab limits notes on a merge request to 60 a minute on GitLab.com's Free tier. A run posts
  one thread and a few resolves. Requests that GitLab throttles (HTTP 429) are retried up to three
  times, waiting as long as `Retry-After` asks, up to one minute per wait.
- The job log is scanned for one control sequence the runner turns into a collapsible section;
  ArkWarden removes it from what it prints, so scanned text cannot fake a section.
- Merged results pipelines and merge trains are not covered yet.
- The job log names one host the sandbox refused, `checkpoint-api.hashicorp.com`: Terraform's own
  version check. It changes nothing in the result.
