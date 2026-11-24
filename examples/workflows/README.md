# Infraweaver workflow library

Copy-paste GitHub Actions workflows for running Infraweaver — the Terraform
security **assessor + remediator** — in your CI. Drop one into `.github/workflows/`
in your repo and adjust the inputs.

Each example uses `infraweaver-io/infraweaver-action@v0.3` — the **minor** float, so you get patch fixes without being carried across a breaking change (pre-1.0, a breaking change bumps the minor). For stricter supply-chain control, pin the action — and the third-party setup actions — to a commit SHA instead of a tag. See [Versioning and pinning](../../README.md#versioning-and-pinning).

This is the **curated starter set** — a handful of end-to-end workflows for the
common production shapes. The parent [`examples/`](../README.md) directory is the
full catalogue: one file per mode or feature (cost, compliance, drift, CSPM
ingestion, localisation, …) plus an all-inputs reference.

| Workflow | Trigger | What it does |
| ---------- | --------- | -------------- |
| [`infraweaver-daily-security-scan.yml`](./infraweaver-daily-security-scan.yml) | Schedule (daily) + manual | Opens a scoped, **proven** fix PR for the most serious Terraform security issues every morning. |
| [`infraweaver-pr-gate.yml`](./infraweaver-pr-gate.yml) | Pull request (`*.tf` changes) | **Blocks** a PR that introduces a *new* high/critical finding — without flooding on pre-existing backlog. Opens no PRs. |
| [`infraweaver-policy-gate.yml`](./infraweaver-policy-gate.yml) | Pull request (`*.tf` or Rego changes) + manual | Runs **your own** policy-as-code (OPA/conftest Rego) as a read-only CI gate and fails the check on a violation. conftest evaluates a *plan*, so without cloud credentials it reports **INCONCLUSIVE** rather than a false green. Opens no PRs. |
| [`infraweaver-refactor.yml`](./infraweaver-refactor.yml) | Manual | The **Refactor** verb: lifts a cluster of resources into a module, rewrites the root to call it, and authors a `moved {}` block for **every** relocated address — then proves the change is a no-op with the keys-free equivalence check. An uncovered move **hard-blocks** the push. Third-party module adoption ships `proposed — unproven`. |
| [`infraweaver-self-heal.yml`](./infraweaver-self-heal.yml) | `workflow_run` (your CI failed on a `remediate/*` PR) | **Self-heals** a remediation PR whose own CI went red: re-derives the fix on the current base, re-proves it ✗→✓, force-updates the PR, or escalates to `needs-human`. On by default; **capped at 3 auto-retries** per PR, then handed to a human (never loops). |
| [`infraweaver-weekly-refresh.yml`](./infraweaver-weekly-refresh.yml) | Schedule (weekly) + manual | Housekeeping sweep: refreshes stale fix PRs, closes ones already resolved upstream, heals red ones, labels human-touched ones. Stops zombie PRs piling up. |
| [`infraweaver-self-hosted-runner.yml`](./infraweaver-self-hosted-runner.yml) | Manual | Runs remediation on **your own self-hosted runner** instead of a GitHub-hosted one — paired with a **self-hosted OpenAI-compatible model** (vLLM / Ollama / TGI) for a fully sovereign, no-egress run. Works air-gapped. |

## Why these aren't "point a coding agent at security with a prompt"

Generic async coding agents take a paragraph of English as the instruction
(*"you are a security agent, find vulnerabilities and fix them"*). That is
non-deterministic, prompt-injectable, and has no Terraform threat model. Infraweaver
is built the other way around:

| | Generic coding agent | **Infraweaver** |
| --- | --- | --- |
| Security logic | A free-text prompt you write | A **vetted, Action-owned** Terraform standard you *can't* override from the workflow (the security boundary) |
| What's flagged | Whatever the model decides | **Deterministic scanners** (terraform validate, trivy, checkov, …) decide; severity + dedup are stable |
| Proof a fix works | "Trust me" | Every fix **re-scanned ✗→✓**, `terraform plan`-gated, blast-radius + cost surfaced |
| Stale / broken fix PRs | Pile up | **Self-heal + weekly refresh** (the workflows above) |
| Where your code runs | The vendor's cloud VM | Your own CI runner — GitHub-hosted **or self-hosted** (incl. air-gapped); managed models route via an **EU Bedrock** proxy, or bring any OpenAI-compatible endpoint (self-hosted vLLM / Ollama / TGI, HuggingFace, Azure OpenAI) |

Because `mode: assess` / `mode: remediate` / `mode: RefreshRemediation` ship the
Action-owned standard, these examples deliberately carry **no `prompt:`** — a
workflow prompt for a vetted mode is ignored.

## Security notes

- **Least privilege.** Each workflow grants only the `permissions:` it needs.
  Keep them scoped; don't widen to `write-all`.
- **`workflow_run` (self-heal).** Runs on the default branch with write access, so
  it only acts on Infraweaver's own `remediate/*` branches and only checks out the
  base — it never executes untrusted PR-head code. See the header of
  [`infraweaver-self-heal.yml`](./infraweaver-self-heal.yml).
- **Issue/comment triggers.** None of these use them, but if you add one, gate it
  with an actor allowlist (e.g. `if: contains(fromJSON('["maintainer-login"]'), github.actor)`)
  so an outside contributor can't drive a privileged run.
- **Enable PR creation.** The PR-opening workflows need Settings → Actions →
  General → "Allow GitHub Actions to create and approve pull requests".

## Reporting to Infraweaver Cloud (optional)

These run on the Action alone — results stay in CI (PR + SARIF). To also light up the
Infraweaver Cloud dashboard, the run has to authenticate to Cloud one of two ways
(set `API_URL` / `API_ALLOWED_HOSTS` either way):

- **Tokenless GitHub App (recommended).** If the Infraweaver GitHub App is installed
  on the repo, just add `id-token: write` to the workflow's `permissions:`. The run
  mints a GitHub Actions OIDC token proving the App's repo identity, and Cloud mints
  a short-lived run token back — **no secret, no `api_token`**. This is the path the
  dashboard‑dispatched listener uses, so it's required there.
- **Org token.** Pass `api_token: ${{ secrets.INFRAWEAVER_API_TOKEN }}` under `with:`
  (a `iwvr_…` token from the Cloud **Tokens** page). Use this when you can't grant
  `id-token: write` or aren't using the App.

If you grant neither, the run can't reach Cloud and logs a one-line hint saying so
(`run-context HTTP 401`); it still completes without Infraweaver Cloud. See the Cloud docs for the
full connect contract.
