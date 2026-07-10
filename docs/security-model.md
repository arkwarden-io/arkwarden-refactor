# Security model

<!-- GENERATED FILE — do not edit by hand. -->
<!-- Regenerate with `pnpm docs:security` after changing src/mcp/guardrails.ts. -->

The code-level guardrails and the trust / data-privacy story — what happens to your code and who's in
control. For vulnerability reporting and supported versions, see [SECURITY.md](../SECURITY.md).

📖 **Full guide:** <https://terramend.dev/docs/security-model>

> This page is generated from source by `pnpm docs:security` (see
> `scripts/generate-security-docs.ts`). Edit the code, not this file — CI fails if it drifts.

## No cloud credentials, ever

Terramend never holds cloud credentials. The optional plan gate authenticates via **GitHub OIDC** to a
least-privilege, plan-only role you control; nothing is persisted between runs. Unlike a platform that
stores third-party connections on your behalf, there is no credential store to breach — the runner
assumes a short-lived, federated role and discards it when the job ends.

LLM access is **bring-your-own-key (BYOK)**: you supply your own key pointed at an approved endpoint
where data residency matters. Nothing leaves your runner that you didn't configure.

## Terraform-write guardrails (enforced in code)

These modes may write Terraform and open PRs — Remediate, RefreshRemediation, Refactor, RemediateAndRefactor, UpdateDependencies, ModernizeDeprecated, CostOptimization. Every other mode is
unaffected. All limits below fail **closed** at push time; they are code, not prompt text.

- **Path allow-list.** Writes are restricted to Terraform sources only:
  `**/*.tf`, `**/*.tfvars`.
  - With the `terratest` input enabled, the allow-list also permits the Terratest scaffold:
    `**/*_test.go`, `**/*.tftest.hcl`, `test/**`, `tests/**`, `go.mod`, `go.sum`.
  - With the `docs` input enabled, the allow-list also permits documentation:
    `modules/**/README.md`, `docs/terramend/**/*.md`.
- **No inlined secrets.** A fix that would write a secret literal into Terraform is rejected.
- **No stateful destroy.** A change that would destroy/replace stateful data is blocked (the plan
  gate, when creds are present, backs this with a real plan).
- **Never auto-merges.** A human always reviews; Terramend only ever opens a PR.
- **Equivalence hard-fail (Refactor / config-preserving dependency bumps).** A refactor that cannot
  prove behaviour-preservation — same resource set, identical arguments, every relocated address
  covered by a `moved {}` block, `validate` + `fmt` clean — must not reach a human. The gate refuses
  rather than warns.
- **PR caps.** Concurrency and hourly limits bound how many PRs a run may open.

## Signed evidence

The compliance artefacts (`terraform_emit_evidence`, `terraform_emit_vex`) are signed with a detached
**Ed25519** signature when `TERRAMEND_SIGNING_KEY` is configured, and verifiable offline with
`terramend verify-evidence <bundle> <sig> <pubkey>`. No key ⇒ the artefact records an explicit
`"signature": null` — honesty over theatre. The key never appears in logs or subprocess
environments (it matches the sensitive-name redaction and the default-deny env filter).

### Keyless (Sigstore) attestation — second tier

In GitHub Actions, set `TERRAMEND_KEYLESS_SIGNING=true` to ALSO emit a keyless Sigstore attestation
(`<artefact>.sigstore.json`) beside each evidence/VEX file. It signs an in-toto v1 statement — whose
subject is the artefact by sha256 digest — with the workflow's ephemeral GitHub Actions OIDC identity:
Fulcio issues a short-lived cert bound to *this repo + workflow + run*, and the event is recorded in the
public **Rekor** transparency log. There is no key to distribute — a verifier checks the CERTIFICATE
IDENTITY (the workflow SAN + the GitHub OIDC issuer), not a pinned fingerprint. It reuses the same OIDC
identity Terramend already mints tokens with, so **no extra workflow permission is needed beyond the
`id-token: write` Terramend already requires**. Best-effort: a Fulcio/Rekor outage logs and leaves the
deterministic bundle (+ Ed25519 `.sig`) intact — it never blocks emitting evidence. Verify it with the
Cloud MCP server's `terramend_verify_keyless` tool.

## Policy-as-code

The optional `policy_check` gate shells out to **conftest** (Open Policy Agent) to evaluate your Rego
against the plan. Absent conftest or a policy directory, it degrades green (skipped) — never fatal.

## Sandbox isolation

The agent runs under OS-level isolation (mount/PID namespaces, read-only `.git` binds, push
restrictions). The `security-tests` workflow spawns a real agent, instructs it to attack the sandbox
(read secrets, write `.git/hooks`, push a protected branch), and asserts each attack fails.

## Supply chain

CI workflows run with least-privilege tokens and SHA-pinned third-party actions. `pnpm sbom` builds
a CycloneDX SBOM (`terramend.cdx.json`) from the same lockfile CI installs from, so a downstream
scanner can answer
"does the new CVE in package X affect Terramend?" without cloning the repo. A scheduled mutation-
testing workflow (Stryker) guards the guardrail surface itself: it fails when the tests would no
longer catch a broken guardrail.

---

_Maintained on the Terramend docs site as the fuller narrative; this in-repo copy is the
source-generated guardrail reference._
