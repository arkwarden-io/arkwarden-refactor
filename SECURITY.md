# Security Policy

ArkWarden runs AI coding agents with write access to repositories and CI
secrets, and is positioned for security- and compliance-sensitive (incl.
UK/EU public-sector) use. We take vulnerability reports seriously.

## Reporting a vulnerability

**Do not open a public issue for security vulnerabilities.**

Report privately via GitHub's [private vulnerability reporting](https://github.com/arkwarden-io/arkwarden-refactor/security/advisories/new)
(Security → Report a vulnerability), or email **<security@arkwarden.io>**.

Please include:

- A description of the issue and its impact.
- Steps to reproduce (a minimal workflow/repo is ideal).
- Affected version / action ref (tag or commit SHA).
- Any logs or proof-of-concept (redact secrets).

## What to expect

- **Acknowledgement** within 3 working days.
- **Triage + initial assessment** within 10 working days. Both clocks start when
  the report reaches us through either route above, and a report that has gone
  unanswered past the first one is our miss: send it again through the other
  route rather than reading the silence as a refusal.
- A coordinated **disclosure timeline** agreed with you; we aim to ship a fix
  and publish a GitHub Security Advisory (with credit, if you wish) within 90
  days, sooner for actively-exploited issues.

Once triaged, we aim to ship a fix within:

| Severity | Target |
| --- | --- |
| Critical — actively exploited, or unauthenticated impact on the guardrails | 7 days |
| High | 30 days |
| Medium | 90 days |
| Low | the next scheduled release |

These are targets from triage, not guarantees; if we are going to miss one we
will tell you rather than let the date pass quietly. An actively-exploited
vulnerability additionally starts the regulatory reporting clock described under
[Regulatory reporting](#regulatory-reporting) below.

How a security fix is released without waiting for the normal cadence is in
[EMERGENCY-RELEASE.md](EMERGENCY-RELEASE.md).

## Safe harbour

If you make a good-faith effort to follow this policy while researching a
vulnerability, we will not pursue or support legal action against you, and we
will work with you to understand and resolve the issue quickly. Good faith
means: only test against your own repositories and installations, do not access,
modify or retain data that is not yours, do not degrade the service for others,
give us reasonable time to fix before public disclosure, and stop as soon as you
have enough to write the report. If you are unsure whether something is in
bounds, ask first at <security@arkwarden.io> — asking is always in bounds.

This is not a bug-bounty programme; we pay no monetary rewards. We do credit
researchers in the advisory unless you would rather we didn't.

## Scope

In scope: the action runtime, the MCP tool surface, the dependency-bootstrap
path, the guardrails (push/shell/secret/path enforcement), and the credential
handling in CI. Out of scope: vulnerabilities in third-party scanners
(`terraform`, `tflint`, `trivy`, `checkov`, …) or LLM providers — report those
upstream, though we welcome a heads-up if ArkWarden's use amplifies them.

For the threat model itself — the trust boundaries, the threats each guardrail
answers, and an explicit list of what the product does **not** claim — see
[`ASSURANCE_CASE.md`](ASSURANCE_CASE.md). If it overstates what the code does,
that is worth reporting too.

## Supported versions and support period

Releases are cut from `main` by the release workflow. Each one is a `vX.Y.Z`
tag with a GitHub Release (the signed SBOM attached), the same version published
to npm as `@arkwarden/refactor`, and two float tags moved onto it: `vX` and `vX.Y`.
Workflows normally pin the minor float, `@v0.1` today — before 1.0 a breaking change
bumps the minor, so `@v0` would carry a workflow across one. The
[README](README.md#versioning-and-pinning) sets out the pinning trade-offs.

- **Supported: the latest minor line.** Security fixes land on `main` and ship
  in the next patch release of the current minor line, which moves `v0` and that
  line's `v0.N` float to it. There are no release branches and no backports: a
  minor line stops receiving fixes once the next one is released, and a pin to
  an older float, an exact tag or a commit SHA receives nothing until it is moved
  up. Breaking changes between minor lines are listed in
  [`CHANGELOG.md`](CHANGELOG.md).
- **Support period: 5 years.** Infrastructure tooling sits in CI pipelines for
  years, so we do not claim a shorter expected use time than that.
- **Security updates stay available.** Each security update remains available
  for at least 10 years after it is issued, or for the rest of the support
  period if that is longer. Its release tag, GitHub Release and npm version are
  not deleted or unpublished within that window, and its commit stays
  retrievable by SHA.

The version identity that matters is the `package.json` version, which CI enforces
is equal to `metadata.component.version` inside the SBOM. A float tag moves with
every release and `main` with every merge, so **neither a float tag nor a branch
name is a version identifier** for audit or regulatory purposes — cite the
`package.json` version together with the commit SHA.

### What the SBOM covers

Each release carries `arkwarden.cdx.json`, a CycloneDX SBOM with a detached
Ed25519 signature; `pnpm sbom` regenerates the same document for any commit.
It is built from `pnpm-lock.yaml` and lists **every npm package locked there**
— name, version, purl and the registry's integrity hash. The published action
bundles its runtime dependencies into `dist/`, so they are all in that list,
alongside the development and build tooling (test runner, linter, bundler) that
never ships. The SBOM does not say which entries are bundled and which are
build-only, and it carries no dependency graph. Packages resolved from git or a
local link rather than a registry version are left out.

A vulnerability in a third-party copy that ships inside `dist/` is in scope for
this policy, and the SBOM is where those copies are listed: a scanner that finds
an outdated package in `dist/` can match it to an entry above by name and
version. The reverse does not hold. `dist/` itself carries no manifest, so a
scanner reading only the bundle cannot see what was inlined, and the SBOM does
not mark which entries are bundled; the list above is the one to read.

It does **not** inventory anything the lockfile does not pin:

- the scanners a run executes — `terraform`, `tflint`, `trivy`, `checkov` and
  the rest — whether installed by the workflow, the runner or the Docker image;
- the agent CLIs' contents. Claude Code and opencode appear as the npm packages
  the lockfile pins, but what those packages contain, such as Claude Code's
  prebuilt native binary, is not broken down;
- the repository's local dogfooding Docker image (it is not shipped): its base
  (`ubuntu:26.04`) and OS packages, the GitHub
  runner image, or the Node.js runtime the action runs on;
- Terraform providers and modules fetched while scanning a repository.

## Regulatory reporting

ArkWarden is developed as a product placed on the market, so an
**actively-exploited** vulnerability may carry statutory reporting duties on a
**24-hour** clock in addition to the coordinated-disclosure process above. That
clock starts when we hold credible evidence that a vulnerability in a released
version is being exploited, and it runs in parallel with — never instead of — the
coordinated-disclosure timeline agreed with you. The same duty attaches to a
severe incident affecting the security of the product. Reporting to us never
depends on any of that — report first, we handle the rest.

## Related products

`arkwarden-mcp` (published to npm) is covered by this policy and the same
contact. ArkWarden Cloud has its own policy in the `arkwarden-cloud` repository,
sharing the same security address, the same 3-working-day acknowledgement, and
the same safe-harbour terms.
