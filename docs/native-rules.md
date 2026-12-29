# The native rule pack

Almost everything ArkWarden reports is normalised out of somebody else's scanner — Trivy, Checkov,
tflint. That is deliberate: re-implementing Checkov would produce worse Checkov.

Thirty-three findings are the exception, because no upstream scanner can produce them. They carry
`source: arkwarden` and a `rule_id` of `arkwarden:<rule>`, and they behave like any other concern —
grouped, severity-gated, suppressible, emitted to SARIF and the evidence bundle, re-derived on every
scan so the ✗→✓ verification loop and `fix_memory` work unchanged.

Source of truth: `src/mcp/terraform/nativeRules.ts` in the `@arkwarden/scan` package.

## Bands

A finding that says *"this is a violation"* when it means *"a human should look at this"* is the
fastest way to lose an assessor. Each rule declares a **band**, and the band — not the severity —
decides what the five-status verdict is allowed to claim.

| Band | Verdict | Meaning |
| --- | --- | --- |
| `verified` | `fail` | Code-verified from evidence we hold. |
| `review-required` | `not-code-verifiable` | Real signal, but whether it is acceptable is a governance decision, not a code fact. |
| `advisory` | `not-code-verifiable` | Legitimate patterns live here. We surface them and explicitly decline to judge. |

A non-`verified` band can never present as `critical`/`high` — that loudness belongs to a
code-verified `fail`, and these have not earned it.

---

## `secret-persisted-to-state` — band `verified`

**Asserts:** the installed provider's schema declares a write-only counterpart for this argument, and
the configuration assigns the persisted form — so the value is written to Terraform state in plain
text.

**Does not assert:** that the state file is exposed, or that the value is a real credential. State
may be encrypted and the value may be a placeholder. The finding is about *persistence*, not about
who can read it.

### Why the provider schema, not a rule table

Whether `password_wo` exists is a fact about the provider version *the customer has pinned* —
providers adopted write-only arguments (Terraform 1.11+) resource by resource across several majors.
A hardcoded catalogue of "resources that support write-only" would be wrong for somebody on the day
it was written, and it would propose `password_wo` on a provider that has no such argument — a "fix"
that fails `terraform plan`.

So the rule reads `terraform providers schema -json` (loaded and cached by `providerSchema.ts`) and
fires **only** when the installed provider genuinely declares the counterpart. No schema ⇒ no
finding, reported as a coverage gap instead of guessed at.

That also makes the remediation transform correct by construction — both sides come from the same
source of truth:

```hcl
# before
resource "aws_db_instance" "main" {
  password = var.db_password
}

# after
resource "aws_db_instance" "main" {
  password_wo         = var.db_password
  password_wo_version = 1   # bump whenever the value changes
}
```

`password_wo_version` is only proposed when the schema declares it.

### Severity split

| Case | Severity | Why |
| --- | --- | --- |
| Value is a reference (`var.x`, a data source, …) | `medium` | Mechanical fix, provably cleared by the ✗→✓ re-scan. `medium` keeps it auto-remediable — `classifyAutonomy` routes high-severity security findings to a human. |
| Value is a hardcoded string literal | `high` | The secret is in the repository as well as in state. It must be rotated and moved to a secret manager first; renaming the argument alone would leave it committed. No mechanical rewrite is offered. |

### Already-migrated resources, and where this rule stops

The rule does not fire on a block that already assigns `password_wo` without the persisted
counterpart. That is the whole of what it claims about migrated resources.

The plan this came from also called for suppressing **other scanners'** stale findings on such a
block — a resource that has migrated can still trip "password stored in plaintext" rules in packs
that predate write-only arguments, and being punished for adopting the better pattern is a real
incentive inversion. **That suppressor is not implemented**, and the reason is worth stating: deciding
another tool's finding is stale means pattern-matching its message text, and there is no verified
example of such a message to match against. A guess there risks waving away a genuine finding, which
is strictly worse than leaving a stale one visible.

If a concrete offending rule id turns up in the wild, suppress **that id** — by evidence, the way the
existing suppression policy already works — rather than by regex over prose.

---

## `committed-state-file` — band `verified`

**Asserts:** git tracks a `.tfstate` / `.tfstate.backup` file at this path, so the plaintext record
of every attribute Terraform read back from the provider is in the history of every clone and fork.

**Does not assert:** that the state contains a live credential, or that anyone has read it. The file
is never opened. The finding is that state is under version control; what it recorded is for the
owner to say.

### Why git, and not the filesystem

The question is not *"is a state file on disk"*. A developer who has just run `terraform apply`
locally has one, legitimately, and reporting it would make the CLI cry wolf on the machine where
that costs the most. The question is *"is a state file in the repository"*, and `git ls-files`
answers exactly that in one call. It also sidesteps the walk bounds the rest of the pack lives
with — no depth limit, no walk cap, no truncation to report.

The paths asked about are `*.tfstate`, `*.tfstate.backup`, and the `*.tfstate.<unix-time>.backup`
copies the `terraform state` subcommands write, at any depth. Each committed file is one finding at
severity `high`: what it recorded has to be rotated, which no edit does, so it is routed to a human.
The set is capped at 25 files; any further ones are counted in a coverage gap rather than listed.

Where the question cannot be asked at all — git absent, or the directory not inside a work tree —
the rule reports a **coverage gap** rather than nothing. Finding no committed state and being unable
to look are different facts, and only one of them is reassuring.

### Why the file is never opened

Its contents are not read, parsed, sized or quoted, and nothing from it reaches a finding, a log or
the evidence bundle. The path alone is what a reader must act on. Opening a file whose whole problem
is that it may hold credentials, in order to report that it may hold credentials, would repeat the
mistake one layer down — and the evidence sentence would then be the leak.

This is the companion to `secret-persisted-to-state`, which is about a value reaching state. This
one is about state reaching git. Either alone is a finding; together they are the whole path from a
provider argument to a public clone.

---

## `hardcoded-secret-argument` — band `verified`

**Asserts:** an argument, map key or variable whose name says it holds a credential (`password`,
`token`, `client_secret`, `api_key`, …) is assigned a string literal, so the value is in the
repository and in its history.

**Does not assert:** that the value is a live credential. It may be a test value; the finding is
that a credential slot is filled from the code rather than at run time.

### Why by name, when there are secret scanners

A secret scanner reads the VALUE: a known key format, or enough entropy. A hand-made password
(`"cg-flagshop-Pr0d!2026-q4-9f3a71"` in a Lambda environment variable called `auth`) matches
neither, and in a live review no scanner reported it. Terraform says more than a text scanner sees:
the value sits under a name, and the name says what it holds.

The **last word** of the name decides, so `master_password`, `client_secret`, `auth_token` and
`api_key` are read while `password_length`, `secret_name`, `token_validity_units` and
`authorization` are not. A `<word>_key` counts only for `api`, `secret`, `private`, `signing`,
`access`, `account`, `client`, `shared`, `preshared` and `master` (`secret_access_key`,
`account_key`, `tunnel1_preshared_key`; `kms_key` is a reference), `connection_string` counts, and
identifier tokens (`creation_token`, `idempotency_token`, `client_token`) are skipped. A name that
is `secret` and nothing else is skipped too: in `secret_key_ref { secret = "db-password" }` or
`secret_environment_variables { secret = "api-key" }` it names a Secret Manager secret, which is
the fix, not the fault (`client_secret` and `db_secret` still count).

