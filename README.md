# ArkWarden Refactor

[![License: AGPL v3 or later](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](LICENSE)
[![CI](https://github.com/arkwarden-io/arkwarden-refactor/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/arkwarden-io/arkwarden-refactor/actions/workflows/test.yml)
[![Version](https://img.shields.io/badge/version-0.1.4)](package.json) <!-- x-release-please-version -->

**ArkWarden Refactor brings your Terraform up to best practice — automatically, as reviewable pull requests.**

> 🌐 **Languages:** [🇩🇪 Deutsch](docs/i18n/README.de.md) · [🇪🇸 Español](docs/i18n/README.es.md) · [🇵🇱 Polski](docs/i18n/README.pl.md) · [🇷🇴 Română](docs/i18n/README.ro.md) — condensed summaries; this English README is canonical.

ArkWarden Refactor is the open-source ([AGPL-3.0-or-later](#licence)) part of ArkWarden: a GitHub Action and
agent runtime that runs in your CI. Point it at a repository and it scans the Terraform with standard deterministic tools, then opens **one scoped,
reviewable pull request per concern** that fixes the issue and **proves it fixed** by re-scanning the
branch (✗ → ✓). It never auto-merges — a human always reviews.

- **It proves its own fixes.** The PR body records `✗ → ✓ <rule> resolved`, produced by re-running the
  same deterministic scanners on the branch. Anyone can reproduce it — evidence, not a claim.
- **Tools decide, the LLM assists.** Findings come from `terraform fmt`/`validate`, tflint, Trivy and
  Checkov — not the model's opinion. The agent only applies the minimal, constrained fix.
- **One scoped PR per concern.** Small, reviewable diffs on stable `remediate/<id>` branches. Re-runs
  update the existing PR rather than opening duplicates.
- **Guardrails enforced in code, not prompts.** Terraform-only edits, no inlined secrets, no destroying
  stateful data, never auto-merges — all fail-closed at push time.
- **Module-aware.** Fixes land at the module source, version upgrades arrive as scoped `chore(deps)`
  PRs, and resource piles become module calls only when a pure-`moved` plan proves the refactor is a
  no-op.
- **Bring your own key, no hosted backend.** Supply your own LLM key, pointed at an approved endpoint
  where data residency matters. Nothing leaves your runner that you didn't configure.

## Quickstart

```yaml
name: ArkWarden — Terraform remediation
on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1" # weekly drift sweep

permissions:
  contents: write # push the remediation branch
  pull-requests: write # open the PR

jobs:
  remediate:
    runs-on: ubuntu-latest
    steps:
      # Pin third-party actions to a commit SHA — a tag can be force-repointed.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1

      # install the Terraform best-practice toolchain (absent tools are skipped, never fatal)
      - uses: hashicorp/setup-terraform@b9cd54a3c349d3f38e8881555d616ced269862dd # v3
        with:
          terraform_version: 1.17.3
      - uses: terraform-linters/setup-tflint@1cf010d3c7aef302051ccdb68c14c5dc2efa34ef # v6.3.1
        with:
          tflint_version: v0.66.0
      - uses: aquasecurity/setup-trivy@81e514348e19b6112ce2a7e3ecbafe19c1e1f567 # v0.3.1
        with:
          version: v0.76.2 # pin the TOOL too: a SHA-pinned action still installs floating-latest
      - run: pipx install checkov==3.3.22

      - name: Run ArkWarden
        uses: arkwarden-io/arkwarden-refactor@v0.1
        with:
          mode: remediate
          severity_threshold: medium # only act on medium+ concerns
          max_prs: 1 # one scoped PR per run
        env:
          # bring your own LLM key (BYOK)
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GITHUB_TOKEN: ${{ github.token }}
```

> **Ready-to-use workflows:** [`examples/`](examples/) has copy-pasteable workflows — scheduled
> [remediation](examples/remediate.yml), [behaviour-preserving refactors](examples/refactor.yml),
> [comment-triggered fixes](examples/comment-fix.yml), and the full
> [SARIF + plan-gate + policy setup](examples/remediate-advanced.yml).

## How it works

```mermaid
flowchart LR
  A[Scan<br/>fmt · validate · tflint<br/>Trivy · Checkov] --> B[Concerns<br/>severity-ranked,<br/>grouped]
  B --> C[Fix<br/>minimal change,<br/>Terraform-only]
  C --> D[Validate<br/>fmt · validate · tflint]
  D --> E[Plan gate<br/>optional, with creds]
  E --> F[Open one<br/>scoped PR]
  F --> G[Re-scan branch<br/>✗ → ✓ proof]
  G -.->|regression / needs-human| H[Label for a human]
```

**Scanners find the problem, the agent applies the minimal fix, and the scanners verify it** before a
single PR is opened. Coverage is inherited, not reinvented: findings come from the scanners ArkWarden
runs (Checkov's 1,000+ policies, Trivy's AVD checks, tflint's provider rulesets, `fmt`/`validate`), so
new upstream checks show up the day you update the scanner. The PR's **Validation (✗ → ✓)** section is
the part you can trust without trusting ArkWarden — re-run the same scanners on the branch and
reproduce it. Higher-risk fixes (a regression, a stateful destroy/replace, a large blast radius, a
non-deterministic plan) get a `> [!CAUTION]` banner and a `needs-human` label.

## How ArkWarden compares

|                                              | Reports findings |   Fixes the code   |   Proves the fix   |      Opens a PR      | Auto-merges |
| -------------------------------------------- | :--------------: | :----------------: | :----------------: | :------------------: | :---------: |
| **Scanners** (Checkov, Trivy, tfsec, tflint) |        ✅        |         ❌         |         ❌         |          ❌          |      —      |
| **Plan orchestrators** (Atlantis, Digger)    |        ❌        |         ❌         |         ❌         |  comments on yours   |     ❌      |
| **Dependency bots** (Dependabot, Renovate)   |    ✅ (deps)     | ✅ (version bumps) |         ❌         |          ✅          |  optional   |
| **Auto-fix AI bots**                         |     partial      |         ✅         |       rarely       |          ✅          |    often    |
| **ArkWarden**                                |        ✅        |         ✅         | ✅ (✗ → ✓ re-scan) | ✅ (one per concern) |  **never**  |

## Modes

A run is one **mode** — the verb it performs. Pin it with the `mode:` input for a deterministic CI
run (the Terraform CI modes ship an Action-owned prompt that a workflow can't override), or omit it
to let ArkWarden pick from the trigger. Full reference: **<https://arkwarden.io/docs/modes>**.

| Mode | Commits? | What it does |
| --- | :---: | --- |
| **Assess** | ❌ | Read-only security/best-practice posture scan — the PR gate. |
| **TerraformCodeReview** | ❌ | Read-only `*.tf`-only review of a human PR (security, state-safety, version pins, module hygiene). The gate comes from a base-vs-head scan; proven fixes land via `@arkwarden apply`. [How it works](docs/terraform-code-review.md). |
| **PolicyGate** | ❌ | Read-only OPA/conftest policy gate (PASS / FAIL / INCONCLUSIVE). |
| **DriftDetect** | ❌ | Read-only scheduled drift check — `terraform plan` vs live state. |
| **ComplianceAudit** | ❌ | Read-only controls audit mapped to `required_controls`, emits OSCAL. |
| **Remediate** | ✅ | Fixes the top finding group, one scoped PR, proven by a ✗→✓ re-scan. |
| **Refactor** | ✅ | Behaviour-preserving modularise/normalise, proven `equivalent: true`. |
| **RemediateAndRefactor** | ✅ | Fix + modularise in one PR with two distinct proofs. |
| **UpdateDependencies** | ✅ | Bumps stale provider/module pins, proven by equivalence or a reviewed plan. |
| **ModernizeDeprecated** | ✅ | Migrates deprecated patterns, one class per PR, proven by a reviewed plan. |
| **CostOptimization** | ✅ | infracost-quantified rightsizing PRs (needs `INFRACOST_API_KEY`). |

Plus general verbs auto-selected from the trigger — **Build**, **Review**, **IncrementalReview**,
**AddressReviews**, **Fix**, **Plan**, **SummarizePr**, **ResolveConflicts**, **Task**. ArkWarden
**never auto-merges** — every PR is left for human review.

### Signed evidence

The compliance artefacts (`terraform_emit_evidence`, `terraform_emit_vex`) can be **signed** with a
detached Ed25519 signature so an auditor can verify them offline. Generate a keypair once, store the
private half as a repo/org secret, and pass it to the runs that emit evidence:

```bash
# one-time: generate the keypair (private key never leaves your secret store)
openssl genpkey -algorithm ed25519 -out arkwarden-signing.pem
openssl pkey -in arkwarden-signing.pem -pubout -out arkwarden-signing.pub.pem   # publish this half
base64 -w0 arkwarden-signing.pem   # → the ARKWARDEN_SIGNING_KEY secret value
```

```yaml
env:
  ARKWARDEN_SIGNING_KEY: ${{ secrets.ARKWARDEN_SIGNING_KEY }}
```

Each artefact then ships with a sibling `.sig` plus the public key + fingerprint embedded in its
`signature` metadata; verify with `arkwarden-refactor verify-evidence <bundle> <bundle>.sig <pubkey.pem>`.
Without the secret nothing breaks — artefacts honestly record `"signature": null`.

#### Signed evidence bundle — keyless, kept by the Cloud

For evidence with no key to manage, set `ARKWARDEN_KEYLESS_SIGNING: true` on a GitHub Actions run that
emits evidence, with `id-token: write` on the job. At the end of the run ArkWarden collects the files
the emit tools wrote (`terraform_emit_evidence`, `_oscal`, `_vex`), in the format every ArkWarden engine
shares:

- a **flat directory** of those files and a `manifest.json` (schema `arkwarden/evidence-manifest/v1`,
  kind `review`: the repository, the engine run id, the GitHub workflow run, the commit and each file's
  role and size);
- **`SHA256SUMS`**, in `sha256sum` format, listing every file by its bare name, `manifest.json` included;
- **`SHA256SUMS.sigstore.json`**, a Sigstore bundle (the protobuf-JSON `v0.3` format) holding a *message
  signature* over the exact bytes of `SHA256SUMS`, made with the **workflow's ephemeral OIDC identity**:
  [Fulcio][fulcio] issues a short-lived certificate bound to *this repo + workflow + commit + run*, and
  the signing is recorded in the public [Rekor][rekor] transparency log. It is never a DSSE attestation:
  the Cloud refuses one.

Only a file that still holds what its tool wrote is signed; one the agent edited afterwards is left out
and named in the log. The signature is made by the job, so a job that redeems a run-token claim (the
split-job form, which drops the job's OIDC identity) can not sign: it says so and uploads nothing.

The bundle is then uploaded to ArkWarden Cloud with the run's token (`POST /api/v1/evidence`, each
file `PUT` to its signed URL, then completion), where the Cloud verifies the signature, the certificate's
repository, commit and workflow run, re-hashes what it stored against `SHA256SUMS`, and keeps it for the
plan's retention (Team 365 days, Enterprise 1095). A plan with no hosted evidence gets a notice, any other
refusal a warning: the upload never fails the run. Anyone can check a downloaded bundle offline:

```bash
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity 'https://github.com/<owner>/<repo>/.github/workflows/<file>@refs/heads/<default-branch>' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS && sha256sum --check SHA256SUMS
```

Pin `--certificate-identity` to the workflow file on your default branch, as above, rather than a
repo-wide pattern: a pattern such as `^https://github.com/<owner>/<repo>/` also accepts a workflow on any
branch or pull request of the repository.

The signed URLs the Cloud answers are followed only to a storage host: the Cloud's own host,
`*.arkwarden.io` and `*.supabase.co` by default, or the comma-separated hosts (exact, or `.suffix` for
every subdomain) in `EVIDENCE_STORAGE_HOSTS` for a self-hosted Cloud. A run signs and uploads at most 50 MiB
of evidence and the upload gives up after five minutes.

Signing writes the workflow's identity into the public Rekor log, which is why it is opt-in.

[fulcio]: https://github.com/sigstore/fulcio
[rekor]: https://github.com/sigstore/rekor

#### Verifying ArkWarden itself

Evidence over trust applies to us too: don't take the release on faith, check it. Every version tag
publishes a signed inventory of what went into it, attached to the GitHub Release.

```bash
# 1. Download the SBOM and its detached signature from the release.
gh release download vX.Y.Z -p 'arkwarden.cdx.json*'

# 2. Verify the signature offline — no network, no trust in npm or GitHub,
#    using the public key shipped beside it.
node -e "const s=require('./arkwarden.cdx.json.sig.json');require('node:fs').writeFileSync('pub.pem',s.public_key)"
arkwarden-refactor verify-evidence arkwarden.cdx.json arkwarden.cdx.json.sig pub.pem
```

`arkwarden.cdx.json` is a **CycloneDX 1.7 SBOM of the locked dependency tree** — generated from
`pnpm-lock.yaml` (what CI actually installed from), so it describes exactly what a release installs
rather than a re-resolution of it. If you need it for a CRA or procurement dossier, that file plus
the verification above is the artefact set.

> **What this does and does not prove.** The signature binds the inventory to bytes. It does not
> assert the dependencies are free of vulnerabilities — that's what the SBOM is *for*: feed it to
> your own scanner.

<!-- -->

> **Build provenance.** Every release carries SLSA build provenance: GitHub artifact attestations
> cover the bundled action files and the SBOM, and npm attaches a provenance statement to the
> published `@arkwarden/refactor` package. Verify the package with `npm audit signatures`, or check
> the attestations on the release. The Ed25519 signature above is the offline path: it needs no
> sigstore, no transparency log, and no trust in npm. npm **trusted publishing** (OIDC) is in force,
> so this repo holds no long-lived npm token.

## Documentation

The full guides live on the docs site, **<https://arkwarden.io/docs>**. The repo keeps the
machine-generated references next to the code.

| Doc                                              | What's in it                                                                                                                | Full guide                                 |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [Action inputs & outputs](docs/action-inputs.md) | The complete `action.yml` reference (generated — never drifts)                                                              | —                                          |
| Modes                                            | Every run mode — what it does, whether it commits, and how it proves its change                                             | <https://arkwarden.io/docs/modes>          |
| [Terraform PR review](docs/terraform-code-review.md) | What the scanners decide, what the model writes, the gate, proven suggestions and `@arkwarden apply`                  | <https://arkwarden.io/docs/modes#terraform-code-review> |
| [Azure Pipelines](docs/azure-devops.md) | The read-only findings gate on Azure Repos pull requests: `akw assess --report-to azure-devops`, the status policy and the template | — |
| [After ArkWarden Import](docs/after-arkwarden-import.md) | The opt-in hand-off: Refactor opens a tidy PR stacked on an ArkWarden Import PR (docs only; the products stay separate) | — |
| [Configuration](docs/configuration.md)           | Modes, comment-scoped runs, scoping out findings, the plan gate & OIDC roles, BYOK, SARIF, repo config, scheduling, modules | <https://arkwarden.io/docs/configuration>  |
| [Security model](docs/security-model.md)         | The code-level guardrails and the trust/data-privacy story (generated from `src/mcp/guardrails.ts`)                         | <https://arkwarden.io/docs/security-model> |
| [Native rules](docs/native-rules.md)             | The `source: arkwarden` findings no upstream scanner can produce, and the bands that decide each verdict                    | —                                          |
| [Policy authoring](docs/policy-authoring.md)     | Turning a written standard into reviewable Rego with `policy_author`, enforced by `policy_check`                            | —                                          |
| [MCP server (local)](docs/mcp.md)                | `arkwarden-refactor mcp` in your IDE + pairing with HashiCorp's terraform-mcp-server                                                 | <https://arkwarden.io/docs/mcp>            |
| ArkWarden MCP server                           | `npx -y @arkwarden/mcp` — read a connected repo's Cloud findings, health score & signed evidence from your IDE agent         | <https://arkwarden.io/docs/mcp-cloud>      |
| [Tools](docs/tools.md)                           | Every MCP tool the agent uses, and the CLI binaries they shell out to                                                       | <https://arkwarden.io/docs/tools>          |
| [Supported models](docs/models.md)               | The model catalog and how selection works (generated)                                                                       | —                                          |

## Support

- **Getting started / usage** — this README, the [docs](https://arkwarden.io/docs), and the [`examples/`](examples/) workflows.
- **Bug reports & feature requests** — open a [GitHub issue](https://github.com/arkwarden-io/arkwarden-refactor/issues).
- **Security vulnerabilities** — **don't** use a public issue; see [Security](#security) below.

## Contributing

Contributions are welcome. ArkWarden standardises on **Node 24** and **pnpm 11**:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

All contributions are accepted under the [Contributor License Agreement](CLA.md) (enforced by the CLA
Assistant on your first PR). Releases are cut automatically from
[Conventional Commits](https://www.conventionalcommits.org) prefixes, so the prefix on your PR title
decides both the changelog section and the version bump. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for the full development, commit, and action-pinning conventions.

## Versioning and pinning

Reference the action at a **tag**, never at `@main`. `main` is the development branch: it moves with every merge, is not release-gated, and can contain changes that were never published.

```yaml
- uses: arkwarden-io/arkwarden-refactor@v0.1 # recommended
```

Three tags are published for every release, and which one you pick is a real trade-off:

| Pin        | Example                | Picks up                          | Use when                                        |
| ---------- | ---------------------- | --------------------------------- | ----------------------------------------------- |
| Minor      | `@v0.3`                | patches only (0.3.0 → 0.3.1)      | **Default.** Fixes without surprises.           |
| Major      | `@v0`                  | every 0.x release                 | After 1.0. See the pre-1.0 warning below.       |
| Exact      | `@v0.3.0`              | nothing — frozen                  | You bump deliberately, without a bot.           |
| Commit SHA | `@a1b2c3d… # v0.3.0`   | nothing — frozen, tamper-evident  | Strictest supply-chain policy.                  |

```yaml
- uses: arkwarden-io/arkwarden-refactor@a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0 # v0.3.0
```

Dependabot and Renovate both understand this form and will raise a PR that rewrites the SHA and the
comment together — so a SHA pin costs you nothing in upkeep but does mean you receive fixes only when
you merge that PR.

Every release is published to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers)
and ships a signed CycloneDX SBOM as a release asset. See [`SECURITY.md`](SECURITY.md) for verification
steps and the supported-version window.

## Security

ArkWarden runs AI coding agents with write access to repositories and CI secrets, and is positioned for
security- and compliance-sensitive use. **Please don't open public issues for vulnerabilities** — report
them privately via [GitHub Security Advisories](https://github.com/arkwarden-io/arkwarden-refactor/security/advisories/new).
See [`SECURITY.md`](SECURITY.md) for scope, supported versions, and response targets.

## Licence

ArkWarden is licensed under the **GNU Affero General Public License v3.0 or later** (AGPL-3.0-or-later).

A commercial licence is also available for organisations that cannot use ArkWarden under the AGPL, for example to embed it in a closed-source product or to run a modified version as a service without publishing the changes. Contact [contact@arkwarden.io](mailto:contact@arkwarden.io).

## Trade marks

ArkWarden™ is a trade mark of ArkWarden Ltd. Terraform is a trademark of HashiCorp, Inc. Azure is a trademark of Microsoft Corporation. GitHub is a trademark of GitHub, Inc. Other names are trademarks of their owners. ArkWarden is not affiliated with, endorsed by or sponsored by any of them; their names are used only to say what the software works with.
