<!-- markdownlint-disable MD013 -->

# Authoring policy from a written standard

Your compliance team has a standard. It is prose: *"All data at rest in object storage shall be
encrypted using AES-256."* Turning that into something CI can enforce normally means finding an
engineer who writes Rego. `policy_author` removes that step without removing the review.

Paired with [`policy_check`](tools.md), which runs the result: **author here, enforce there.**

## What it will not do

It will not let a model write Rego freely, and that is the whole design.

Rego's worst failure mode is silent. A rule that references a field the plan JSON does not have is
not an error — it is *vacuously satisfied*. It never denies. A generated policy that looks enforced
and passes everything is worse than no policy at all, because a control owner will tick the box, and
nothing in the diff shows the problem.

So the model's job is reduced to filling in a **closed rule spec**: one resource type, one attribute
path, one operator from a fixed set. Everything after that is a deterministic function of the spec —
the same spec always produces the same bytes.

## The three fixtures

Before it emits anything, the tool builds three mocks from the spec and evaluates the rule against
them **in process**:

| Fixture | Shape | Must conclude |
| --- | --- | --- |
| `compliant` | the attribute set to a satisfying value | pass |
| `violating` | the attribute set to a non-satisfying value | violation |
| `absent` | the attribute not set at all | whatever `when_absent` says |

A spec that disagrees with its own fixtures is **refused**, and so is one that denies *none* of
them. That second check is the important one: it is what catches the rule that can never fire.

## `when_absent` — the field to think about

There is no safe default here, so there is no default.

```text
acl != "public-read"        on a bucket with no acl  →  compliant (the default is private)
sse_algorithm == "AES256"   on a bucket with no encryption block  →  violation
```

Same shape, opposite answer. Only the standard's author knows which one is meant, so the spec states
it, the self-test exercises it, and the reviewing human sees it on the fixture table.

## Worked example

Requirement: *"All data at rest in object storage shall be encrypted using AES-256."*

The spec the agent fills in:

```json
{
  "id": "s3-encryption-aes256",
  "title": "S3 buckets must use AES256 server-side encryption",
  "source_requirement": "All data at rest in object storage shall be encrypted using AES-256.",
  "resource_type": "aws_s3_bucket",
  "attribute": "server_side_encryption_configuration.rule.sse_algorithm",
  "operator": "equals",
  "value": "AES256",
  "when_absent": "violation",
  "severity": "high",
  "theme": "encryption-at-rest",
  "message": "set sse_algorithm to AES256 on every encryption rule"
}
```

`source_requirement` is not decoration — it is the audit trail from prose to policy, and it is
carried verbatim into the header of every emitted file. If the standard does not say it, the rule
should not exist.

You get back four files (plus the controls, below):

| File | What it is |
| --- | --- |
| `policy/s3-encryption-aes256.rego` | the enforceable artifact — `policy_check` runs it via conftest |
| `policy/s3-encryption-aes256.fixture.plan.json` | the three fixtures as `terraform show -json` output |
| `s3-encryption-aes256.policy.hcl` | HashiCorp tfpolicy, for an HCP pipeline |
| `s3-encryption-aes256.policytest.hcl` | the same fixtures as tfpolicy mocks |

Nothing is written to disk. The tool returns content; a human commits it.

## Verify it yourself

The tool self-tested the rule's **semantics**. It did not *execute* the emitted text — Infraweaver
bundles neither OPA nor tfpolicy, so it says so (`asserts` / `does_not_assert`) rather than implying
otherwise. Closing that gap is two commands:

```bash
# the Rego, against the generated plan fixture
conftest test -p policy policy/s3-encryption-aes256.fixture.plan.json

# the tfpolicy dialect
tfpolicy validate --policy=./s3-encryption-aes256.policy.hcl
tfpolicy test --policies=. --tests=.
```

Once the Rego is committed under `policy/`, `policy_check` picks it up on every run with no further
configuration.

## The control citation comes from the reviewed table

The spec names a **theme**, not a control. The controls are then looked up through the same
[compliance crosswalk](https://infraweaver.dev/docs/compliance) every other finding uses — the 800-53
spine plus the CSF 2.0 and DORA RTS layers riding on it.

That is deliberate: a generated rule does not get to invent a control mapping. `encryption-at-rest`
resolves to SC-28 / SC-28(1) / SC-12 / SC-13 and the layer requirements anchored to them, because
the reviewed table says so. A theme outside that table is a validation error, not a new theme.

So authoring a rule and citing a national control are one step, not two.

## Fidelity, stated rather than assumed

Two differences between the Rego and the tfpolicy output are real, and both are printed in the
generated `.policy.hcl` header:

- **Path shape.** A single-segment attribute path translates exactly. A *nested* path does not:
  tfpolicy's `attrs` traversal does not flatten list-shaped blocks the way the Rego does, so it may
  need `[0]` indexing and assert on the first element only. The tool reports this as
  `policy_hcl_fidelity: approximate` and the `.policytest.hcl` is how you confirm the behaviour
  before relying on it.
- **Types.** HCL converts between types where it can; the Rego is explicitly type-guarded
  (`is_number`, `is_string`) precisely because Rego's comparison operators order *across* types —
  unguarded, `"5" >= 1` is true. Where the two must agree exactly, **the Rego is the reference.**

## What is not authorable

Only what a Terraform plan can decide. A requirement about people, process, review cadence or
runtime state has no attribute to read, and the honest answer is that it cannot be expressed here —
not a rule that quietly evaluates to nothing. The closed operator set is what makes that boundary
visible instead of discovering it in production.

Authored rules carry a `policy:` rule id rather than the native `infraweaver:` source, because the
finding is produced by your conftest running your committed policy. We helped write it; we did not
find it.