### What is read, and what is not a finding

Every `name = "…"` line inside a `resource`, `data`, `provider`, `module` or `locals` block, at
any depth, including one-line objects (`environment = { "DB_PASSWORD" = "…" }`) and blocks written
on one line (`resource "aws_db_instance" "x" { password = "…" }`, `nested { auth_token = "…" }`),
and a literal followed by the braces it closes (`password = "…" }`); a quoted key of any
characters, by its last word (`"spring.datasource.password" = "…"`); the value a secret store
resource writes, whatever its name (`aws_secretsmanager_secret_version.secret_string`,
`google_secret_manager_secret_version.secret_data`, `azurerm_key_vault_secret.value`,
`github_actions_secret` / `github_dependabot_secret` `plaintext_value`); the `backend "<type>"` and
`cloud` blocks of a `terraform` block (`access_key`, `secret_key`, `sas_token`, `token`, …), and
nothing else in it; the `default` of a `variable`
whose own name is a secret's; and every assignment in a `.tfvars` / `.auto.tfvars` file and every `"key": "string"` pair in a `.tfvars.json` one, reported
as a tfvars input of that file — the place a value kept out of the `.tf` source usually lands
instead. Comments (`#`, `//` and `/* … */`, at the start of a line or after code), heredoc bodies
and `output` blocks are not read, nor is a name/value pair split across two keys
(`{ name = "PASSWORD", value = "…" }`).

Not a finding: a reference, a function call, an interpolation or `%{ … }` template directive, an
empty string, `true` / `false` / `null`, a number, a mask (`****`, `xxxx`, `<set me>`), or a
value that is wholly a dummy word (`test`, `mock`, `fake`, `dummy`, `fixture`, `example`,
`placeholder`, `sample`), alone or with a lowercase `-`/`_` tail (`example-secret`,
`mock_session_token`) — the credentials offline plans and LocalStack are given. A value that only
starts with one (`Test-Pr0d…!`) is still read. Nor is a value that points at a secret store
rather than holding a secret: an ARN (`arn:aws:secretsmanager:…`, `arn:aws:ssm:…`), a GCP
`projects/…/secrets/…` name, a Key Vault `https://….vault.azure.net/secrets/…` URI, or an SSM
parameter path of two or more segments (`/prod/db/password`) — a value of one segment, or one shaped
like an AWS secret access key (40 base64 characters), is still read even when it starts with `/`.
Nor is a `credentials` value that names a `.json` key file (`credentials = "sa-key.json"`). Under
a name ending in `auth`, an all-caps enum
(`iam_auth = "DISABLED"`, `auth = "NONE"`) is a mode, not a credential. Nor is a token lifetime
unit (`token_validity_units { access_token = "hours" }`).

Severity `high`, so it fails the gate: the remedy starts with rotation, which no edit does. The
value is never quoted in the finding. On an argument the provider can take write-only
(`aws_db_instance.password`), `secret-persisted-to-state` may report the same line; it says the
value reaches state, this one that it is in git.

---

## `imperative-action-trigger` — band `review-required`

**Asserts:** this configuration invokes a provider action as a side-effect of a resource lifecycle
event, so an apply performs work that is not described by the resource graph and is not reproducible
from state.

**Does not assert:** that the action is wrong or unsafe. Actions (Terraform 1.14) are a supported
feature and many uses are legitimate. The change-control question — who approved an out-of-graph
side-effect — is a human one.

```hcl
action "aws_lambda_invoke" "notify" {
  config { function_name = "notify" }
}

resource "aws_instance" "web" {
  lifecycle {
    action_trigger {
      events  = [after_create, after_update]
      actions = [action.aws_lambda_invoke.notify]
    }
  }
}
```

Config scanners answer "is this setting wrong?", which presumes a setting with a right answer. This
has none. What it has is a fact an auditor needs: *"what does an apply do?"* stopped being answerable
from the plan alone. Reporting it as a failure would be wrong; staying silent would leave the one
thing a plan cannot show you unmentioned.

Declaring an `action` block is **inert** and is never a finding — only invoking one from a lifecycle
event has an effect. Declarations are returned as inventory.

---

## `dynamic-destroy-protection` — band `advisory`

**Asserts:** `prevent_destroy` is set from an expression rather than a literal, so whether this
resource is protected depends on values supplied at plan time and cannot be determined from the code
alone.

**Does not assert:** that protection is absent. The dynamic form is the documented OpenTofu 1.12
pattern for varying protection across environments. This is reported as unverifiable, never as a
failure.

```hcl
resource "aws_db_instance" "main" {
  lifecycle {
    prevent_destroy = var.protect_data   # advisory: unverifiable from code
  }
}
```

Scoped to **stateful** resource types (databases, buckets, volumes, vaults, …) so it stays signal: a
dynamic `prevent_destroy` on a security group is a deployment-shape choice; on a database it is the
difference between an environment teardown and an incident.

A literal `prevent_destroy = true` or `false` never fires — that value *is* decidable from the code.

---

## `recovery-disabled` (band `review-required`) and `recovery-not-configured` (band `advisory`)

**`recovery-disabled` asserts:** the configuration turns off, with a literal value, a setting that lets
lost data be brought back. **`recovery-not-configured` asserts:** such a setting was left out, and its
default is off.

**Neither asserts** that the data has no other backup, or that the setting is wrong. A test environment
is right to skip a final snapshot. Which data must be recoverable is the owner's decision.

| Resource | Setting | Rule |
| --- | --- | --- |
| `aws_db_instance`, `aws_rds_cluster`, `aws_docdb_cluster`, `aws_neptune_cluster`, `aws_redshift_cluster` | `skip_final_snapshot = true` | disabled |
| `aws_secretsmanager_secret` | `recovery_window_in_days = 0` | disabled |
| `aws_elasticache_replication_group` | `snapshot_retention_limit` is `0`, or absent | disabled, or not configured |
| `google_firestore_database` | `point_in_time_recovery_enablement` is off, or absent | disabled, or not configured |
| `google_sql_database_instance` | `point_in_time_recovery_enabled` (`binary_log_enabled` on MySQL) is off, or absent, while backups are on | disabled, or not configured |
| `google_sql_database_instance` | `deletion_protection = false` | disabled |

Checkov and Trivy report the rest: backup retention, bucket versioning, DynamoDB point-in-time recovery,
geo-redundant backups, purge protection. These two rules hold only what a scan with both left unreported.

Not judged: a value that is an expression, a replica (its source holds the data), Cloud SQL when its
engine is a variable or its edition turns the setting on by itself, and disks and file systems, whose
backups are usually chosen by tag in another repository.

How long to keep backups is not stated in either finding. It is the owner's choice, and it costs money.
A restore still has to be tested: a setting is not proof of recovery.

---

## `deprecated-state-locking` — band `advisory`

**Asserts:** this `backend "s3"` block configures DynamoDB-based locking (`dynamodb_table`) without
also setting `use_lockfile`, so the only thing preventing two concurrent applies from corrupting
state is a mechanism HashiCorp has deprecated and will remove in a future release.

