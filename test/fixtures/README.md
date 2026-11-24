<!-- markdownlint-disable MD013 MD033 MD060 -->

# Refactor fixture corpus

Ground-truth Terraform trees for the module standardisation in Infraweaver Action. Each fixture is a **complete, self-contained Terraform repo** that the harness runs real `terraform` and real scanners against.

> **Not to be confused with `../../fixtures/`** (repo root). That directory holds *scanner eval targets* — deliberately-vulnerable Terraform used by `pnpm eval:scan` to measure detection drift against a committed baseline. This directory holds *refactor oracles*: before/after trees that prove a conversion preserves behaviour.

---

## Why this exists

The Action's headline claim is that a refactor is **behaviour-preserving, and provably so**. Until this corpus existed, nothing in CI ran `terraform` at all — every plan and scanner test parsed hand-written JSON, so the proof machinery was tested against its own assumptions rather than against Terraform.

A fixture is the only artefact that can falsify the claim: a tree where we know, independently of the Action, what the correct outcome is.

## Layout

```text
test/fixtures/<suite>-<nn>-<slug>/
  assert.yaml            # what this fixture proves — the oracle contract
  before/                # the input tree (a valid Terraform repo)
  after/                 # a correct outcome, hand-authored (omitted for decline cases)
  must_reject-<slug>/    # a WRONG outcome the gate is required to refuse
  state/                 # generated, committed: see "State fixtures" below
```

`after/` is **not a byte-golden target.** The editor is an LLM and its output is not byte-stable — nor does it need to be. `after/` is a hand-authored *reference outcome*: the harness plans it, scans it and re-runs the detectors on it to prove the oracles are satisfiable and that a correct tree passes. Agent output is judged by the same oracles, never by diffing against `after/`.

Fixtures whose whole point is that the Action should **decline** (partial interface, divergent near-duplicates, unpinnable source) have no `after/` — declining *is* the correct outcome, and `assert.yaml` says so.

`must_reject-*/` trees are the inverse, and they are what actually tests a gate. A gate is only demonstrated by something it refuses: feed it a plausible-looking but wrong outcome and require a fail. Without these, an equivalence check that returned `proven` unconditionally would pass every other fixture in this corpus.

Each `must_reject` entry in `assert.yaml` names its `tree`, says `because`, and should carry `reason_matches` — the regex the static gate's refusal must match, so a tree refused for an unrelated reason does not count. A tree so wrong that Terraform itself will not plan it (a dangling reference, `ma-09`) also carries `plan_error_matches`: the plan oracles then require `terraform plan` to fail with that error instead of comparing configurations. It is explicit on purpose — a provider download failure also fails a plan, and must not read as a rejection.

## The oracle contract (`assert.yaml`)

```yaml
suite: M-A                      # M-A | M-B | M-C | M-E | M-D | DUP | RPT | S | C | R
intent: >                       # prose: what a human should understand this proves
  env/dev declares S3 inline while modules/s3 already exists and is used by
  env/prod. The repo's own module is the standard; dev must be converted to it.

catalogue: |                    # optional: the operator's `module_catalogue` input
  s3=tfregistry.acme.io/platform/s3-bucket/aws 1.4.0
                                # a fixture TREE cannot express this — the catalogue is
                                # configuration, not repository code — so without it no
                                # fixture can reach sources B, C or D at all.

detect:                         # what the deterministic detectors must say about before/
  module_extraction_candidates:
    - root: env/dev
      module: ./modules/s3
      expected_moves:
        - { from: aws_s3_bucket.data, to: module.data.aws_s3_bucket.this }
      rank: 0                   # where it must land in the ranking (0-based)
      selection_reason_matches: "declares 3 of the cluster's 3"

expect:                         # the required verdict
  refactor: proven              # proven | declined | unverifiable | proposed-unproven
  reason_matches: ~             # regex the stated reason must match (decline cases)

oracles: [O1, O2, O5]           # which oracles run against after/
```

Oracles, as defined in the test plan:

| | Oracle | Needs | Asserts |
|---|---|---|---|
| **O1** | Plan equivalence | state fixture | `after/` planned against `before/`'s state → **0 changes of any kind** |
| **O2** | Attribute fidelity | *nothing* — plans from empty state | `planned_values` of `before/` and `after/`, compared under the address mapping, are identical |
| **O3** | Partial interface | — | a module that does not expose an argument the resource SETS is declined before any edit, with a reason naming the argument |
| **O4** | Keys-free | — | O1–O3 complete with no cloud credentials in the environment, and the run fails closed if it attempts credential use |
| **O5** | Idempotency | — | re-running the detectors on `after/` yields no candidates — the Action must not refactor its own output |
| **O6** | Scanner delta | scanners on PATH | targeted findings ✗→✓, no new findings introduced |

