# Cross-project contract fixtures

`cloud-suppressions.infraweaver.yml` is the one seam between the **Cloud UI**
(`infraweaver-ui`) and the **engine** (`infraweaver-action`): the UI authors a
suppression policy and writes it to `.infraweaver.yml`; the engine parses that file
and decides which findings to silence. The two sides share no code — only this
file format — so it can drift silently (change the shape on one side and a user's
Cloud suppression stops working in their PR, with no error).

This fixture pins the seam from both sides:

| Side | Test | Asserts |
|------|------|---------|
| UI serializer | `infraweaver-ui/tests/suppression-yaml.test.ts` | `policyToYaml` still **produces** this exact YAML |
| Engine parser | `infraweaver-action/src/mcp/terraform/suppressions.contract.test.ts` | the engine still **honours** it (rule match, expiry, path scope) |

The file is exactly what `policyToYaml` emits for the canonical policy set in the
UI test. **Regenerate it from `policyToYaml`; never hand-edit it** — a hand-edit
that "fixes" one test just moves the drift to the other.

## Why the file is committed twice

Each repo carries its own copy at `contracts/cloud-suppressions.infraweaver.yml`,
and each side's test reads **its own repo's copy**. That is deliberate: a fixture
living only outside both checkouts is unversioned and absent in CI, so the guard
silently never runs where it matters most. Vendoring it means the contract test
is a real gate in every isolated CI run.

The cost of two copies is that they can diverge. Both tests close that with a
second assertion: when the sibling repo *is* checked out (local dev — the only
place the format is actually edited), they byte-compare the two copies and fail
if they differ. That check skips with a visible marker in isolated CI, the same
honest-limit pattern `infraweaver-action/test/uiInputDocs.test.ts` uses.

So: change the format → regenerate this file from `policyToYaml` → copy it to the
sibling repo → run both suites.

---

## `policy-rule-selftest.json` — the §5.2 rule-spec semantics

The second seam, and the only one that pins **logic** rather than a file format.

A compliance officer authors a policy rule as a closed SPEC (one resource type,
one dotted attribute, one of twelve operators, a required `when_absent`). Both
sides then have to agree on what that spec MEANS:

| Side | Test | Asserts |
|------|------|---------|
| Cloud gate | `infraweaver-ui/tests/policy-rule-contract.test.ts` | `policy-rule-spec.ts` validates, evaluates and self-tests each case identically |
| Engine emitter | `infraweaver-action/src/mcp/terraform/policyAuthor.contract.test.ts` | `policyAuthor.ts` reaches the same verdicts before it emits Rego |

**Why this one matters more than the YAML seam.** Rego fails *silently*: a rule
referencing a field the plan JSON does not have is not an error, it is vacuously
satisfied, so it never denies. A policy that reads as enforced and passes
everything is worse than no policy, because a control owner ticks the box and
nothing in the diff shows it.

Both sides therefore refuse such a rule — the Cloud when a human saves it into
the org library, the engine when the agent tries to emit it. If the two ever
disagree, an org can store a rule the engine will never emit, and the refusal
that protects them silently stops existing. The `VACUOUS` case in the fixture is
the one that matters most; it must stay.

**Hand-authored, not generated.** Unlike `cloud-suppressions.infraweaver.yml`, this
file is the SPECIFICATION rather than an emitted artifact — do not "regenerate"
it. Add a case when you add an operator or change `when_absent` handling, and
update both sides in the same change.