**Does not assert:** that state is currently unlocked or at risk. DynamoDB locking works today. This
is a *currency* finding about a mechanism with an end date, not a security failure.

```hcl
terraform {
  backend "s3" {
    bucket         = "acme-tfstate"
    key            = "prod/terraform.tfstate"
    dynamodb_table = "acme-tflock"   # advisory: deprecated locking mechanism
  }
}
```

The fix is to **add** `use_lockfile = true` and keep `dynamodb_table` for now — the two are supported
together precisely so a team can migrate without a flag day, and colleagues on an older Terraform
keep locking through DynamoDB until everyone has moved. Drop `dynamodb_table` only once every
consumer of that state has.

⚠️ **Not a code-only fix, and deliberately never auto-remediated.** Changing a backend block requires
`terraform init -migrate-state` against real state. A pull request that edits it in isolation breaks
`init` for everyone until an operator runs that by hand, so this is reported for a human rather than
pushed. The remediation prompt carries the same rule: prefer `use_lockfile` when *writing* a new
backend, never rewrite an existing one.

No version floor is quoted anywhere in the finding. `use_lockfile` needs a recent Terraform, but the
backend documentation does not pin which release introduced it, and a wrong minimum would send
someone to upgrade for the wrong reason. `terraform init` enforces the real floor exactly.

Only a `terraform { backend "s3" { … } }` block fires it. `aws_dynamodb_table` resources, variables
and module inputs of the same name are ordinary and are never matched.

---

## `cross-dialect-syntax` — band `verified`

**Asserts:** the files Terraform loads use OpenTofu-exclusive syntax **and** the files OpenTofu
loads use Terraform-exclusive syntax, so neither binary can parse this configuration — whichever one
the pipeline runs.

**Does not assert:** anything about a tree only *one* binary can apply. A repo of `.tf` files using
`terraform { encryption { … } }` is a perfectly normal OpenTofu repo — OpenTofu reads `.tf` natively
and `.tofu` is optional — so the rule stays silent there rather than guess which binary you run.

The loading rule this turns on is the one most people do not know: **`.tofu` shadows `.tf`.** With
`main.tf` and `main.tofu` in one directory, OpenTofu loads the `.tofu` and ignores the `.tf`
entirely; Terraform never reads `.tofu` at all. That is the documented way to ship a module both
binaries can apply, so the rule reasons about each binary's own *view* of the tree — a naive
"this repo mixes dialects" check would fire on exactly the authors who did the compatible thing.

The exclusive constructs, each taken from the upstream release notes rather than recall:

| Construct | Exclusive to | Since |
| --- | --- | --- |
| `terraform { encryption { … } }` — client-side state encryption | OpenTofu | 1.7 |
| `provider "x" { for_each = … }` — provider iteration | OpenTofu | 1.9 |
| `source = "oci://…"` — OCI registry module source | OpenTofu | 1.10 |
| `lifecycle { enabled = … }` — the `enabled` meta-argument | OpenTofu | 1.11 |
| top-level `action "…" "…" { … }` blocks | Terraform | 1.14 |
| `lifecycle { action_trigger { … } }` | Terraform | 1.14 |

A bare `enabled = …` resource argument is **never** matched. OpenTofu nested its meta-argument inside
`lifecycle` precisely so it could not collide with the hundreds of provider arguments already called
`enabled`; matching the bare form would flag valid configuration in both dialects.

The same construct list drives a **push-time guardrail**: a remediation that introduces syntax
exclusive to a binary the repository shows no sign of using is refused before the push. The test is
relative to what the repo already does — writing OpenTofu syntax into a demonstrably OpenTofu repo is
fine — so the gate never guesses a runner either.

---

## `shadowed-configuration-file` — band `advisory`

**Asserts:** two files in one directory share a base name across `.tf`/`.tofu`, and the loading rules
mean exactly one of them is read.

**Does not assert:** that this is a mistake. It is the documented way to ship one module both
binaries can apply. It is reported so that an edit landing in the file the runner ignores is a
*visible* risk rather than a silent no-op — the fix looks applied, the finding does not clear, and
nothing in the diff explains why.

---

## `deprecated-s3-bucket-argument` — band `verified`

**Asserts:** the installed AWS provider marks this `aws_s3_bucket` argument deprecated — or no longer
declares it at all — because the **provider v4 split** moved it to a standalone resource.

**Does not assert:** that the configuration is broken today, or that ArkWarden will fix it. A
deprecated argument still plans and applies.

Provider v4 took thirteen arguments off `aws_s3_bucket` and gave each one its own resource. It is the
largest breaking change in that provider's history, and inherited estates are still full of the old
form — because the old form keeps working: deprecated, warned about on every plan, one major away
from not working.

| Old argument on `aws_s3_bucket` | Replaced by |
| --- | --- |
| `acceleration_status` | `aws_s3_bucket_accelerate_configuration` |
| `acl` | `aws_s3_bucket_acl` |
| `cors_rule` | `aws_s3_bucket_cors_configuration` |
| `grant` | `aws_s3_bucket_acl` (via `access_control_policy`) |
| `lifecycle_rule` | `aws_s3_bucket_lifecycle_configuration` |
| `logging` | `aws_s3_bucket_logging` |
| `object_lock_configuration` | `aws_s3_bucket_object_lock_configuration` |
| `policy` | `aws_s3_bucket_policy` |
| `replication_configuration` | `aws_s3_bucket_replication_configuration` |
| `request_payer` | `aws_s3_bucket_request_payment_configuration` |
| `server_side_encryption_configuration` | `aws_s3_bucket_server_side_encryption_configuration` |
| `versioning` | `aws_s3_bucket_versioning` |
| `website` | `aws_s3_bucket_website_configuration` |

The mapping is taken from tfedit's `awsv4upgrade` filter set and its import-ID dictionary, and it is
the **only** thing taken from there. Whether an argument is deprecated is not read from this table —
it is read from the installed provider, for the same reason `secret-persisted-to-state` reads the
schema: on provider **v3** `versioning {}` is the only correct way to write it, and a finding there
would be telling someone to break a working configuration. Checked against hashicorp/aws 5.x, the
table and the provider's own deprecation flags agree exactly — thirteen for thirteen, no drift in
either direction.

### Severity split

| Case | Severity | Why |
| --- | --- | --- |
| Provider marks it **deprecated** | `medium` | Plans work and warn. The clock is running. |
| Provider no longer **declares** it | `high` | A later major removed it outright — this configuration cannot plan at all, which is a broken config rather than an ageing one. |

### Why detection only

Every other relocation this Action proves is a `moved {}` — a **state move**, expressible in
reviewable code and reversible by reverting the commit. This one is not. The v4 sub-resources are
**new state entries**, so the migration is an `import`, and rewriting the configuration without
importing would make the next apply *destroy* the setting and recreate it.

Worse, the import ID is not always derivable from the configuration. `aws_s3_bucket_acl` alone needs
`bucket,acl` or `bucket` depending on which of two mutually exclusive arguments is set, and several
take an `expected_bucket_owner` the configuration never mentions. tfedit — the tool that *does*
perform this rewrite — needs tfmigrate as a companion for exactly this reason.

