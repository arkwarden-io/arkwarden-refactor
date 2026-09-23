# Security Policy

Infraweaver runs AI coding agents with write access to repositories and CI
secrets, and is positioned for security- and compliance-sensitive (incl.
UK/EU public-sector) use. We take vulnerability reports seriously.

## Reporting a vulnerability

**Do not open a public issue for security vulnerabilities.**

Report privately via GitHub's [private vulnerability reporting](https://github.com/infraweaver-io/infraweaver-action/security/advisories/new)
(Security → Report a vulnerability), or email **<security@infraweaver.io>**.

Please include:

- A description of the issue and its impact.
- Steps to reproduce (a minimal workflow/repo is ideal).
- Affected version / action ref (tag or commit SHA).
- Any logs or proof-of-concept (redact secrets).

## What to expect

- **Acknowledgement** within 3 working days.
- **Triage + initial assessment** within 10 working days.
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

## Safe harbour

If you make a good-faith effort to follow this policy while researching a
vulnerability, we will not pursue or support legal action against you, and we
will work with you to understand and resolve the issue quickly. Good faith
means: only test against your own repositories and installations, do not access,
modify or retain data that is not yours, do not degrade the service for others,
give us reasonable time to fix before public disclosure, and stop as soon as you
have enough to write the report. If you are unsure whether something is in
bounds, ask first at <security@infraweaver.io> — asking is always in bounds.

This is not a bug-bounty programme; we pay no monetary rewards. We do credit
researchers in the advisory unless you would rather we didn't.

## Scope

In scope: the action runtime, the MCP tool surface, the dependency-bootstrap
path, the guardrails (push/shell/secret/path enforcement), and the credential
handling in CI. Out of scope: vulnerabilities in third-party scanners
(`terraform`, `tflint`, `trivy`, `checkov`, …) or LLM providers — report those
upstream, though we welcome a heads-up if Infraweaver's use amplifies them.

For the threat model itself — the trust boundaries, the threats each guardrail
answers, and an explicit list of what the product does **not** claim — see
[`ASSURANCE_CASE.md`](ASSURANCE_CASE.md). If it overstates what the code does,
that is worth reporting too.

## Supported versions and support period

Security fixes target the default branch (`main`). Pin the action to a commit
SHA in production (see [`CONTRIBUTING.md`](CONTRIBUTING.md)).

- **Support period: 5 years.** Infrastructure tooling sits in CI pipelines for
  years, so we do not claim a shorter expected use time than that.
- **Security fixes land on `main` and stay in history.** Every commit is
  permanently retrievable by SHA, and `pnpm sbom` reproduces a signed CycloneDX
  inventory for any commit — so "available" means verifiable, not just present.

The version identity that matters is the `package.json` version, which CI enforces
is equal to `metadata.component.version` inside the SBOM. Consumers track `main`,
so **a branch name is not a version identifier** for audit or regulatory
purposes — cite the `package.json` version together with the commit SHA.

## Regulatory reporting

Infraweaver is developed as a product placed on the market, so an
**actively-exploited** vulnerability may carry statutory reporting duties on a
**24-hour** clock in addition to the coordinated-disclosure process above. That
clock starts when we hold credible evidence that a vulnerability in a released
version is being exploited, and it runs in parallel with — never instead of — the
coordinated-disclosure timeline agreed with you. The same duty attaches to a
severe incident affecting the security of the product. Reporting to us never
depends on any of that — report first, we handle the rest.

## Related products

`infraweaver-mcp` (published to npm) is covered by this policy and the same
contact. Infraweaver Cloud has its own policy in the `infraweaver-ui` repository,
sharing the same security address, the same 3-working-day acknowledgement, and
the same safe-harbour terms.
