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
honest-limit pattern `infraweaver-test/uiInputDocs.test.ts` uses.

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

---

## `report-wire.json` — the report wire contract

The seam every run crosses. The engine POSTs a full findings snapshot to
`/api/repo/{owner}/{repo}/report`; the Cloud parses it with `reportSchema`.

| Side | Test | Asserts |
|------|------|---------|
| Cloud schema | `infraweaver-ui/tests/report-wire-contract.test.ts` | `reportSchema` accepts exactly the pinned fields, enums and caps |
| Engine emitter | `infraweaver-action/src/utils/cloudReport.contract.test.ts` | `buildReportBody` emits only pinned keys, and `CLOUD_RUN_MODES` / `REFACTOR_VERDICTS` / `CLOUD_POSTURES` match |

**Why this one is the most urgent of the six.** A report is a full snapshot, so a
value the Cloud's enum does not carry fails the run insert — and it fails it for
*every customer at once*, discovered in production rather than in CI. A field
RENAMED on one side is quieter and worse: the value simply stops arriving, and
the dashboard renders a blank column, which reads as "nothing to report" rather
than as a fault.

**Apply the Cloud side FIRST.** The server rejects a value its enum does not
carry, so an engine that emits a new mode before the Cloud accepts it breaks
every run that selects it. Widen the schema, deploy, then update the contract,
both copies, and the engine.

**Caps are part of the contract.** The engine truncates to them before sending;
the Cloud rejects above them. An engine cap ABOVE the Cloud's 400s the whole
snapshot rather than trimming one field.

---

## `frameworks.json` — the compliance framework registry

The engine's `FRAMEWORKS` (indicative crosswalk narration) and the Cloud's
`CROSSWALK_PACK` (the maintained subscription pack) describe the same frameworks.

| Side | Test | Asserts |
|------|------|---------|
| Cloud pack | `infraweaver-ui/tests/crosswalk-pack.test.ts` | every pack framework matches the contract on all eight shared fields |
| Engine registry | `infraweaver-action/src/mcp/frameworks.contract.test.ts` | `FRAMEWORKS` matches, and every entry is either shared or listed `engine_only` |

`revision` is the field that matters most: it is the auditor-facing provenance
string naming the instrument revision the mapping was authored against, so two
sides stating different values is a compliance defect, not a cosmetic one. It has
drifted before — the engine carried the subset it emits while the pack carried
the authored scope.

`reviewed` is deliberately **not** pinned. The two layers are re-reviewed
independently and legitimately carry different dates; pinning it would force a
false lockstep.

`engine_only` lists the starter frameworks the engine narrates with no Cloud pack
rows. It exists so that a framework's absence from the pack is a recorded
decision rather than an oversight, and the engine test fails if a registry entry
appears in neither list.

---

## `doc-links.json` — the docs deep links the engine prints

`src/brand.ts`'s `DOC_LINKS` values go into workflow logs and PR comments when a
setup is broken. On the Cloud side they are ordinary `id` attributes on headings.

| Side | Test | Asserts |
|------|------|---------|
| Cloud docs | `infraweaver-ui/tests/docs-deep-links.test.ts` | each anchor exists in the page source, and `next.config.js` keeps every legacy redirect |
| Engine links | `infraweaver-action/src/brand.contract.test.ts` | `DOC_LINKS` resolves to the pinned page + anchor, with no unpinned key |

The reader of one of these links is by definition **already stuck**, so a 404
fails them at the worst possible moment. Every one of them 404'd until
2026-08-13, when they pointed at standalone pages that were never written.

`legacy_redirects` is append-only: those short URLs survive in PR comments and CI
logs long after the release that printed them, so removing an entry breaks links
already in the wild.