So the rule reports precisely and offers no automated remediation. An equivalence claim we cannot
prove is worth less than no claim, and a remediation PR that imports the wrong ID adopts the wrong
object into state.

`object_lock_configuration` is the uneven one and the finding says so: `object_lock_enabled = "Enabled"`
becomes the **top-level** `object_lock_enabled = true` on the bucket — a string became a bool — while
only the `rule` block moves to the new resource.

### Theme lock

This rule is pinned to a single crosswalk theme (`patch-currency`). The finding has to quote
the argument it is about, and four of those argument names — `logging`, `policy`, `versioning`,
`server_side_encryption_configuration` — are other themes' signal words. Left to prose matching,
*"`logging` is deprecated"* would put a failed **audit-logging** control in front of an assessor,
when the logging is still configured and only its location has changed. Mis-attributing a control
claim is worse than citing nothing.

---

## `missing-required-version` / `missing-required-providers` / `unpinned-provider-version` / `unpinned-required-version` / `unpinned-module-version` — band `verified`

These were tflint's job, and tflint is **off by default** — so a repository with no version
constraints at all produced no finding on a default run. Promoting them makes them individually
addressable and independently suppressible, and drops the dependency on a scanner the customer may
not have licensed on.

| Rule | Fires when |
| --- | --- |
| `missing-required-version` | a root declares no `required_version` in any of its `.tf` files |
| `missing-required-providers` | a root declares no `required_providers` block |
| `unpinned-provider-version` | a declared provider has no `version`, or one admitting more than one major |
| `unpinned-required-version` | a root's `required_version` admits more than one Terraform major |
| `unpinned-module-version` | a registry `module {}` call has no `version`, or one admitting more than one major |

### Why `~> 5.0` is not reported

A pin is a constraint confined to **one major**. `~> 5.0` floats within major 5, which is the
ecosystem norm and is fine — flagging it would bury the cases that matter and teach people to stop
reading the rule. `>= 4.0`, `>= 4.0, < 6.0` and a missing `version` all admit more than one major,
so a later `init` can install a new major with no commit in the repository. That is the same test
the push guardrail applies when it refuses a constraint change, deliberately: one definition of
"pinned" across detection and enforcement, or the two disagree about the same file.

### The core CLI's constraint is held to the same boundary

`unpinned-required-version` applies the *same* `spansMajors` test to `required_version` that
`unpinned-provider-version` applies to a provider's. `>= 0.12` and `>= 1.5` are reported — a
`terraform` binary from a later major can rewrite state in a format the previous one cannot read,
which is not a difference a plan shows you beforehand. `~> 1.9` is not reported, for the reason
above: one major is a pin.

A non-string value is **not judged**. `required_version` is almost always a literal, but the
expression forms exist, and reporting one as unpinned would be asserting something about a value
this rule did not read.

### And the modules a codebase arrived with

`unpinned-module-version` applies that same `spansMajors` test to a registry `module {}` call. The
push guardrail already refuses a constraint a **run** widens or floats — but an inherited
`module { version = ">= 3.0" }` was never changed by any run, so no guard ever spoke about it, and a
codebase inherited rather than authored is exactly where one is likely to be sitting. A module's
major bump adds, renames and removes the resources it manages, so this is the constraint kind where
floating costs the most.

Git-sourced modules are not judged here: a `?ref=` pins by tag or SHA and has no major to cross.
That question is module **provenance**, and is reported there.

### Scope, and the fallback that matters

Reported per **root module**, not per directory. Terraform honours `required_version` in child
modules too, but a monorepo with twenty modules would produce twenty findings for one missing line.
A root is a directory that configures a provider or a backend — the test `discoverTerraformRoots`
already validated against real repositories.

That test classifies by what a directory *declares*, so it cannot see a root that declares neither —
and that absence is exactly the smell. Scoping it out would leave the rule silent on its worst
input. So when **no** directory in the tree looks like a root, every directory that declares
infrastructure and is not called as a module by another directory is treated as one. The finding
says which of the two routes it took, because *"it configures a provider"* is a false sentence
about a tree that configures nothing.

That classification lives in `classifyRootDirs` and is **shared** with the module-interface rules,
not re-derived. See their section for the contradiction that made it shared.

### Theme lock

All four are pinned to `patch-currency`, for the **opposite** reason to the S3 rule above: they do
not over-match, they match nothing. Their evidence talks about `required_version`,
`required_providers` and version constraints, none of which appear in any signal list — so without
a lock each finding would reach a compliance report citing no control at all. `patch-currency` is
the right home rather than the nearest: an unconstrained dependency is precisely a software-currency
control question (Cyber Essentials *Security Update Management*, CIS 7.3, NCSC Principle 5).

---

## `superseded-resource-type` — band `advisory`

The ecosystem replaced a resource type and the code did not follow. Three, deterministically:

| Written | Superseded by |
| --- | --- |
| `aws_launch_configuration` | `aws_launch_template` |
| `aws_elb` | `aws_lb` |
| `data "template_file"` | the built-in `templatefile()` function |

### Why a static list and not the provider schema

A superseded type is not a *deprecated* one: the provider still accepts all three, so nothing in
the schema marks them. Deprecation in this ecosystem is announced in documentation and release
notes, which no schema read can reach. A hand-maintained list of three is honest about that — it
says exactly what it knows, and a type it has never heard of produces no finding rather than a
guess. Verified against the current AWS provider documentation when written; extending it is a
one-line change with a test.

### Why advisory, and why detection only

Every one of these is a **replacement**, not a rewrite: swapping `aws_elb` for `aws_lb` destroys
the load balancer and creates a different one, and `template_file` → `templatefile()` changes
where the rendering happens. So the rule reports and the ModernizeDeprecated flow cites the rule id
rather than reading the tree for itself — but no automatic fix is offered, because there is no
behaviour-preserving one. The same reasoning as `deprecated-s3-bucket-argument`, and the same
stopping point.

Theme-locked to `patch-currency`, in the same sense as the S3 v4-split rule: the ecosystem moved,
the code did not.

---

## `legacy-interpolation` / `legacy-block-assignment` — band `advisory`

Two HCL 0.11 forms that modern Terraform still accepts and still evaluates identically:

```hcl
bucket = "${var.name}"   # legacy-interpolation      → bucket = var.name
vars {                   # legacy-block-assignment   → vars = {
  a = 1
}
```

The detector is not new — it is the same `scanNormalizations` that backs
`terraform_normalization_candidates`, the Refactor verb's companion to module extraction.
Promoting it to rules is what makes each form individually addressable, suppressible and
reportable; the tool and the rules cannot disagree about a file because there is one detector.

### It stays quiet about anything `terraform fmt` already fixes

Measured against Terraform 1.15.8, not assumed. `fmt` unwraps a redundant interpolation when it is
the entire right-hand side of an attribute assignment **in a block body** — top level or inside a
nested block — and leaves every other position alone:

| Position | `terraform fmt` | Reported |
| --- | --- | --- |
| `top_level = "${var.a}"` | rewrites | no |
| `nested_block { inner = "${e}" }` | rewrites | no |
| `in_list = ["${var.b}"]` | leaves | **yes** |
| `in_map = { k = "${var.c}" }` | leaves | **yes** |
| `in_call = length("${var.d}")` | leaves | **yes** |
| `in_ternary = c ? "${var.g}" : ""` | leaves | **yes** |