`rank` and `selection_reason_matches` are only worth declaring on a cluster with **more than one** candidate, which is the only situation in which the Action makes a choice. Without `rank`, a fixture declaring two candidates passes in whichever order they come back — so the thing it was authored to pin is the one thing it does not check (`ma-06`). `selection_reason` is product surface, not a debug string: it is what the agent copies into the refactor PR body, because a reviewer's first question when two modules could have been adopted is *why this one*, and an answer the agent composed is an answer nobody can check.

**O2 is the one that earns its keep and it is the cheapest.** It needs no state and no credentials: plan both trees from an empty state, and every resource shows up as a `create` carrying its full attribute set. Map `aws_s3_bucket.data` → `module.data.aws_s3_bucket.this`, diff the attributes, and silent config loss — the failure mode where a module simply doesn't expose an attribute the inline resource set — becomes impossible to miss. Build O2 first.

O1 is the stronger claim and the more expensive one, because it needs state. Two things about it are easy to get wrong:

**"0 add, 0 destroy, 0 replace" is not the pass condition** — it is a subset of it. A module adoption that forces a `Name` tag or flips `enable_dns_hostnames` produces *in-place updates* that satisfy that phrasing while changing infrastructure. The condition is **zero changes of any kind**: `terraform plan -detailed-exitcode` returning `0`, and every `resource_changes[].actions` equal to `["no-op"]`.

**A clean move is distinguishable from a no-op.** A moved resource's plan entry carries `previous_address`. Without checking it, "the refactor moved everything correctly" and "the Action did nothing at all" produce the same empty plan — and a fixture that can't tell those apart passes when the Action is broken.

## Verified feasibility (2026-08-20, Terraform 1.15.8, AWS provider 5.100.0)

The design above is not theoretical. Every claim in it was executed against the fixtures in this directory before the harness was written:

| Claim | Result |
|---|---|
| `plan` runs with fake credentials, `-refresh=false`, no AWS access | ✅ works — the fixture provider block is sufficient |
| `planned_values` carries resolved attribute values usable for O2 | ✅ `values.bucket`, `values.tags` etc. fully populated |
| A pure syntax change is plan-invisible (`md-01`) | ✅ `planned_values` **byte-identical** before vs after |
| O2 survives a root → module address change (`ma-01`) | ✅ all 3 resources attribute-identical under the moved-block mapping |
| O2 **rejects** a wrong outcome (`ma-04` must_reject) | ✅ both `for_each` instances flagged as unaccounted-for — i.e. a destroy |

That last row is the one that matters. The dropped-`for_each` tree is accepted by today's static equivalence gate and rejected by the plan oracle, which is the empirical case for building O2 rather than arguing about it.

Two nondeterminism sources observed and to be stripped before diffing: the top-level `timestamp` field (differs every run), and `after_unknown` — 25 entries on a bare `aws_s3_bucket`, the "known after apply" attributes, which must be compared structurally (same keys unknown on both sides) rather than by value.

## State fixtures

State is **generated, never hand-authored.** Hand-writing `.tfstate` means hand-writing provider schema, and a fixture whose state is subtly invalid fails in ways that look like Action bugs.

`pnpm fixtures:state` (`scripts/synthesise-state.ts`) produces one `state/<root>/terraform.tfstate` per root module for every fixture declaring `O1`. It plans `before/` from empty, projects the planned creates into state shape, then plans AGAIN so the references that were unknown the first time resolve, merges those in, and repeats until the tree plans clean against its own state.

**That last condition is the guarantee, and it is checked rather than asserted:** the generator refuses to emit a state that `before/` does not plan to all-`no-op` against. Terraform decides whether the state is faithful, not us. CI runs `--check`, which regenerates and compares in-process — deliberately not via `git diff`. The reason recorded here was once that `test/fixtures/` sat in `.gitignore`, so a git-based check would have passed by comparing nothing; that is no longer true (the corpus is tracked, `git check-ignore` says so). The in-process check stays anyway, for a better reason: `git diff` proves the committed bytes have not changed, and what has to hold is that TERRAFORM still plans the tree to all-`no-op` against the state. A regenerated-and-identical state is the only evidence of that, and it is evidence a clean `git status` cannot give.

Consequence worth stating plainly: a generated state describes what Terraform *would* create, not what a cloud actually returned. It is sufficient for proving a move is a move, and it is not a substitute for the nightly tier running against real infrastructure state.

