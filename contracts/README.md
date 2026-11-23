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
if they differ. Locally it skips, visibly, when the sibling is absent. CI checks
`infraweaver-ui` out beside this repo (`.github/workflows/test.yml`, with the
read-only cross-repo App) and sets `CROSS_REPO_REQUIRED=1`, so there a missing
sibling fails the comparison instead of skipping it. The same holds for
`doc-links.json`, `frameworks.json`, `policy-rule-selftest.json` and the generated
action-inputs manifest (`test/uiInputDocs.test.ts`).

So: change the format → regenerate this file from `policyToYaml` → copy it to the
sibling repo → run both suites.

---

## `policy-rule-selftest.json` — the §5.2 rule-spec semantics

The only fixture that pins **logic** rather than a file format — which is the
case a fixture handles worst, because two implementations can pass every pinned
case and still disagree on an input neither covers. There is now one
implementation: `@infraweaver-io/policy-spec`.

A compliance officer authors a policy rule as a closed SPEC (one resource type,
one dotted attribute, one of twelve operators, a required `when_absent`). Both
sides have to agree on what that spec MEANS, and both now resolve the same
package to decide it.

| Side | Test | Asserts |
|------|------|---------|
| The package | `infraweaver-packages/packages/policy-spec/src/spec.test.ts` | the shared implementation answers every case in **both** repos' copies of this fixture |
| Engine emitter | `infraweaver-action/src/mcp/terraform/policyAuthor.contract.test.ts` | the package version this repo resolves still reaches every pinned verdict before it emits Rego |
| Cloud gate | `infraweaver-ui/tests/policy-rule-contract.test.ts` | the same, plus `gateSpec` still refusing what it must |

**The file stays committed in both repos.** The package's test reads both
checkouts' copies and skips the ones that are absent, so deleting a copy narrows
that suite silently rather than failing anything. The repo-side tests are now
acceptance tests on the installed package — they catch a bad upgrade, which the
package's own suite cannot, since it tests source in its workspace rather than
the built artifact at the version a lockfile pins.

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

## report wire — RETIRED as a fixture, now `@infraweaver-io/report-contract`

The seam every run crosses. The engine POSTs a full findings snapshot to
`/api/repo/{owner}/{repo}/report`; the Cloud parses it with `reportSchema`.

`contracts/report-wire.json` **no longer exists in either repo.** Both sides build
their enums, field lists and caps from the package, so the vocabulary is one
declaration rather than three copies. Keeping a committed copy beside the package
that generates it would be the second source of truth the fixture existed to
prevent.

| Side | Test | Asserts |
|------|------|---------|
| Cloud schema | `infraweaver-ui/tests/report-wire-contract.test.ts` | `reportSchema` carries every declared field and applies each cap to the right one |
| Engine emitter | `infraweaver-action/src/utils/cloudReport.contract.test.ts` | `buildReportBody` emits only declared keys, truncates to the shared caps, and emits only control ids the contract lists |

The three tests that used to compare `CLOUD_RUN_MODES` / `REFACTOR_VERDICTS` /
`CLOUD_POSTURES` against the fixture are gone rather than retargeted: those names
are now re-exports OF the contract, so the assertions would read as drift guards
while being incapable of failing.

**Why this seam is still the most urgent.** A report is a full snapshot, so a
value the Cloud's enum does not carry fails the run insert — for *every customer
at once*, discovered in production rather than in CI. A field RENAMED on one side
is quieter and worse: the value simply stops arriving, and the dashboard renders a
blank column, which reads as "nothing to report" rather than as a fault.

**Apply the Cloud side FIRST**, unchanged by any of this. Widen the schema, deploy,
then publish the package, then bump the engine.

**Caps are part of the contract.** The engine truncates to them before sending; the
Cloud rejects above them. An engine cap ABOVE the Cloud's 400s the whole snapshot
rather than trimming one field. The engine keeps its own `capWire` on top of the
shared numbers: the package's clips silently, the engine's leaves a `…` so a
truncated field cannot be read as a complete one.

---

## `frameworks.json` — the compliance framework registry

The engine's `FRAMEWORKS` (indicative crosswalk narration) and the Cloud's
`CROSSWALK_PACK` (the maintained subscription pack) describe the same frameworks.
They no longer each declare them: the registry metadata is
`@infraweaver-io/crosswalk`, and each side attaches it by id — a layer naming a
framework the registry does not carry throws at module load.

| Side | Test | Asserts |
|------|------|---------|
| The package | `infraweaver-packages/packages/crosswalk/src/frameworks.test.ts` | `FRAMEWORKS` reproduces **both** repos' copies of this fixture |
| Cloud pack | `infraweaver-ui/tests/crosswalk-pack.test.ts` | the pack that repo ships still matches the contract on all eight shared fields |
| Engine registry | `infraweaver-action/src/mcp/frameworks.contract.test.ts` | the registry this repo ships still matches, and every entry is either shared or listed `engine_only` |

`revision` is the field that matters most: it is the auditor-facing provenance
string naming the instrument revision the mapping was authored against, so two
values for it is a compliance defect, not a cosmetic one. It drifted before the
package existed — the engine carried the subset it emits while the pack carried
the authored scope.

`reviewed` is deliberately **not** shared. The engine's means when the registry
ENTRY (name, revision, licence classification) was last checked; the Cloud pack's
means when that framework's MAPPING was last reviewed. The layers are re-reviewed
independently, so one field would force a false lockstep — each side keeps its own.

**The file stays committed in both repos** for the same reason as
`policy-rule-selftest.json`: the package's test reads both checkouts and skips what
is absent, and each repo's own test is now an acceptance check that a package
upgrade did not quietly restate a `revision` or a `licence`.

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
