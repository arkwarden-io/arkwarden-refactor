# ArkWarden workflow library

Copy-paste GitHub Actions workflows for running ArkWarden — the Terraform
security **assessor + remediator** — in your CI. Drop one into `.github/workflows/`
in your repo and adjust the inputs.

Set your model provider key as a repository secret. The workflows pass `ANTHROPIC_API_KEY`; for another
provider, change that line in `env:`. The self-hosted runner workflow uses your own endpoint instead.

Each example uses `arkwarden-io/arkwarden-refactor@v0.2` — the **minor** float, so you get patch fixes without being carried across a breaking change (pre-1.0, a breaking change bumps the minor). For stricter supply-chain control, pin the action — and the third-party setup actions — to a commit SHA instead of a tag. See [Versioning and pinning](../../README.md#versioning-and-pinning).

This is the **curated starter set** — a handful of end-to-end workflows for the
common production shapes. The parent [`examples/`](../README.md) directory is the
full catalogue: one file per mode or feature (cost, compliance, drift, CSPM
ingestion, localisation, …) plus an all-inputs reference.

| Workflow | Trigger | What it does |
| ---------- | --------- | -------------- |
| [`arkwarden-daily-security-scan.yml`](./arkwarden-daily-security-scan.yml) | Schedule (daily) + manual | Opens a scoped, **proven** fix PR for the most serious Terraform security issues every morning. |
| [`arkwarden-pr-gate.yml`](./arkwarden-pr-gate.yml) | Pull request (`*.tf` changes) | **Blocks** a PR that introduces a *new* high/critical finding — without flooding on pre-existing backlog. Opens no PRs. |
| [`arkwarden-policy-gate.yml`](./arkwarden-policy-gate.yml) | Pull request (`*.tf` or Rego changes) + manual | Runs **your own** policy-as-code (OPA/conftest Rego) as a read-only CI gate and fails the check on a violation. conftest evaluates a *plan*, which a separate credentials job must produce and redact (the gate job itself holds no cloud credentials), so without one it reports **NOT VERIFIED** rather than a false green. Opens no PRs. |
| [`arkwarden-refactor.yml`](./arkwarden-refactor.yml) | Manual | The **Refactor** verb: lifts a cluster of resources into a module, rewrites the root to call it, and authors a `moved {}` block for **every** relocated address — then proves the change is a no-op with the keys-free equivalence check. An uncovered move **hard-blocks** the push. Third-party module adoption ships `proposed — unproven`. |
| [`arkwarden-self-heal.yml`](./arkwarden-self-heal.yml) | `workflow_run` (your CI failed on a `remediate/*` PR) | **Self-heals** a remediation PR whose own CI went red: re-derives the fix on the current base, re-proves it ✗→✓, force-updates the PR, or escalates to `needs-human`. On by default; **capped at 3 auto-retries** per PR, then handed to a human (never loops). |
| [`arkwarden-weekly-refresh.yml`](./arkwarden-weekly-refresh.yml) | Schedule (weekly) + manual | Housekeeping sweep: refreshes stale fix PRs, closes ones already resolved upstream, heals red ones, labels human-touched ones. Stops zombie PRs piling up. |
| [`arkwarden-self-hosted-runner.yml`](./arkwarden-self-hosted-runner.yml) | Manual | Runs remediation on **your own self-hosted runner** instead of a GitHub-hosted one — paired with a **self-hosted OpenAI-compatible model** (vLLM / Ollama / TGI), so prompts and Terraform go to your own model endpoint. The run is not air-gapped: it still needs GitHub, and npm or a mirror, because the Action installs its own CLI from npm at the start of each run (`npm_config_*` variables are passed through). |

## Why these aren't "point a coding agent at security with a prompt"

Generic async coding agents take a paragraph of English as the instruction
(*"you are a security agent, find vulnerabilities and fix them"*). That is
non-deterministic, prompt-injectable, and has no Terraform threat model. ArkWarden
is built the other way around:

| | Generic coding agent | **ArkWarden** |
| --- | --- | --- |
| Security logic | A free-text prompt you write | A **vetted, Action-owned** Terraform standard you *can't* override from the workflow (the security boundary) |
| What's flagged | Whatever the model decides | **Deterministic scanners** (terraform validate, trivy, checkov, …) decide; severity + dedup are stable |
| Proof a fix works | "Trust me" | Every fix **re-scanned ✗→✓**, plan-judged in a separate credentials job (the agent job holds no cloud credentials), blast-radius + cost surfaced |
| Stale / broken fix PRs | Pile up | **Self-heal + weekly refresh** (the workflows above) |
| Where your code runs | The vendor's cloud VM | Your own CI runner — GitHub-hosted **or self-hosted**. Your Terraform goes to the model provider you configure: any OpenAI-compatible endpoint (self-hosted vLLM / Ollama / TGI, HuggingFace, Azure OpenAI) or your own provider key. With no key, a public repository not connected to Cloud (or any with `allow_free_model: true`) sends it to a free hosted model. Cloud plans with managed models can also route to an **EU Bedrock** proxy. |

Because `mode: assess` / `mode: remediate` / `mode: RefreshRemediation` ship the
Action-owned standard, these examples deliberately carry **no `prompt:`** — a
workflow prompt for a vetted mode is ignored.

## Security notes

- **Least privilege.** Each workflow grants only the `permissions:` it needs.
  Keep them scoped; don't widen to `write-all`.
- **`workflow_run` (self-heal).** Runs on the default branch with write access, so
  it only acts on ArkWarden's own `remediate/*` branches and only checks out the
  base — it never executes untrusted PR-head code. See the header of
  [`arkwarden-self-heal.yml`](./arkwarden-self-heal.yml).
- **Issue/comment triggers.** None of these use them, but if you add one, gate it
  with an actor allowlist (e.g. `if: contains(fromJSON('["maintainer-login"]'), github.actor)`)
  so an outside contributor can't drive a privileged run.
- **Enable PR creation.** The PR-opening workflows need Settings → Actions →
  General → "Allow GitHub Actions to create and approve pull requests".

## Reporting to ArkWarden Cloud (optional)

These run on the Action alone — results stay in CI (PR + SARIF). To also light up the
ArkWarden Cloud dashboard, the run has to authenticate to Cloud one of two ways
(set `API_URL` / `API_ALLOWED_HOSTS` either way):

- **Tokenless GitHub App (recommended).** If the ArkWarden GitHub App is installed
  on the repo, just add `id-token: write` to the workflow's `permissions:`. The run
  mints a GitHub Actions OIDC token proving the App's repo identity, and Cloud mints
  a short-lived run token back — **no secret, no `api_token`**. This is the path the
  dashboard‑dispatched listener uses, so it's required there.
- **Org token.** Pass `api_token: ${{ secrets.ARKWARDEN_API_TOKEN }}` under `with:`
  (a `akw_…` token from the Cloud **Tokens** page). Use this when you can't grant
  `id-token: write` or aren't using the App.

If you grant neither, the run can't reach Cloud and logs a one-line hint saying so
(`run-context HTTP 401`); it still completes without ArkWarden Cloud. See the Cloud docs for the
full connect contract.