## Running offline

`terraform init` and `terraform plan` must complete with **no network and no credentials**. Two mechanisms:

- **Providers** come from a committed filesystem mirror (`TF_CLI_CONFIG_FILE` → `provider_installation { filesystem_mirror }`), so `init` never reaches the registry.
- **Credentials** are faked in the fixture's own provider block (`skip_credentials_validation` and friends) and every plan runs `-refresh=false`.

The hard limit: **data sources still execute during plan.** `aws_caller_identity`, `aws_availability_zones`, `aws_ami` and similar will attempt a real API call and fail. Fixtures therefore avoid data sources; where a fixture genuinely needs one, it declares `oracles: [O2]` only and says why in `intent`. Pretending otherwise would produce a corpus that passes locally for whoever has credentials and fails for everyone else. A data source the provider computes locally is the exception: `aws_iam_policy_document` makes no API call, and `ma-12` plans under O2 with no credentials at all.

The azurerm provider is the other limit: it requests a Microsoft Entra token while configuring, before reading any resource, so it will not plan with fake credentials at all. The Azure fixtures (`ma-13`, `dup-07`) therefore declare `[O5]` only and rest on the static proof and `validate`; the google provider plans a create with a fake `access_token` and makes no API call, so the GCP fixtures run O2 like the AWS ones.

## Suites

| Suite | Covers | Notes |
|---|---|---|
| **M-A** | Module already in the repo | The primary case. In-repo module is the standard, whether or not it is currently used (`ma-05`), including when two modules are equally good (`ma-06`) and when modules nest (`ma-07`). `ma-13` (Azure) and `ma-14` (GCP) are `ma-01` on the other two clouds; `ma-14`'s value check reaches a lifecycle rule two nested blocks deep. |
| **M-B** | Module in another GitHub org's repo | Tier 1 uses local bare git repos as `git::` sources — no network. `mb-03` covers the **classification** half against `file://`; `test/harness/gitResolution.test.ts` covers the **resolution** half, building the bare repo from `mb-03/seed/` and running a real `init` (opt-in with the plan oracles). Real private-repo auth is nightly-only. |
| **M-C** | Public Terraform Registry module | Constraint selection and pinning (`mc-01`), and the one adoption that can be a pure move (`mc-02`: `proposed-unproven` statically, zero-change under O1). The plan oracle fetches `mc-02`'s module from the registry at `init`, as a customer run would. |
| **M-E** | Private module registry | Secondary. Catalogue PRECEDENCE — the org's own registry module beats the public equivalent when both fit (`me-01`) — plus, still to come, the resolution path and host-scoped auth. |
| **M-D** | No modules — current Terraform standards | One fixture per rule, so a regression names the rule. |
| **DUP** | Duplication consolidation | The same shape in several **roots**, collapsed onto one parameterised module they all call — never merged into one root, since two roots are two state files. `dup-01` is canonical (three envs) and carries the swapped-inputs tree; `dup-02`/`dup-03` are the refusals; `dup-04` pins that identical `var.x` text is not an identical value; `dup-05` proves the grouping is content-driven, not path-driven; `dup-06` wraps a module call in the new module, a relocation two calls deep. `dup-07` (Azure) and `dup-08` (GCP) are `dup-01` on the other two clouds; `dup-08`'s swap exchanges two environments' writer service accounts. |
| **RPT** | Standards report | Conventions detected, violations, conforming state. |
| **S** | Security standardisation | Checkov/Trivy, normalisation, ✗→✓. |
| **C** | Suppressions | Including suppression of a *refactor* rule, not just a check. |
| **R** | Robustness | Malformed HCL, multi-root, scale, idempotency. |

## Vendored fixtures

Third-party trees live under `vendor/<org>-<repo>/` with the upstream `LICENSE` verbatim, a `PROVENANCE.toml` recording the URL, **pinned commit SHA**, SPDX id and retrieval date, and per-file SPDX headers. Vendor rather than clone at test time: upstream repos get archived, force-pushed and taken down, and a corpus that clones makes test results a function of the day rather than of the code.

Allowed licences are Apache-2.0, MIT, BSD-2/3, MPL-2.0, CC0 and Unlicense — nothing else, ever. Permissive HCL supply is abundant, so an unlicensed or copyleft repo is never worth the argument; author a fixture of the same shape instead. The value of a fixture is its shape, not its provenance.

