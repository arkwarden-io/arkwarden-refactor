# Under the hood — tools

The MCP tools the agent calls during a run, and the command-line binaries they shell out to. For
using these tools from your IDE, see the [MCP server guide](https://arkwarden.io/docs/mcp).

📖 **Full guide:** <https://arkwarden.io/docs/tools>

Maintained on the ArkWarden docs site (the single source of truth). In-repo pointers for the
compliance/documentation tool family (until the site page catches up):

- `terraform_assess` — the read-only posture scorecard + markdown report. Terraform-first but
  **IaC-wide**: also assesses CloudFormation, Kubernetes, Helm, Dockerfile, Azure ARM/Bicep,
  Serverless and Ansible (whatever the installed scanners parse; OpenTofu `.tf`/`.tofu` native).
  Scope with `iac_languages` (`auto` default / `terraform` / comma list). The scorecard's
  `languages` block reports what was scanned and any detected-but-unscannable language (e.g. Pulumi)
  as an honest coverage gap. Remediate stays Terraform-only. See
  [`examples/assess-multi-language.yml`](../examples/assess-multi-language.yml).
- `terraform_plan` — the planned change of the tree. In an **Action run it never runs terraform**: the agent job
  holds no cloud credentials (a run fails at start if it does). It reads the plan bundle a separate
  credentials job took with `arkwarden-refactor plan-bundle` (`$ARKWARDEN_PLAN_BUNDLE_PATH`, authenticated by
  the digest in `$ARKWARDEN_PLAN_BUNDLE_SHA256`, read only from outside the agent's writable roots) and, when
  the bundle was taken of this very commit and tree, answers the same fields as a plan run here, without
  `plan_text`. With no bundle, a bundle of other code, or one it cannot verify, it skips with
  `plan_in_credentials_job`, and the skip is final. Run through `arkwarden-refactor mcp --trust-tree` on your own
  machine, it still runs `terraform plan` with your own credentials. `plan-preflight` gates the credentials job
  (a new or changed `data "external"` or `data "terraform_remote_state"`, a new provider source or module source, and an added, removed or changed `backend`, `cloud` or
  `encryption` block or backend-config file, is refused; HCL and `.tf.json` are read, and only the files Terraform and OpenTofu load: not `.x`, `x~` or `#x#`, and a `.tofu` file in place of its `.tf` twin; a subdirectory is judged with the local modules it calls elsewhere in the repository) and `plan-verdict` judges the bundle by rule: a pull request in a guarded mode stays a
  draft until it passes. See [`examples/remediate-advanced.yml`](../examples/remediate-advanced.yml).
- `terraform_emit_evidence` — the backend-free evidence bundle (`arkwarden-evidence/v0.12`); each
  control statement carries a `concern_id` and a line-independent `concern_key` anchor, so a
  dashboard finding deep-links to its entry. Always carries a `provenance` block — WHO produced the
  evidence: the resolved model driving the agent, the runtime, and the exact scanner versions the
  integrity gate observed before executing them (the layer the Trivy compromise exploited) — and a
  `suppressions` block recording what the posture **excludes** because a human accepted it (count,
  per-mechanism tally, never-expiring count, and every entry with its reason and expiry). That block
  is present even at `count: 0`, so a genuinely clean repo is distinguishable from a quiet one using
  the signed bytes alone. A `languages` block states which IaC languages the tree contains, which of
  them the run reported on, and which no installed scanner can read — `coverage` answers which tools
  ran, and this answers over what, so a Terraform-plus-Pulumi repo cannot present a signed `clean`
  posture without the unread half being named in the same bytes. Its `truncated: true` says the
  language walk stopped at its depth or file budget, so the detected set is a floor, not the whole
  tree. An `egress` block records the network-egress bound each third-party scanner that ran was
  held to — `kernel` (a fresh network namespace), `partial` (the `tools_network` proxy overlay
  only) or `open` — read from what the subprocess got, never from the input. When
  `detect_plan_drift` ran this
  session, the bundle also carries its
  `drift` statement (see below), and when `terraform_provider_upgrade` matched a pack, its `upgrade`
  statement. Signed with a detached Ed25519 `.sig` when `ARKWARDEN_SIGNING_KEY`
  is set, verifiable offline with `arkwarden-refactor verify-evidence <bundle> <sig> <pubkey> --fingerprint <sha256>`.
- `create_pull_request_review` — the review submission. Three mechanical guards sit in front of
  GitHub: a comment whose line misses the diff is **re-anchored** from the verbatim `existing_code`
  snippet when that text occurs exactly once (ambiguous or absent, and it drops as before); a
  comment whose span substantially overlaps (IoU ≥ 0.6, same file and side) an open ArkWarden
  thread is **withheld as a duplicate** and listed in the review body rather than silently dropped
  — a check that stands down whenever the review is not anchored at the PR's current head, since
  the threads' line numbers would then mean different lines; and the submission records how much
  of the diff was actually read (`diffCoverage`), since the coverage pre-flight nudges once and
  then stands down. A fourth guard is the **pre-post finding audit**: a 🚨/⚠️ inline comment
  carries an `audit` — a verdict per coherence rule (the cited resource exists, the exposure path
  is named, no sibling control already mitigates it, the config is actually instantiated) plus
  impact, likelihood, exposure and a verdict per severity-cap rule. The tool computes the severity
  from those inputs and puts its marker on the comment, so the model never grades its own finding;
  a cap can only lower it, and an unknown cap never applies but is reported as incomplete. A
  finding that fails a coherence rule, or cites a resource its file does not declare, is withheld
  and listed in a collapsed block in the review body. An unaudited 🚨/⚠️ comment gets a one-time
  nudge, then posts as written.
- `terraform_advise` — read-only, before an edit: what the repo already knows about the files about
  to change, labelled by how far it can be trusted. `human_reviewed`: waivers with the reason a
  person gave, and the baseline's accepted findings. `machine_confirmed`: findings the baseline's
  resolved ledger recorded as fixed there (don't reintroduce them), and proven fixes for the rules
  involved. `scanner`: this session's open findings. Also on the local MCP server.
- `terraform_scan` / SARIF — every SARIF result carries a line-independent
  `partialFingerprints["arkwarden/lineage/v1"]` (rule + file + enclosing resource), so two
  resources in one file stay distinct alerts across edits. When `.arkwarden.baseline.json` has a
  resolved ledger, a finding it records as fixed comes back under `reintroduced` (and a SARIF
  `reintroduced` property) — still an ordinary finding that gates as any new one. Create and
  refresh the baseline with `arkwarden-refactor assess --write-baseline`; each write records the open
  findings (one a waiver hides is not accepted) and the accepted keys that are now gone. The
  baseline (format version 2) keys a finding on its rule, file and enclosing resource, with an
  occurrence number where one resource has several hits of a rule, so a new resource breaking a
  rule the baseline accepted for another is a new finding. Among groups of equal severity, `groups` are ordered reintroduced →
  new in a changed file → new → changed → already accepted, with the band on each group's
  `priority`.
- `terraform_provider_upgrade` — codified provider-major migrations (transform packs). Reads the
  pinned majors from `required_providers`, selects the built-in pack for that boundary (`azurerm`
  v3→v4, `cloudflare` v4→v5) and reports the documented breaking changes this configuration
  actually contains, each with its file. The two signals a diff cannot give you: which changes
  **move state** — a removed resource type, or a rename the vendor marks manual, where a
  config-only edit destroys and recreates the live resource, so they never run unattended — and
  which changes are **not pure renames** (`disable_bgp_route_propagation` → `bgp_route_propagation_enabled`
  inverts the boolean; copying the value across silently reverses routing on a live network while
  validate, plan shape and every scanner stay green). Entries are cross-checked against the
  INSTALLED provider schema, so a stale table entry comes back `unverified` and stays inert rather
  than becoming a bad edit. Packs are explicitly **not exhaustive** — `terraform_validate`'s
  `unknown_arguments` remains the authoritative completeness check — and where the vendor ships its
  own migration tool (Cloudflare's `tf-migrate`), the pack points at it instead of re-implementing
  it. A clean, stable plan afterwards becomes the `upgrade` statement in the signed bundle.
  Read-only.
- `terraform_emit_vex` — the same assessment as CycloneDX 1.7 VEX (ECMA-424 2nd ed., written
  inside the 1.6 structural subset so older consumers still parse it)
  (`compliance/arkwarden-vex.cdx.json`); honest statuses only (`exploitable` / `in_triage`, never
  `not_affected` for an unfired control); signed the same way.
- `terraform_emit_cost` — credential-free **idle-floor** cost analysis (`cost.md`): what the config
  bills at ZERO traffic, priced from bundled snapshots of public **AWS and Azure** list prices. No
  cloud credentials, no pricing key, no network call at scan time. Reports only the deterministic
  portion — reserved compute, provisioned gateways/caches, load balancers, an EKS control plane —
  never a monthly total, because usage-dependent lines (data processed, requests, egress) are not
  derivable from Terraform. Each cloud is subtotalled in its **own currency** and the two are never
  converted or added together. Also lands as the optional `cost` block in the signed evidence
  bundle. Writes are fenced to `cost.md`. → [cost analysis](cost-analysis.md)
- `terraform_tag` — the mechanical fix for a missing-required-tags finding: applies a tag set to
  every taggable resource under a directory with env0's [terratag](https://github.com/env0/terratag)
  (MPL-2.0, so OFF until `terratag` is named in `tools_enabled`), rewriting `.tf` files **in place**
  (no `.terratag.tf` twins; the `.tf.bak` copy terratag always makes is deleted after the run) and
  keeping any value a resource already carries unless told otherwise. The one external tool that
  writes to the tree, so it is bounded by the run's `allowed_paths` **before** it runs, over the
  same files terratag will write: `dir`'s own `.tf` files plus those in every module directory
  `terraform init` recorded in `.terraform/modules/modules.json`, symlinks resolved. If any falls
  outside `allowed_paths`, outside the workspace, or under `.terraform/` (a downloaded module) it
  refuses rather than writes. A file terratag reports it failed to process fails the call even
  though terratag itself exits 0. Needs the directory `terraform init`-ed (terratag reads the
  installed provider schema); returns the files it changed for `terraform_validate` to gate.
- `terraform_fold_for_each` — the Refactor verb’s fold: three or more same-type resources of one file
  that differ only in literal values become ONE resource with a `for_each` (keys = their old labels,
  what differs in a local, references rewritten, a `moved {}` block per resource). The rewriting is
  done by the ArkWarden Import engine (`arkwarden-import fold`, which must be on `PATH`), deterministically;
  the agent only chooses which groups (`dry_run: true` lists them, `groups` picks). It is proven by a
  plan: the tool folds, runs `terraform_plan`, and keeps a group only when the plan shows nothing
  but moves — a group the plan blames is put back byte for byte and the plan read again (at most
  three plans), and with no plan to read (an Action run's `terraform_plan` reads a bundle from a credentials
  job, which a fold cannot have) or a tree that must not be executed nothing is kept.
  Bounded by `allowed_paths` **before** the engine writes (it adds `moves.tf` and appends to
  `locals.tf`). Returns `pr_summary`, the `## Plan proof` section of the PR body. The recorded plan
  is what the push gate takes as the proof, so the equivalence check is not run on a fold.
- `terraform_module_docs` — evidence-backed module README on the Refactor flow (opt-in via the
  `docs` input): interface table parsed from the module's real variables/outputs, moved-address
  list, and the equivalence verdict — never hand-written prose. Writes are fenced to
  `modules/**/README.md` + `docs/arkwarden/**/*.md`.
- `terraform_verify_remediation` — the ✗→✓ proof behind every fix: it scans again and says which of
  the findings are gone, which are still there and which the fix introduced. A finding is not fixed
  because it was silenced. Checkov, Trivy and TFLint leave a finding out when a skip comment or a
  config file of theirs says so, so what the change added since the run first read its findings is
  switched off in a copy of the tree and scanned once more. A finding that comes back is listed under
  `silenced`, stays `remaining`, and the push is refused. A skip that was there before, or that
  the target branch already has, is left alone. If that second look cannot run, the finding is
  `unverifiable` and the push is refused. The same goes when a
  scanner config links to or names a file outside the repository, as nothing shows an edit of it.
- `ingest_external_findings` — zero-credential CSPM / external-findings ingestion. Reads a feed your
  own cloud-security tool produced (`$ARKWARDEN_EXTERNAL_FINDINGS_PATH`) and maps each cloud alert
  back to the offending Terraform resource (by address, then type+name, then a cloud id / ARN
  correlated against the resource block, then a cloud tag value that identifies exactly one
  resource), returning the same `{concerns, groups}` shape so Remediate can fix it. Two formats,
  auto-detected: the native `arkwarden.external-findings/v1` and **Prowler OCSF** (`*.ocsf.json`) —
  for Prowler only `FAIL` findings become concerns, while PASS/MANUAL/mutelisted are tallied in the
  `feed` summary, and compliance references are kept for free frameworks only (ENS, NIS2, GDPR, C5,
  NIST 800-53, NIST CSF), never CIS/ISO/PCI. Mapped alerts are `reviewer`-source (not re-verifiable
  by our scanners); unmatched alerts come back under `unmapped`, each with a stable `code`. With
  **Import's OCSF inventory** (`iac_inventory`, or `$ARKWARDEN_IAC_INVENTORY_PATH`: the file
  `arkwarden-import export --format ocsf` writes) the alert is first joined to the resource by its cloud
  id — the scanner's resource `uid` against the inventory's canonical `uid` (ARM ids compared
  case-insensitively), then on AWS its name against the import id with the same account, region and a
  compatible type — which names the exact address, module chain and root directory, so a resource whose
  id is not written in the HCL still lands on the right file (`matches` has the address, module calls
  and how it joined). A resource Import left out comes back unmapped as `unmanaged_*` (import it
  first, no fix); an ambiguous join and an address no longer in the code are `inventory_ambiguous` and
  `inventory_address_not_in_code`, never a guess. Each mapped concern also gets a `fixes` entry
  saying what to do and what proves it: a resource in a root file is fixed in its block; one in a
  **local module** is fixed in the module call's input when the check fired on some of the module's
  instances but not all (the value differs per instance), otherwise once in the module's own source,
  and the entry names every instance the change touches (a module reached through others has one
  per call of each outer module, so the source is changed only when the check is on all of them);
  text from the feed and the repo is neutralised and capped, and a fix lists at most 20 live
  findings and counts the rest (`live_omitted`); one in a module **outside the repo** (registry,
  git) is fixed through the call's inputs if the module exposes the setting, otherwise reported as
  needing a module change, naming the module and its version. For Prowler on AWS, Azure and Google Cloud a crosswalk of 30
  checks each (`src/mcp/terraform/prowlerCrosswalk.{aws,azure,gcp}.json` in the `@arkwarden/scan` package, with source and date) names the attribute
  the plan has to change and the Checkov / Trivy rules that read the same setting;
  `terraform_verify_remediation` then reports each as `cleared` (it fired on the resource the fix edits
  before the fix and no longer does — a fix to another resource in the same file clears nothing),
  `still_firing` (the finding stays open), `suppressed` (a skip silences it: still open — Checkov's own
  report of the checks its skips silenced is read, as are skip comments and ignore or config files;
  Trivy has no such report for `trivy config`, so for it only the static reading applies) or
  `not_flagged_before` (nothing shown). Only `cleared` is `resolved`; a finding nothing static proves is
  listed under `unproven` and `verified` is false, so the plan is the proof and the PR says so.
  A check with no static rule gets a plan-only proof and says so; a check no Terraform fixes (a user's
  MFA device, a key's age) comes back `cloud_only_check` and never becomes a PR.
  No inventory, or one that cannot be used (the `iac_inventory` block of the result says why), leaves
  the heuristic above as it was. ArkWarden never touches the cloud —
  the CSPM already did, and ArkWarden never runs Prowler. Admission is capped (default 5 per rule,
  50 in total, most severe kept; `max_per_rule` / `max_total`, 0 lifts a cap) so one misfiring check
  cannot flood the fix loop — the rest are counted by rule under `capped`, never dropped silently.
  `read_findings` applies the same caps to a third-party SARIF or findings.json.
- `detect_plan_drift` — zero-credential drift detection. Reads a `terraform show -json` plan artifact
  the CI already produced (`$ARKWARDEN_PLAN_JSON_PATH`) and reports each mutating `resource_changes[]`
  entry as drift at its `file:line`. A `-refresh-only` plan has no `resource_changes`, so its
  `resource_drift[]` entries are reported instead; such a plan compares live infrastructure with the last
  applied state, not with the code (`compared_with: state`). Detection only (never applies). It needs a plan artifact: the agent
  never plans live state, so with none the run reports NOT VERIFIED, never "no drift". Drift not found in
  code is surfaced under `unlocated`.
  A **provider-noise filter** excludes an update whose *entire* diff is provider-computed
  bookkeeping (aws `tags_all`, google `effective_labels`/`terraform_labels`; extend with
  `noise_fields`, disable with `noise_filter: false`) — excluded items are listed field-by-field
  under `noise_filtered`, never silently dropped. `forgotten` lists resources the plan drops from
  management (the standing drift blind spot); a **stateful** forget sets `needs_human: true` with
  per-resource reasons. `action_invocations` reports the provider actions THIS apply will run
  (TF 1.15) with a `declared_in_code` flag — the runtime counterpart of the static
  `imperative-action-trigger` finding. Ephemeral `open`/`renew`/`close` ops never classify as drift.
  The whole statement (items, filters, blind spots, coverage gaps) rides the signed evidence bundle
  as its `drift` block, each bound stated inside the signed bytes.
- `policy_author` — **authoring** the customer's own policy-as-code from a written standard (§5.2);
  the inverse of `policy_check`, which *enforces* it. One requirement in, four artifacts out: an
  OPA/Rego file conftest can run, a HashiCorp tfpolicy `.policy.hcl`, a `.policytest.hcl` of
  fixtures, and a plan-JSON fixture — plus the crosswalk controls the rule evidences.
  **The model does not write Rego.** It fills in a closed rule spec (one resource type, one
  attribute path, one operator from a fixed set, and a required `when_absent`), and every artifact
  is a deterministic function of that spec. Before emitting anything the tool **self-tests the rule
  against violating / compliant / attribute-absent fixtures and refuses a spec that fails or that
  denies nothing** — a policy that never fires is the failure mode that matters, because it reads as
  enforced and passes everything. It writes no files: the output is reviewed code a human commits.
  What it does **not** claim: that the emitted text was *executed*. No OPA or tfpolicy binary is
  bundled, so the tool states that boundary (`asserts` / `does_not_assert`) and ships the fixtures
  that let you close it — `conftest test` / `policy_check` for the Rego, `tfpolicy validate` +
  `tfpolicy test` for the HCL. Authored rules carry a `policy:` rule id, never the native
  `arkwarden:` source, because the finding is produced by your conftest running your committed
  policy. See [authoring policy from a standard](policy-authoring.md).
- `terraform_query_inventory` — read-only inventory of the repo's `*.tfquery.hcl` **query files**
  (Terraform 1.14 `list` blocks): per file, each block's resource type, local name, `provider`,
  `limit` and `include_resource`. Discovery input for Assess only — a `list` block describes
  infrastructure that is *not* under Terraform management, so its results **never** produce findings
  and **never** drive remediation. Enforced three ways: the module has no concern-builder,
  `.tfquery.hcl` is not a `.tf` (so the fix loop drops it), and it matches no `allowed_paths` glob
  (so the push guardrail refuses to write one).
- `terraform_version_currency` — which provider and registry-module pins are outdated, and the newest
  release a run may bump them to. It is held back by two rules, so UpdateDependencies (alias
  `ModuleUpgrade`), Remediate and ModernizeDeprecated never propose a hostile release.
  **The HashiCorp hold:** no HashiCorp release (a provider in the `hashicorp` namespace, or a module
  published by it) published on or after 5 December 2026 is ever named as `latest`,
  `newest_satisfying` or `latest_in_major`. On that day two HashiCorp bot accounts pushed
  secret-stealing workflows to twelve HashiCorp repositories, apparently including the release
  signing key and the Terraform Registry sync token, so a later release can be correctly signed and
  hostile ([Aikido](https://www.aikido.dev/blog/stolen-hashicorp-release-keys-users-at-risk),
  [StepSecurity](https://www.stepsecurity.io/blog/hashicorp-ci-bot-compromise-timeline)). It is on by
  default; set `hashicorp_release_hold: false` once HashiCorp confirms its keys are rotated.
  **The minimum release age:** nothing younger than `minimum_release_age_days` (default `7`; `0`
  turns it off) is offered, whoever publishes it. Both are Action inputs only, never read from
  `.arkwarden.yml`. Publish dates come from the registry's v2 API; where a HashiCorp release has no
  date it is held unless it is at or below the last release published before the breach (aws
  6.75.0, azurerm 5.16.0, google and google-beta 8.12.0, hcp 0.115.0). Each row lists what it skipped
  as `skipped_releases` with the reason, and the PR body and final report name them. A pin that
  already sits on a held release is flagged `pinned_to_held_release` and reported, not bumped. The
  Action installs no Terraform or OpenTofu itself (your workflow's `setup-terraform` does), so pin
  that step to a release from before 5 December.

## The native rule pack (`arkwarden:` findings)

Thirty-three findings ArkWarden produces itself, because no upstream scanner can. They appear as
ordinary concerns with `source: arkwarden`, are re-derived on every scan (so the ✗→✓ loop and
`fix_memory` work normally), and are gated by nothing — our own code, no third-party licence.

Each rule declares a **band**, and the band — not the severity — decides what the five-status verdict
may claim. See [`docs/native-rules.md`](native-rules.md) for the full statement of what each rule
asserts and what it deliberately does not.

| Rule | Band | Verdict | What fires it |
| --- | --- | --- | --- |
| `secret-persisted-to-state` | verified | `fail` | An argument is written where the **installed provider's schema** declares a write-only (`_wo`) counterpart, so the value lands in state in plain text. `medium` for a referenced value (mechanical fix: rename + `_wo_version = 1`), `high` for a hardcoded literal (rotate first — a rename would leave the secret committed). |
| `committed-state-file` | verified | `fail` | Git **tracks** a `.tfstate` / `.tfstate.backup`, so the plaintext record of every attribute Terraform read back — resource ids, generated passwords, private keys — is in the history of every clone and fork. Asks git, not the filesystem, so a local `apply`'s untracked state is not a finding; the file is never opened, so the evidence cannot itself become the leak. |
| `hardcoded-secret-argument` | verified | `fail` | An argument, map key or variable whose **name** says it holds a credential (`password`, `token`, `client_secret`, `api_key`, …) is a string literal, so the credential is in git — in `.tf` source or a `.tfvars` input. Catches the hand-made values secret scanners miss; `high`, the value never quoted. References, secret-store pointers (ARNs, Secret Manager names, Key Vault URIs, SSM paths), masks and wholly-dummy values (`test`, `example-secret`, …) are not findings. |
| `imperative-action-trigger` | review-required | `not-code-verifiable` | A `lifecycle.action_trigger` invokes a provider `action`, so an apply does work that is outside the resource graph and absent from state. A change-control fact, not a defect. |
| `dynamic-destroy-protection` | advisory | `not-code-verifiable` | `prevent_destroy` on a **stateful** resource is bound to an expression (OpenTofu 1.12), so protection depends on plan-time input. Legitimate for multi-environment stacks — reported as unverifiable, never as a failure. |
| `recovery-disabled` | review-required | `not-code-verifiable` | A setting that lets lost data be brought back is turned off with a literal value: a skipped final snapshot, a secret with no recovery window, no cache snapshots, no point-in-time recovery, no Cloud SQL deletion protection. Right for a short-lived test environment, so a person decides. |
| `recovery-not-configured` | advisory | `not-code-verifiable` | An ElastiCache replication group, a Firestore database or a Cloud SQL instance leaves out a recovery setting whose default is off. |
| `deprecated-state-locking` | advisory | `not-code-verifiable` | A `backend "s3"` locks via `dynamodb_table` with no `use_lockfile`. Never auto-remediated: a backend edit needs `terraform init -migrate-state`. |
| `cross-dialect-syntax` | verified | `fail` | The tree uses a construct one binary cannot parse — modelled per binary's own view, not guessed from the runner. |
| `shadowed-configuration-file` | advisory | `not-code-verifiable` | A `.tofu` file shadows a `.tf` of the same name, so one of them is never loaded. |
| `deprecated-s3-bucket-argument` | verified | `fail` | The **installed provider** marks an `aws_s3_bucket` argument deprecated because the v4 split moved it out. Detection only — the migration is an `import`, not a `moved {}`. |
| `missing-required-version` | verified | `fail` | A root module declares no `required_version`. |
| `missing-required-providers` | verified | `fail` | A root module declares no `required_providers`, so every provider's source namespace and version are implicit. |
| `unpinned-provider-version` | verified | `fail` | A provider requirement admits more than one major (or carries no `version`). `~> 5.0` is confined to one major and is deliberately not reported. |
| `unpinned-required-version` | verified | `fail` | A root's `required_version` admits more than one CLI **major** (`>= 0.12`, an unbounded `>= 1.5`), so state written by a newer major cannot be read by an older one. `~> 1.9` floats within one major and is not reported. |
| `unpinned-module-version` | verified | `fail` | A registry `module {}` call admits more than one major (or carries no `version`), so a later `init` can adopt a new major of the module with no commit in the repo. Git modules pin by `?ref=` and are not judged here. The push guardrail covers constraints a run CHANGES; this covers the ones a codebase arrived with. |
| `superseded-resource-type` | advisory | `not-code-verifiable` | The configuration declares a type its ecosystem has moved past — `aws_launch_configuration`, `aws_elb`, or `data "template_file"`. Never an equivalence-proven relocation: each migration alters the resource set. |
| `name-invalid` | verified | `fail` | Off unless `.arkwarden.yml` has a `naming:` block. The literal cloud name of an Azure, Google Cloud or AWS resource (`name`, or the argument that holds it, such as `project_id` or `bucket`) breaks the length or character rule the vendor publishes for its type, so the cloud refuses it when the resource is created. A resource that predates the rule (a legacy S3 bucket) still exists under its name, and renaming it replaces it; a resource the plan creates has nothing to replace. A name built from variables is read from the plan JSON the workflow supplies (`$ARKWARDEN_PLAN_JSON_PATH`, or an untracked `plan.json` / `tfplan.json`), only for a resource that plan creates and not for a value it marks unknown or sensitive; with no plan it is skipped, and a planned name that maps to no single block in source is a coverage gap, never a pass. `naming.exempt` matches a source `type.label` and a plan address, with or without its instance key. An AWS type named only by its `Name` tag has no rule, so it is never reported here. |
| `legacy-interpolation` | advisory | `not-code-verifiable` | A whole string is one interpolation (`"${expr}"`), the HCL 0.11 form, **in a position `terraform fmt` does not reach** — inside a map literal, list, call or conditional. Positions fmt rewrites itself are deliberately silent. |
| `legacy-block-assignment` | advisory | `not-code-verifiable` | A known map argument (`config`, `vars`) is written with 0.11 block syntax instead of `= {`. |
| `untyped-variable` | advisory | `not-code-verifiable` | A `variable` declares no `type`. Applies to roots as well as modules — a type is a validation contract, not documentation. |
| `undocumented-variable` | advisory | `not-code-verifiable` | A **module's** `variable` carries no `description`. Roots are out of scope: nothing consumes their interface. |
| `undocumented-output` | advisory | `not-code-verifiable` | A **module's** `output` carries no `description`. |
| `repeated-literal` | advisory | `not-code-verifiable` | The same string appears as a VALUE ≥ `repeated_literal_threshold` times (default 3) in ONE directory, so the copies can drift apart. Block labels, map keys, `terraform{}` contents and interpolated strings never count. |
| `identifier-style` | advisory | `not-code-verifiable` | Off unless `identifier_style: snake_case`. A `resource`, `data` or `module` label is not snake_case or repeats its type; the finding names the new label and the `moved {}` block, so the rename plans as no change. |
| `name-off-convention` | advisory | `not-code-verifiable` | Off unless the `naming:` block sets a `preset` (`azure-caf`: Microsoft's abbreviation, such as `kv` or `st`, appears in the name; `google-blueprint`: Google's blueprint abbreviation, such as `bkt` or `vpc`) or a `pattern` (`{abbr}-{workload}-{env}-{region}-{instance}`). An AWS type named only by its `Name` tag (`aws_instance`, `aws_vpc`) is judged by a `pattern` without `{abbr}`, on the literal `Name` key of a literal `tags = { ... }` map. Renaming an existing cloud resource usually replaces it, so the finding is a fix only for a resource the plan shows as new. A name built from variables is judged from the supplied plan, as for `name-invalid`, and for a resource the plan creates only. |
| `provider-version-range` | advisory | `not-code-verifiable` | A **root's** `required_providers` constrains a provider to a range inside one major (`~> 6.0`) rather than an exact version **and** the root's own `.terraform.lock.hcl` has no entry for it. A lock file that records the provider clears it; a child module is never reported. Cites the 5 December 2026 HashiCorp breach. |
| `missing-provider-lock-file` | advisory | `not-code-verifiable` | A root that uses providers has no `.terraform.lock.hcl` beside it. A walk that stopped early is a coverage gap, not a finding. |
| `single-platform-lock-file` | advisory | `not-code-verifiable` | A lock-file entry carries at most one `h1:` and one `zh:` hash, so its checksums cover one platform. |
| `ci-init-upgrade` | review-required | `not-code-verifiable` | A CI pipeline file runs `terraform` / `tofu` / `terragrunt init -upgrade` (or sets `TF_CLI_ARGS_init` to it), re-resolving providers on every run and ignoring the lock file. |
| `auto-merged-provider-updates` | review-required | `not-code-verifiable` | Renovate `automerge` reaches Terraform provider updates, or a workflow auto-merges Dependabot PRs while Dependabot covers `terraform`, with no seven-day wait (`minimumReleaseAge` / `cooldown`). |
| `lock-file-post-breach-release` | verified | `fail` | A lock file pins a `hashicorp/*` provider above the last release HashiCorp published before the breach (aws 6.75.0, azurerm 5.16.0, google and google-beta 8.12.0, hcp 0.115.0). `high`. |
| `lock-file-changed-after-breach` | advisory | `not-code-verifiable` | A lock file with `hashicorp/*` entries this package cannot date was last committed (per git) on or after 5 December 2026. |

The eight `style` rules at the bottom (all but `name-invalid`, which is placed with its kind) are the one group that cites **no** compliance control, and the
registry test asserts they cite none — a missing `description` is not a control question, and forcing
a citation would be worse than an empty one.

`secret-persisted-to-state` does not fire on a resource that has **already** migrated to `_wo`. It
deliberately stops there: it does not suppress other scanners' stale "password stored in plaintext"
findings on the same block, because deciding another tool's finding is stale would mean pattern-matching
its message text, and waving away a real finding is a worse failure than leaving a stale one visible.

Two rules need the **installed provider schema** — `secret-persisted-to-state` and
`deprecated-s3-bucket-argument` — and they go blind together, because it is the same one input. When
it is unavailable (the directory is not `terraform init`-ed, or Terraform is not installed) neither
runs and the scan reports `arkwarden:provider-schema` as an explicit **coverage gap** rather than
an empty pass. The gap is named for the shared precondition rather than for one rule.
