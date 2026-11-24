<!-- markdownlint-disable MD013 MD024 MD033 MD060 -->

# Vendored upstream corpora

Expert-authored Terraform trees copied from other projects at a **pinned commit**, used as ground truth the Action can be falsified against. Nothing here was written by us, and nothing here may be edited.

## The one rule

**Do not edit any file under a `tree/` directory.** Not to fix a lint warning, not to add a header, not to reformat. Every file's SHA-256 is recorded in its `PROVENANCE.toml` and verified by [`provenance.test.ts`](provenance.test.ts) on every run — an edit fails the suite.

The value of these trees is precisely that we did not write them. A fixture we have quietly adjusted proves only that our code agrees with our adjustment.

To change what is vendored, edit the manifest in [`scripts/vendor-fixtures.ts`](../../../scripts/vendor-fixtures.ts) and re-run it:

```sh
GH_TOKEN="$(gh auth token)" node scripts/vendor-fixtures.ts [id ...]
```

## Layout

```text
vendor/<org>-<repo>/
  LICENSE           # upstream, verbatim
  PROVENANCE.toml   # repo, pinned commit, SPDX id, retrieval date, per-file SHA-256
  tree/             # the copied subtree, byte-identical to upstream
```

## Why provenance, not SPDX headers

The plan called for per-file SPDX headers. We record provenance in `PROVENANCE.toml` instead, for three reasons:

1. A header changes the bytes, which weakens the only property that makes these files worth having.
2. It cannot be applied consistently — `plan.json` and `terraform.tfstate` cannot carry a comment.
3. A hash makes "unmodified" **checkable**. A header only asserts it.

Apache-2.0 §4(b) — the clause requiring a per-file "this file was changed" statement — does not arise here: nothing is changed. The one Apache-2.0 source (`terraform-aws-modules-terraform-aws-iam`) is copied verbatim, and upstream ships no `NOTICE` file, so §4(d) is a non-event too. If an Apache-2.0 source is ever vendored **and modified**, §4(b) must be handled at that point.

MIT and Apache-2.0 are satisfied by shipping the upstream `LICENSE`. MPL-2.0 is file-level copyleft that imposes nothing on the surrounding tree and requires notices be preserved — which verbatim copying plus the `LICENSE` does.

## What is here, and what each proves

| Directory | Upstream | Licence | Why it earns its place |
| --- | --- | --- | --- |
| `gruntwork-io-terragrunt` | `docs/src/fixtures/terralith-to-terragrunt/walkthrough` (steps 1–4) | MIT | **The input→expected pair for our actual transformation.** step-1 is a flat 11-resource monolith; step-2 is the same infrastructure behind `catalog/modules/{s3,ddb,iam,lambda}` with a hand-written `live/moved.tf` carrying exactly 11 `moved` blocks — one per resource. Verified, not assumed: 11 resources in, 11 moves out |
| `hashicorp-terraform-configupgrade` | `configs/configupgrade/testdata` @ **tag v0.12.31** | MPL-2.0 | The reference implementation's own HCL1→HCL2 conformance suite — `input/`→`want/` golden pairs whose names map onto the M-D rules, plus `already-upgraded/` as a don't-touch negative. **Pinned at the tag because the directory was deleted in v0.13**, and because v0.12.31 predates the BUSL relicence (the boundary is v1.6.0) |
| `hashicorp-terraform-json` | `testdata/no_changes` | MPL-2.0 | The only public full quad: `.tf` + state + an all-no-op plan. It ships a **deliberate trap** — 8 `create` actions in `output_changes` against 6 resources that are all `no-op`. Confirmed present. A no-op check that reads outputs as infrastructure change fails here, which is the point |
| `opentofu-opentofu-moved` | `testing/equivalence-tests/outputs/moved_*` | MPL-2.0 | Move semantics under a usable licence: `moved_simple`, `moved_with_drift`, `moved_with_refresh_only`, `moved_with_update` — the assertions behind "a relocated resource carries `previous_address`", which is what separates a clean move from the Action having done nothing |
| `terraform-aws-modules-terraform-aws-iam` | `modules/iam-policy` @ **tag v6.8.1** | Apache-2.0 | The M-C positive case, `mc-02`. One `aws_iam_policy` behind `count = var.create ? 1 : 0`, no data source, no companion resource at default settings — the only registry module surveyed whose adoption can be a pure state move. `mc-02` fetches it from the registry at `init`; this copy is the reference for what `6.8.1` IS, so a drift in the registry artefact is distinguishable from a drift in the Action. `provenance.test.ts` pins the one-resource / `create`-gated shape |

## Deliberate omissions

Recorded per source in `PROVENANCE.toml` under `[content].omitted`, so a gap is never mistaken for coverage:

- **terragrunt** — steps 5–8 introduce Terragrunt-specific HCL, a different language surface from the Terraform we refactor.
- **terraform-json** — `schemas.json` (~1 MB of provider schema); nothing here needs it.
- **opentofu** — the ~45 non-`moved_` scenarios exercise plan rendering of value types, not moves.

## Licence boundaries that apply to anything added later

- **Never `hashicorp/terraform@main`** — BUSL-1.1, Licensor now IBM. The MPL boundary is **v1.6.0**, so tags at or below v1.5.7 are safe. OpenTofu's fixtures are byte-identical to pre-1.6 Terraform's and are the better source anyway.
- Stay inside **MIT / Apache-2.0 / BSD / MPL-2.0 / CC0**. Permissive HCL is abundant; there is never a reason to reach further.
- **An unlicensed repo is off-limits, and cloning at test time is not a loophole** — GitHub's ToS grants forking *through the Service*, not off-platform reproduction. Where the structurally ideal tree is unlicensed, author an equivalent fixture instead: the value of a fixture is its shape, not its provenance.
- **A dataset's licence never relicenses its contents.** Indexes like TerraDS are useful for *finding* candidates; each file keeps its upstream licence, and "permissive" filters that only test for a non-null licence let GPL and AGPL through.
