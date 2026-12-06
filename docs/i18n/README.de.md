<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden

> 🌐 **Sprachen:** [English (Original)](../../README.md) · **Deutsch** · [Español](README.es.md) · [Polski](README.pl.md) · [Română](README.ro.md)
>
> _Diese Übersetzung ist eine gekürzte Kurzfassung, die nur der Orientierung dient. Verbindlich und vollständig ist die [englische README](../../README.md); die gesamte Dokumentation liegt unter <https://arkwarden.io/docs> vor._

**ArkWarden bringt Ihr Terraform automatisch auf Best Practice — als überprüfbare Pull Requests.**

ArkWarden ist eine quelloffene ([AGPL-3.0-or-later](../../README.md#licence)) GitHub Action und Agent-Laufzeit. Richten Sie sie auf ein Repository, scannt sie das Terraform mit deterministischen Standard-Werkzeugen und öffnet dann **einen einzigen, überprüfbaren Pull Request pro Concern**, der das Problem behebt und den Fix **beweist**, indem der Branch erneut gescannt wird (✗ → ✓). Es merged niemals automatisch — ein Mensch prüft immer.

- **Es beweist seine eigenen Fixes.** Der PR-Text hält `✗ → ✓ <rule> resolved` fest, erzeugt durch erneutes Ausführen derselben deterministischen Scanner auf dem Branch. Jeder kann es reproduzieren — Nachweis, keine Behauptung.
- **Werkzeuge entscheiden, das LLM assistiert.** Findings stammen aus `terraform fmt`/`validate`, tflint, Trivy und Checkov — nicht aus der Meinung des Modells. Der Agent wendet nur den minimalen, eng begrenzten Fix an.
- **Ein scoped PR pro Concern.** Kleine, überprüfbare Diffs auf stabilen `remediate/<id>`-Branches. Erneute Läufe aktualisieren den bestehenden PR, statt Duplikate zu öffnen.
- **Guardrails im Code erzwungen, nicht in Prompts.** Nur Terraform-Änderungen, keine eingebetteten Secrets, kein Zerstören von Stateful-Daten, niemals Auto-Merge — alle beim Push fail-closed.
- **Modul-bewusst.** Fixes landen an der Modulquelle, Versions-Upgrades kommen als scoped `chore(deps)`-PRs, und Ressourcenhaufen werden nur dann zu Modulaufrufen, wenn ein reiner `moved`-Plan beweist, dass der Refactor ein No-op ist.
- **Bring your own key, kein gehostetes Backend.** Bringen Sie Ihren eigenen LLM-Key mit, gerichtet auf einen genehmigten Endpunkt, wenn Datenresidenz zählt. Nichts verlässt Ihren Runner, das Sie nicht konfiguriert haben.

## Schnellstart

```yaml
name: ArkWarden — Terraform remediation
on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1" # wöchentlicher Drift-Sweep

permissions:
  contents: write # den Remediation-Branch pushen
  pull-requests: write # den PR öffnen

jobs:
  remediate:
    runs-on: ubuntu-latest
    steps:
      # Third-party-Actions auf einen Commit-SHA pinnen — ein Tag kann umgebogen werden.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1

      # die Terraform-Best-Practice-Toolchain installieren (fehlende Tools werden übersprungen, nie fatal)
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
          severity_threshold: medium # nur auf medium+ Concerns reagieren
          max_prs: 1 # ein scoped PR pro Lauf
        env:
          # bring your own LLM key (BYOK)
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GITHUB_TOKEN: ${{ github.token }}
```

> **Versionierung:** Verwende immer ein Tag, nie `@main`. `@v0.1` ist der Minor-Float — er liefert Patches (0.1.0 → 0.1.1), überspringt aber nie einen Breaking Change: vor 1.0 erhöht ein Breaking Change die Minor-Version, weshalb `@v0` hier der falsche Float wäre. Details: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Sofort nutzbare Workflows:** [`examples/`](../../examples/) enthält kopierfertige Workflows — geplante [Remediation](../../examples/remediate.yml), [verhaltenserhaltende Refactors](../../examples/refactor.yml), [kommentargesteuerte Fixes](../../examples/comment-fix.yml) und das komplette [SARIF- + Plan-Gate- + Policy-Setup](../../examples/remediate-advanced.yml).

## Funktionsweise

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

**Die Scanner finden das Problem, der Agent wendet den minimalen Fix an, und die Scanner verifizieren ihn** — bevor ein einziger PR geöffnet wird. Die Abdeckung ist geerbt, nicht neu erfunden: Findings stammen aus den Scannern, die ArkWarden ausführt (Checkovs 1.000+ Policies, Trivys AVD-Checks, tflints Provider-Regelsätze, `fmt`/`validate`), sodass neue Upstream-Checks am selben Tag erscheinen, an dem Sie den Scanner aktualisieren. Der Abschnitt **Validation (✗ → ✓)** des PR ist der Teil, dem Sie vertrauen können, ohne ArkWarden zu vertrauen — führen Sie dieselben Scanner auf dem Branch erneut aus und reproduzieren Sie ihn. Höher-riskante Fixes (eine Regression, ein Stateful-Destroy/Replace, ein großer Blast-Radius, ein nicht-deterministischer Plan) erhalten ein `> [!CAUTION]`-Banner und ein `needs-human`-Label.

---

**Vollständige Dokumentation (Englisch):** <https://arkwarden.io/docs> — Modes, Inputs, Compliance-Crosswalk und Beispiele. Für alles, was diese Kurzfassung nicht abdeckt, siehe die [englische README](../../README.md).
