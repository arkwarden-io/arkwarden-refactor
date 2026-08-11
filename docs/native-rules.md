# The native rule pack

Almost everything Infraweaver reports is normalised out of somebody else's scanner — Trivy, Checkov,
tflint. That is deliberate: re-implementing Checkov would produce worse Checkov.

Six findings are the exception, because no upstream scanner can produce them. They carry
`source: infraweaver` and a `rule_id` of `infraweaver:<rule>`, and they behave like any other concern —
grouped, severity-gated, suppressible, emitted to SARIF and the evidence bundle, re-derived on every
scan so the ✗→✓ verification loop and `fix_memory` work unchanged.

Source of truth: [`src/mcp/terraform/nativeRules.ts`](../src/mcp/terraform/nativeRules.ts).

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

## Compliance mapping

All six map through the crosswalk like any other finding. `secret-persisted-to-state` lands on the
existing `secrets-management` theme (`IA-5`, `IA-5(7)`, `SC-12`, `SC-28`); the two governance rules
land on `change-control` (`CM-2`, `CM-3`, `CM-4`, `CM-5`), as do the two dialect rules — a tree no
binary can apply, and a file the runner never loads, are both cases where the declared baseline is
not what gets deployed; `deprecated-state-locking` lands on
`patch-currency` (`SI-2`, `SA-22`) — a mechanism with an announced end date is exactly what `SA-22`
(unsupported components) is for. Each fans out to CSF 2.0, the DORA RTS and the NCSC CAF
automatically through the 800-53 spine.

`change-control` maps to **no** UK starter-pack control: Cyber Essentials and the NCSC Cloud Security
Principles are technical-configuration frameworks, and mis-attributing a change-control claim to one
of them would be worse than citing nothing.

## Suppressing a native finding

The standard inline directive works, in either the namespaced or bare form:

```hcl
# infraweaver:ignore:infraweaver:dynamic-destroy-protection: protection is set per-environment in tfvars
# infraweaver:ignore:dynamic-destroy-protection: protection is set per-environment in tfvars
```

A reason is mandatory, as everywhere else.

## Coverage gaps

The governance rules need only the source text, so they always run. The persisted-secret rule needs
the provider schema; when that is unavailable (the directory is not `terraform init`-ed, or
Terraform is not installed) it does not run, and the scan reports `infraweaver:write-only` as an
explicit **inconclusive** entry in the verification summary rather than folding it into a silent
"found nothing".