Reporting the ones fmt fixes would claim credit for the formatter's work and inflate the violation
count the standards report renders. It is the same principle that descoped block ordering to `fmt`.

The **detector** still returns both — `terraform_normalization_candidates` should propose the whole
cleanup in one pass, and there is no reason to leave half of it for a later `fmt`. Only the **rule**
filters. Each site carries a `position` of `fmt-rewrites` or `fmt-leaves`.

### One finding per site

Like every other rule in the pack. This shipped as one-per-file first, justified by volume — and once
the fmt-reachable positions are excluded that argument mostly evaporates. What is left is the handful
of places inside map literals, lists, calls and conditionals a formatter will never touch, and a
reviewer wants the exact lines.

### Why advisory, not verified

`"${expr}"` has never stopped working and carries no deprecation date. The *fact* is code-verified;
*"this is a defect"* is a judgement, and a `medium` here would let a style preference gate a push.

### What it will not report

`"${a}-${b}"` and any other partial template, where the quotes are load-bearing.
`"${literal}"`, an escaped non-interpolation. Comments and heredocs. Anything `terraform fmt`
reaches, per the table above. And for the block form, only the small set of arguments known to be
maps (`config`, `vars`) — the trade is missed instances, never false ones.

`legacy-block-assignment` is never filtered by position: `fmt` does not add the missing `=`, and on
modern Terraform the block form does not parse at all, so there is nothing for a formatter to reach.

---

## `untyped-variable` / `undocumented-variable` / `undocumented-output` — band `advisory`

A module's public interface: whether its variables declare a `type`, and whether its variables and
outputs carry a `description`. The parse is `parseModuleInterfaceSites` — the same
`variable`/`output` reader `terraform_module_interface` and the Terratest generator use, so a rule
and a generated `module` block can never disagree about what a module's interface *is*.

### The three are not scoped the same way, on purpose

| Rule | Scope | Why |
| --- | --- | --- |
| `undocumented-variable`, `undocumented-output` | modules only | A `description` exists for a **consumer** — the person reading the published interface, the generated README, the editor tooltip. A root module has no consumer: its variables come from `.tfvars` and CI. Reporting them asks for prose nobody opens. |
| `untyped-variable` | everywhere, roots included | A `type` is not documentation, it is a validation contract, and it fails a bad value at plan time whether that value arrived from a calling module or a `.tfvars` file. Scoping it to modules would have been the tidier symmetry and the wrong rule. |

### One definition of "root", shared

A directory is a module here when it is **not** a root, by `classifyRootDirs` — the same
classification the version-requirement rules use.

That sharing is a fix, not tidiness. These rules first decided "module" for themselves by testing
for the *absence* of a provider configuration, which called `fixtures/terraform-bad` a module at the
same moment the version rules called it a root, and reported its variables as an undocumented public
interface nobody consumes. Both tests were defensible alone; having two of them was the defect.

### One finding per directory

Same reasoning as the file-level aggregation above, and the same reasoning that scopes the
version-requirement rules to roots: a monorepo with twenty modules and ten variables each would emit
two hundred findings for one afternoon's work. The directory is also the unit the fix happens in —
nobody documents one variable. The anchor is the first offending declaration, so the finding still
lands on a real line, and the evidence lists the names (capped at eight, then *"and N more"*).

### No control citation, deliberately

These five style rules are the one group that maps to **no** crosswalk theme. A style finding is
about the form of the code, and no control framework has anything to say about a missing
`description`; forcing a citation would put NCSC Principle 5 on it, which is exactly the spurious
mapping an empty result is better than. `nativeRules.test.ts` inverts its usual assertion for
`category: "style"` and requires that they map to nothing — so a style rule whose wording drifts into
matching `encryption-at-rest` fails the gate and forces a decision, rather than quietly inheriting a
theme it did not earn. A second gate keeps every style rule in the `advisory` band, because that
exemption is only defensible while such a finding can never present as a `fail`.

---

## `repeated-literal` — band `advisory`

A string written as a VALUE the same way often enough in one directory that it should be a `local`.
The point is not tidiness: a region, an account id or a naming prefix written six times gets changed
in five of them, and the sixth is a silent defect nothing else looks for. A `local` makes the sixth
impossible.

### Three exclusions carry all the weight

| Excluded | Why |
| --- | --- |
| Block labels and map keys | `resource "aws_s3_bucket" "a"` repeats the type in every repo on earth. It is a name, not a constant. Only strings in **value** position count — the right of an `=`, a list element, a call argument. |
| Everything inside `terraform { }` | `required_version`, `required_providers` and `backend` forbid expressions outright. `version = local.aws_version` does not load. This is a **correctness** exclusion, not a taste one. |
| Strings containing an interpolation | `"${var.env}-data"` is already an expression. What repeats is the template, and hoisting a template gives you the same string again. |

Comments, heredoc bodies, strings under three characters and values like `"true"` / `"/"` are skipped
too — a one-character string costs more to read as `local.x` than written out.

### Scoped per directory, because that is a `local`'s scope

A value appearing once in each of twelve environment roots is twelve one-shot values, not a
repetition. Hoisting across roots needs a shared module or a variable, which is a far larger
suggestion than this rule is entitled to make. Within a directory it **does** count across files:
splitting `main.tf` from `buckets.tf` is ordinary, and a per-file count would miss the repetition
that matters most.

### The threshold, and why it is not two

Default **3**, settable with the `repeated_literal_threshold` input or in `.arkwarden.yml`. Two
matching strings are as often a coincidence as a constant, and a rule that fires on coincidences is
one people switch off — which costs more than the findings it would have made. A value below 2 is
refused and falls back to the default; a threshold of 1 makes every string in the repo a finding.

The key is classified **gate-relevant**, so on a pull request it is read from the base ref rather
than the PR's own head. Raising it hides findings, and "can hide a finding" — not "can hide a
*gating* finding" — is the test that classification has to pass.

## `identifier-style` — band `advisory`, off by default

A `resource`, `data` or `module` label that is not lower-case words joined by underscores, or that
contains its own type (`resource "aws_instance" "aws_instance_web"`). HashiCorp's style guide,
Google Cloud's Terraform best practices and AWS Prescriptive Guidance all publish the same style.

### Off until the repository opts in

Set `identifier_style: snake_case` (the action input or `.arkwarden.yml`). A first scan of an
inherited estate would otherwise report most of its resources, and a team with a house style of its
own has done nothing wrong. While it is off the rule reports nothing, and the standards report leaves
it out of every list rather than counting its silence as conforming. The key is **gate-relevant**: a
pull request cannot turn it off for its own run.

### The fix is a rename the plan proves

A label is the state address, so renaming it alone would plan a destroy and a create. Each finding
names the new label and the `moved {}` block that carries the state across (Terraform 1.1+,
OpenTofu 1.6+):

```hcl
resource "aws_instance" "web_server" { … }

moved {
  from = aws_instance.WebServer
  to   = aws_instance.web_server
}
```

The plan must show no change; the destroy/replace guardrail refuses one that does. A data source
holds no state to move, so its rename needs no `moved {}` block. A suggestion is withheld when it
would collide with a label already used in the directory, or with another suggestion.