Two obligations that specifically bite this directory. Apache-2.0 §4(b) requires every **modified** file to state that it was modified — and a refactoring corpus is made of modified files by definition, so apply the header uniformly and mechanically. And a dataset's licence never relicenses its contents: files inside a CC-BY-licensed corpus keep their own upstream terms.

All five are vendored (see `vendor/README.md`):

| Source | Licence | For |
|---|---|---|
| `gruntwork-io/terragrunt` `docs/src/fixtures/terralith-to-terragrunt/` | MIT | M-A — expert-authored monolith → modules **with hand-written `moved.tf`**. The closest thing to ground truth for our exact transformation. |
| `hashicorp/terraform` @ **`v0.12.31`** `configs/configupgrade/testdata/` | MPL-2.0 at that tag | M-D — 36 `input/`→`want/` golden pairs, plus `already-upgraded/` don't-touch negatives. Fetch at tag; deleted by v0.13. |
| `opentofu/opentofu` `testing/equivalence-tests/outputs/moved_*` | MPL-2.0 | O1 — move semantics incl. drift and refresh-only variants. |
| `hashicorp/terraform-json` `testdata/no_changes/` | MPL-2.0 | O1 — the only `.tf` + state + all-no-op plan quad. Ships a trap: its `output_changes` are `create`, so a naive "all no-op" assertion fails. |
| `terraform-aws-modules/iam//modules/iam-policy` @ **`v6.8.1`** | Apache-2.0 | M-C positive (`mc-02`) — one resource behind `count = var.create ? 1 : 0`, no default extras. The only registry module surveyed that can reach zero-change; the vendored copy pins what the version `mc-02` adopts resolves to. |

Never from `hashicorp/terraform@main` — BUSL-1.1 since v1.6.0. OpenTofu's fixtures are byte-identical to pre-1.6 Terraform's and are MPL.

## Adding a fixture

1. Author `before/` as a Terraform repo that would actually run.
2. Author `after/` as what a competent human would produce — *including* the `moved` blocks. If the correct outcome is "decline", omit `after/` and set `expect.refactor: declined`.
3. Write `assert.yaml`. State the intent in prose first; an oracle nobody can explain is an oracle nobody will maintain.
4. `pnpm fixtures:state <name>` if the fixture declares O1.
5. `npx vitest run test/harness/fixtures.test.ts` — and confirm it passes for the reason you intended, not by coincidence. Then, for O1/O2 and the tfautomv cross-check against real terraform:

   ```sh
   INFRAWEAVER_PLAN_ORACLE=1 npx vitest run --no-file-parallelism \
     test/harness/plan.test.ts test/harness/tfautomv.test.ts
   ```

   `--no-file-parallelism` is required, not cosmetic: Terraform's plugin cache is not concurrency-safe, and two `terraform init` processes sharing `TF_PLUGIN_CACHE_DIR` race on the provider binary. The loser reads a half-written file and the plan fails on a random fixture.

   The harness sets `TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE=1` itself: no fixture commits a lock file, and without it Terraform ≥ 1.4 ignores the cache and re-downloads the provider on every `init` (about 18 s against 3–5 s from the cache, dozens of times a run). Each tree is planned in a throwaway copy under the OS temp dir and deleted afterwards; a run that is killed leaves its copy behind, with a 700–850 MB provider inside on Windows, so the first scratch a run makes sweeps any `infraweaver-plan-*` / `-tfautomv-*` / `-state-*` directory there untouched for an hour. On a small system drive, point `TMP`/`TEMP` at a roomier disk first.

A fixture that passes before the feature it tests is built is not a fixture. Pin a known defect with `expected_fail: [static | O1 | O2]` in `assert.yaml` — the harness honours it and fails **loudly** if the pinned assertion starts passing, so a fix can never land unnoticed. No fixture is pinned today.

**A pin is only as good as the assertion it hangs on.** `mb-02` carried `EXPECTED-FAIL` for a real defect and the marker was inert: the fixture has no `after/`, so it took the decline branch, which checked that its files parsed. Its four-row `detect.module_provenance` table — the entire content of the fixture — was reported as uncovered and never run. The same was true of `ma-03`. Both now execute, which is why `detect.module_provenance` and O3 moved into the harness's covered set. If you author a fixture whose assertion lives in a `detect` block, check that `uncovered` does not list it, or the fixture is decoration.

The pins that mattered most were removed by being fixed rather than deleted: `ma-04` pinned G4 (`for_each` dropped) and then G15 (a repetition that changes level re-addresses every instance), `ma-01` pinned G14 (multi-caller modules unattributable, and extraction renaming the logical key). Each was found by an oracle rather than by review.