### What it does not judge

Variable and output names: they are a module's interface, and callers, `.tfvars` files and
`terraform_remote_state` readers use them, so a rename breaks code this scan cannot see. Nor cloud
resource names (the `name` argument), which are a different question: renaming those usually
replaces the resource.

---

## `name-invalid` (band `verified`) and `name-off-convention` (band `advisory`), off by default

Both read the cloud name a resource is given, which is a different thing from the Terraform label
`identifier-style` judges. They cover Azure, Google Cloud and AWS, from
[`@arkwarden/nomenclature`](https://github.com/arkwarden-io/arkwarden-nomenclature), with one entry
per `azurerm`, `google` and `aws` resource type:

- for Azure, the lengths, characters and abbreviations Microsoft publishes;
- for Google Cloud, the rules Google's API reference states and the abbreviations in Google's
  enterprise foundations blueprint;
- for AWS, the lengths and patterns AWS's API models state, with a few corrected from AWS's
  documentation where the model is wrong or silent (an S3 bucket name, a load balancer name). AWS
  publishes no abbreviations.

The cloud name is usually the `name` argument. Some Google types hold it elsewhere: `project_id` for
a project, `account_id` for a service account, `role_id` for a custom role. So do some AWS types:
`bucket` for an S3 bucket, `function_name` for a Lambda function. The data says which argument to
read for each type. An AWS resource named only by its `Name` tag, such as an EC2 instance, a VPC or a
subnet, has no published rule, so `name-invalid` never reads it. `name-off-convention` reads its
`Name` tag instead: see below.

### Off until the repository opts in

Both run only when `.arkwarden.yml` has a `naming:` block:

```yaml
naming:
  preset: [azure-caf, google-blueprint]                   # each vendor's abbreviations
  pattern: "{abbr}-{workload}-{env}-{region}-{instance}"  # or the team's own convention
  env: [dev, test, prod]
  regions: { uksouth: uks, westeurope: weu, europe-west2: ew2 }
  exempt: ["azurerm_resource_group.legacy_*"]
```

`naming: {}` turns on `name-invalid` alone. `name-off-convention` also needs a `preset` or a
`pattern`. `preset` takes one preset or a list, and each applies only to its own cloud's resources.
A pattern takes:

- `{abbr}`: the vendor's abbreviation for the type;
- `{workload}`: any word;
- `{env}`: one of `env`, or any word;
- `{region}`: the code `regions` gives the resource's `location` (or, for Google and AWS, `region`), or any
  code listed;
- `{instance}`: digits. Where the vendor allows no dashes, as for
a storage account, the same words run together also match. `exempt` takes resource addresses, exact
or ending in `*`.

The block has no action input. On a pull request it is read from the base ref, like the other keys
that can hide a finding, so a change cannot switch the rules off for its own review.

### A name a variable builds: read from the supplied plan

Source holds only the literal names. A name built from `var.env` or `format()` is a value only a plan
knows, so when the workflow supplies a `terraform show -json` plan, both rules judge the planned name too.
The plan is an input the workflow provides, the way the policy gate and `detect_plan_drift` take theirs:
ArkWarden never runs a plan for this, and `terraform_plan` stores none.

- **Where it is read from.** `$ARKWARDEN_PLAN_JSON_PATH` (the same variable `detect_plan_drift` reads; hand it a
  [redacted plan](configuration.md#zero-credential-ingestion-paths)), or else a `plan.json` / `tfplan.json` in the workspace
  that git does not track. A plan committed to the repository is ignored, because a pull request could otherwise
  supply a plan whose names all pass. A file over 64 MiB, or one that is not a plan, is ignored with a warning.
  Nothing is read without a `naming:` block. The plan is read once per run: the scan, the standards report and the
  verification re-scan all judge that same plan.
- **What it judges.** Only the resources the plan creates (a create, or the create half of a replacement), whose
  type the data covers and whose name argument in source is not a literal: the planned value is checked by the
  same rules and the same convention. An update, a delete, a no-op and a data source are not judged. Nor is a
  value the plan marks unknown, hides behind a redaction marker, or marks sensitive (`after_sensitive`): an
  unredacted plan still holds a name taken from a sensitive variable, and it is never quoted into a finding. Nor
  is a replacement whose existing resource already holds the same name: it exists under that name, and the name is
  not what replaces it. A literal name stays the source scan's, so no name is reported twice. The source scan
  alone cannot judge a name built from variables, locals or functions; with a plan it is judged, and without one
  it is skipped.
- **Where it reports.** At the name argument of the resource block the plan address maps to, through its module
  calls and without the `count` / `for_each` key. A `for_each` or `count` that plans many instances from one block
  gets one finding, naming the first instance, listing a few more and counting the rest; the evidence names the
  instance address and says the value comes from the plan. The plan does not say which root module it is of, so an
  address is placed only when exactly one block fits. Where the same `type.label` is declared in more than one
  place, the block must also agree with the plan on every literal argument it writes; where it is the only one, an
  argument edited since the plan was made does not matter.
- **What it will not guess.** An address that maps to no block (a label renamed or removed since the plan was
  made, a module outside the repository), to more than one (the same address in two root modules), or to a block
  that disagrees with the plan where others share its `type.label`, is never reported at a file that may be wrong.
  It is reported as a coverage gap, `plan-names-unplaced`: the scan lists the addresses it could not place, the
  standards report marks the two cloud-name rules inconclusive rather than conforming, and a re-scan cannot call a
  finding fixed on the strength of its absence.
- **How it clears.** A finding clears only when the name changed. Writing the name as a literal that meets the
  rule moves the block to the source scan, which judges it. A change to what feeds the name, such as a variable
  default, is shown only by a plan made after it: handing the verification the same plan again keeps the finding.
  Editing another argument of the block leaves it where it was. Renaming the block's label leaves it unplaced, as
  above, never fixed.
- **On a pull request.** The base is scanned with the same plan, so a name the pull request did not touch (the
  resource already exists in the base with a name its variables build) is unchanged, and only a resource the base
  lacks, or whose name it wrote as a literal, is introduced by the pull request. This holds on a full-scope review
  as on a diff-scope one.
- **`exempt`.** The source scan matches an entry against the resource's `type.label`, with no module path and no
  index. The plan pass tries three forms of the same resource: `type.label` (so `azurerm_storage_account.legacy_*`
  also exempts a resource of that label inside a module), the full plan address with its instance key and module
  path (`module.net["a"].azurerm_storage_account.sa[0]`), and that address without the instance keys
  (`module.net.azurerm_storage_account.sa`). An entry is an exact address, or a prefix ending in `*`. Exempt the
  module path to exempt one module's resource only.

### `name-invalid`: a name the cloud refuses

A literal name (or, from a supplied plan, a planned one) that breaks the length or character rule the vendor publishes for its type. The cloud
refuses it when the resource is created, so that apply fails. It is `verified` because the claim
is not a judgement: the vendor publishes the rule and the cloud enforces it. Whether renaming is
free depends on whether the resource exists, which source cannot say. A name that predates the
vendor's rule (a legacy S3 bucket such as `My_Legacy_Bucket`) was accepted when the resource was
made, and renaming it replaces the resource; the hint says so and points at `naming.exempt`. The
band stays `verified` because the cloud refuses the name either way. A supplied plan does know: it
skips a replacement whose existing resource already holds the same name, and for a resource it
creates, a rename replaces nothing. Where Google states a rule only in words that do not reduce to a
pattern, only the length is checked. So it is for an AWS pattern that cannot run the same way in
every regular-expression engine; the data's report lists them. It cites `change-control` for the reason the dialect rules do: the declared
baseline cannot be deployed as written.

### `name-off-convention`: a name the team's convention does not allow

With `preset: azure-caf`, the name must contain Microsoft's abbreviation for the type as one of its
dash-separated words (`kv-app-prod`, `app-prod-kv`), or start with it when it has no separators
(`stappprod001`). The order of the other words is not judged. Where the abbreviation depends on the
resource's arguments (`kind = "OpenAI"` makes a cognitive account `oai`), the arguments decide.
`preset: google-blueprint` does the same for Google types with the blueprint's abbreviations
(`bkt-logs-prod`, `vpc-shared-prod`, `sa-deployer`). A type that only edits part of another
resource, such as a Cloud Router NAT, carries no abbreviation, so it is not judged. AWS publishes no
abbreviations, so no preset applies to AWS types, and a pattern with `{abbr}` skips them; a pattern
without it (`{workload}-{env}-{region}`) applies to them like any other.

An AWS type named only by its `Name` tag (`aws_instance`, `aws_vpc`, `aws_subnet`: 287 types) is
judged by a `pattern` alone, and only when the pattern has no `{abbr}`. The rule reads the `Name` key
of a `tags = { ... }` map written out in the resource, quoted (`"Name"`) or not, and reports at that
key's line. It skips a `tags` value that is `merge()`, a local or a variable, a `Name` that is not a
literal string (a variable, or a string with `${...}` in it), and a `Name` given twice. A `preset` does
not apply. Changing a `Name` tag usually updates the resource in place, so the finding's hint says
what else may look the resource up by that name rather than warning of a replacement.

It is `advisory` and `style`: a convention is the team's choice. Renaming an existing cloud resource
usually destroys and recreates it, so the finding is a fix only while the plan shows the resource as
new; a plan that shows a replacement must not go ahead. For a resource that already exists, add its
address to `exempt`.

### What neither judges

A name built from variables, locals or functions, when no plan is supplied: the source scan reads literals
only, and the value is known at plan time ([above](#a-name-a-variable-builds-read-from-the-supplied-plan)).
A resource the supplied plan updates rather than creates, a replacement that keeps the name its resource already has, and a value the plan leaves unknown or marks sensitive. A planned name whose address maps to no single block in source: it is a coverage gap, not a pass. Resource types for which the vendor publishes no rule or no abbreviation: an unknown is
never reported as a pass or a failure. Whether a name is unique where it must be (globally, for a
storage account): only the apply can say.

## Supply-chain rules — the HashiCorp breach of 5 December 2026

On 5 December 2026 two HashiCorp bot accounts pushed secret-stealing workflows to twelve HashiCorp
repositories — terraform-provider-aws, -azurerm, -google, very likely -hcp, vault, packer and others. The
leaked credentials apparently include HashiCorp's **release signing key** and the **Terraform Registry sync
token**. No tampered release has been found. The exposure is the next one: a release that is correctly
signed and still hostile. HashiCorp has urged users to pause updates. Sources: HashiCorp's own bulletin,
[HCSEC-2026-64](https://discuss.hashicorp.com/t/hcsec-2026-64-security-update-regarding-hashicorp-ci-systems/78844),
then [Aikido](https://www.aikido.dev/blog/stolen-hashicorp-release-keys-users-at-risk),
[StepSecurity's timeline](https://www.stepsecurity.io/blog/hashicorp-ci-bot-compromise-timeline) and
[The Hacker News on HashiCorp's guidance](https://thehackernews.com/2026/12/hashicorp-urges-users-to-pause.html).
Every finding below cites them in its help text.

None of these rules says a release **is** hostile. They flag the ways a repository would install one
without a person looking, and the one place a lock file already records a release from after the breach.
The last releases before the compromise, which the verified rule is built on, were aws 6.75.0 and azurerm
5.16.0 (3 December), google and google-beta 8.12.0 (17 November) and hcp 0.115.0 (22 October).

All seven are on by default. Roots only where a rule is about Terraform source: a child module legitimately
declares the range it supports and has no lock file of its own.

### `provider-version-range` — band `advisory`

**Asserts:** a root's `required_providers` constrains a provider to a range inside one major (`~> 6.0`,
`>= 6.1, < 6.5`) rather than an exact version, **and** the root has no `.terraform.lock.hcl` entry for
that provider, so the next `init` installs whichever release in the range is newest that day.

**Does not assert:** that a range is wrong. With a committed lock file a range is the ecosystem norm — the
constraint is the policy for taking updates, the lock file is what pins the exact release and its checksums —
so a provider the root's own lock file records is **never** reported. A constraint that crosses a major is
`unpinned-provider-version`'s and is not reported twice; a child module is not a root.

**Silence is not a pass** when the walk for lock files was cut short: the rule reports nothing and the
`missing-provider-lock-file` coverage gap says why.

### `missing-provider-lock-file` — band `advisory`

**Asserts:** a root that uses providers has no `.terraform.lock.hcl` beside it, so nothing in the repository
records which provider release was reviewed or its checksums.

**Does not assert:** that no lock file exists anywhere. Terragrunt generates it in a cache directory, and some
pipelines generate it per run or keep it out of git on purpose — an advisory because those are decisions the
repository cannot show. Suppress it with the reason when that is yours. A root that uses no provider (only
`terraform_data`) needs none. If the walk stopped at its file or depth limit the rule reports a coverage gap
instead of a missing file.

### `single-platform-lock-file` — band `advisory`

**Asserts:** at least one provider entry in a lock file carries at most one `h1:` hash and at most one `zh:`
hash, so its checksums cover one platform: a runner on another platform installs a package the lock file has no
checksum for, which `init` then records without review, or rejects under `-lockfile=readonly`. One finding per
lock file, naming the entries.

**Does not assert:** that the lock file is wrong for a team that runs one platform everywhere. An entry from the
registry normally carries one `h1:` and many `zh:` hashes and is not reported; neither is one extended with
`terraform providers lock -platform=…` for several platforms.

### `ci-init-upgrade` — band `review-required`

**Asserts:** a CI pipeline file runs `terraform init -upgrade` (or `tofu`, or `terragrunt`, or sets
`TF_CLI_ARGS_init` to include it). That ignores the lock file and installs the newest release every provider
constraint admits, on every run. Read from `.github/workflows/*.yml`, `.gitlab-ci.yml`,
`azure-pipelines.yml` and `.azure-pipelines/`, `bitbucket-pipelines.yml`, `.circleci/config.yml`,
`Jenkinsfile`, `buildspec.yml`, `.buildkite/pipeline.yml` and `cloudbuild.y(a)ml`; commented-out lines and
`-upgrade=false` are not reported, and a command continued over lines with `\` is read as one. Global flags and
wrapper subcommands before `init` are looked through (`terragrunt run-all init -upgrade`,
`terragrunt run -- init -upgrade`, `terraform -chdir dir init -upgrade`, `-chdir=dir`, `--upgrade`,
`-upgrade=true`), as is `TF_CLI_ARGS` / `TF_CLI_ARGS_init` set to `-upgrade` with `:` or `=` and any spacing or quotes.

**Silence is not a pass** when the scan did not read everything: a logical line longer than 64 KiB (or more
than 1,024 continued lines), a pipeline file over 512 KiB, or pipeline files beyond a total budget of 8 MiB.
The rule then reports a coverage gap naming the files, and the standards report marks it inconclusive.

**Does not assert:** that the step is wrong. A scheduled job that runs `-upgrade` without credentials and opens
a pull request carrying the new lock file is the sanctioned way to take updates — which is why this is
`review-required`, a governance question, and not a verified violation.

### `auto-merged-provider-updates` — band `review-required`

**Asserts:** either a Renovate configuration enables `automerge` for Terraform provider updates, or a GitHub
workflow merges Dependabot pull requests automatically while `dependabot.yml` has the `terraform` (or
`opentofu`) ecosystem enabled — and neither waits seven days or more.

**Does not assert:** that a hostile release has been merged, or that auto-merge is wrong in general. Renovate
rules scoped to another manager or datasource (`matchManagers: ["npm"]`, `matchDepTypes`,
`matchDatasources: ["docker"]`) are not reported, a later rule that switches `automerge` back off for
Terraform wins, and a `minimumReleaseAge` (or `stabilityDays`) of seven days or more, or a Dependabot
`cooldown` of seven days or more, clears the finding. A workflow that scopes itself by
`steps.<id>.outputs.package-ecosystem` is not judged: what it merges is not knowable from here. Dependabot
itself has no auto-merge setting, so the Dependabot half reads the workflow that does the merging.

### `lock-file-post-breach-release` — band `verified`

**Asserts:** a lock file pins a `hashicorp/*` provider at a version **above the last release HashiCorp
published before the breach** — aws 6.75.0, azurerm 5.16.0, google and google-beta 8.12.0, hcp 0.115.0. Those
are the last releases before the compromise, so a higher version was published on or after the day the signing
key was stolen and its signature no longer proves it came from HashiCorp's own pipeline. Severity `high`, one
finding per entry, anchored on the entry.

**Does not assert:** that the release is malicious — none has been found — or anything about a provider outside
that table: the only dates used are the ones shipped here, so no other provider is ever reported by this rule.
It is the one rule here that reads as a `fail`, because the evidence is in the repository: the lock file and a
table of dates.

### `lock-file-changed-after-breach` — band `advisory`

**Asserts:** git's last commit to a lock file is dated on or after 5 December 2026, and the file pins
`hashicorp/*` providers whose release dates are not shipped here (anything outside the five above), so one of
them may have been refreshed after the breach. One finding per lock file, naming each entry to check.

**Does not assert:** that any entry is a post-breach release: the commit may have touched another provider, and
the file's history is the only evidence. A lock file git cannot date, or last committed before 5 December, is
never reported.

### Taking the finding off

Most of these have a legitimate form. Suppress with a reason, as for any native finding (below). The real
remedies are: commit a lock file and run `init` with `-lockfile=readonly` in CI; keep `init -upgrade` for a
scheduled job that opens a pull request; give the bot a seven-day wait (`minimumReleaseAge: "7 days"` in
Renovate, `cooldown: { default-days: 7 }` in Dependabot); and pin a lock entry that landed after the breach
back to the release before it until HashiCorp confirms its keys are rotated.

---

## Compliance mapping

Twenty-three of the thirty-one map through the crosswalk like any other finding; the eight `style` rules
deliberately map to nothing, for the reason their own section gives. `hardcoded-secret-argument`,
`secret-persisted-to-state` and `committed-state-file` all land on the existing `secrets-management`
theme (`IA-5`, `IA-5(7)`, `SC-12`, `SC-28`) — the credential is in git, the value reaches state, the
state reaches git; the two governance rules
land on `change-control` (`CM-2`, `CM-3`, `CM-4`, `CM-5`), as do the two dialect rules and `name-invalid` — a tree no
binary can apply, a file the runner never loads and a name the cloud refuses are all cases where the declared baseline is
not what gets deployed; `deprecated-state-locking`, `deprecated-s3-bucket-argument`, `superseded-resource-type` and the
four version-requirement rules all land on `patch-currency` (`SI-2`, `SA-22`) — a mechanism with an
announced end date is exactly what `SA-22` (unsupported components) is for, and a dependency whose
version you do not control is the same question asked earlier. Six of those seven are pinned to the
theme rather than matched into it, for the two opposite reasons their own sections give. Each fans
out to CSF 2.0, the DORA RTS and the NCSC CAF automatically through the 800-53 spine.

The seven supply-chain rules below map too. `provider-version-range`, `missing-provider-lock-file`,
`single-platform-lock-file`, `lock-file-post-breach-release` and `lock-file-changed-after-breach` are pinned to
`patch-currency` (`SI-2`, `SA-22`): is the version of what you depend on under your control. `ci-init-upgrade` and
`auto-merged-provider-updates` are pinned to `change-control` (`CM-2` to `CM-5`): a change reaches the
deployed baseline with no commit or no reviewer.

`legacy-interpolation`, `legacy-block-assignment`, `untyped-variable`, `undocumented-variable`,
`undocumented-output`, `repeated-literal`, `identifier-style` and `name-off-convention` cite no control, and the registry test asserts that
they cite none.

`change-control` maps to **no** UK starter-pack control: Cyber Essentials and the NCSC Cloud Security
Principles are technical-configuration frameworks, and mis-attributing a change-control claim to one
of them would be worse than citing nothing.

## Suppressing a native finding

The standard inline directive works, in either the namespaced or bare form:

```hcl
# arkwarden:ignore:arkwarden:dynamic-destroy-protection: protection is set per-environment in tfvars
# arkwarden:ignore:dynamic-destroy-protection: protection is set per-environment in tfvars
```

A reason is mandatory, as everywhere else.

On a pull-request review the directive takes effect once it is merged: one the pull request itself adds does
not silence the finding it sits above in that review (the finding counts as introduced, and the gate reports
the added directive as a coverage gap), the same rule that applies to a waiver in `.arkwarden.yml`.
A scanner's own skip comment that the pull request adds (`#checkov:skip=…`, `#trivy:ignore:…`) is
treated the same way: the finding it hid is raised again as an open one. One the target branch already
has, on the same resource for the same check id, keeps working even if its justification is reworded (see
[configuration](configuration.md#arkwardenyml-on-a-pull-request-gate-keys-come-from-the-base-ref)).

## Coverage gaps

The governance rules need only the source text, so they always run. **Two** rules need the provider
schema — `secret-persisted-to-state` and `deprecated-s3-bucket-argument` — and they go blind
together, because it is the same one input. When it is unavailable (the directory is not
`terraform init`-ed, or Terraform is not installed) neither runs, and the scan reports
`arkwarden:provider-schema` as an explicit **inconclusive** entry in the verification summary
rather than folding it into a silent "found nothing". The gap is named for the shared precondition
rather than for one rule: naming only `write-only` understated the blindness the moment the second
rule landed.
