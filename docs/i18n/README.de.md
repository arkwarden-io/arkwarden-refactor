<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden Refactor

> 🌐 **Sprachen:** [English (Original)](../../README.md) · **Deutsch** · [Español](README.es.md) · [Polski](README.pl.md) · [Română](README.ro.md)
>
> _Diese Übersetzung ist eine gekürzte Kurzfassung, die nur der Orientierung dient. Verbindlich und vollständig ist die [englische README](../../README.md); die gesamte Dokumentation liegt unter <https://arkwarden.io/docs> vor._

**ArkWarden bringt Ihr Terraform automatisch auf Best Practice — als überprüfbare Pull Requests.**

ArkWarden ist eine quelloffene ([AGPL-3.0-only](../../README.md#licence)) GitHub Action und Agent-Laufzeit. Richten Sie sie auf ein Repository, scannt sie das Terraform mit deterministischen Standard-Werkzeugen und öffnet dann **einen einzigen, überprüfbaren Pull Request pro Concern**, der das Problem behebt und den Fix **beweist**, indem der Branch erneut gescannt wird (✗ → ✓). Es merged niemals automatisch — ein Mensch prüft immer.

- **Es beweist seine eigenen Fixes.** Der PR-Text hält `✗ → ✓ <rule> resolved` fest, erzeugt durch erneutes Ausführen derselben deterministischen Scanner auf dem Branch. Jeder kann es reproduzieren — Nachweis, keine Behauptung.
- **Werkzeuge entscheiden, das LLM assistiert.** Findings stammen aus `terraform fmt`/`validate`, Trivy und Checkov sowie tflint, wenn Sie es aktivieren — nicht aus der Meinung des Modells. Der Agent wendet nur den minimalen, eng begrenzten Fix an.
- **Ein scoped PR pro Concern.** Kleine, überprüfbare Diffs. Remediate nutzt `remediate/<id>`-Branches, die anderen PR-öffnenden Modes `arkwarden/<art>-<name>`. Erneute Läufe aktualisieren den bestehenden PR, statt Duplikate zu öffnen.
- **Guardrails im Code erzwungen, nicht in Prompts.** Nur Terraform-Änderungen, keine eingebetteten Secrets, kein Zerstören von Stateful-Daten, niemals Auto-Merge — alle beim Push fail-closed.
- **Modul-bewusst.** Fixes landen im Modul statt in jedem Aufrufer, Versions-Upgrades kommen als scoped `chore(deps)`-PRs, und Ressourcenhaufen werden nur dann zu Modulaufrufen, wenn eine schlüsselfreie Äquivalenzprüfung dieselben Ressourcen, dieselben Argumente und einen `moved`-Block für jede verschobene Adresse findet. Ohne Plan des Commits öffnet der PR als Entwurf: Lesen Sie den Plan vor dem Apply.
- **Bring your own key.** ArkWarden läuft in Ihrer CI, und ArkWarden Cloud erhält Ihren Quellcode-Baum niemals. Der Code, den ein Lauf liest, geht an den Modellanbieter, den Sie konfigurieren, oder bei verwalteten Modellen über den Proxy von ArkWarden. **Ohne Key nutzt der Lauf auf einem öffentlichen Repository stattdessen ein kostenloses gehostetes Modell; auf einem privaten oder mit ArkWarden Cloud verbundenen Repository nur mit `allow_free_model: true`.**

**Sie brauchen nur Findings?** [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan) ist der Scanner: dieselben deterministischen Werkzeuge, Findings, SARIF und PR-Gate, ohne Modell und ohne API-Key ([Beispiel](../../examples/code-scanning-pr-checks.yml)). Refactor behebt und räumt auf. `mode: assess`, die `findings-*`-Outputs und `akw assess` von Refactor funktionieren unverändert weiter, und keins davon wird vor 1.0 entfernt; ein gepinnter Workflow bewegt sich nie von selbst.

## Schnellstart

### Bevor Sie starten

1. **Ein Modell-Key** als Repository-Secret (hier `ANTHROPIC_API_KEY`). Ohne Key nutzt der Lauf ein kostenloses gehostetes Modell, und Ihr Terraform wird dorthin gesendet.
2. **Repository-Einstellung:** unter **Settings → Actions → General → Workflow permissions** **Allow GitHub Actions to create and approve pull requests** aktivieren. Sonst kann der Lauf keinen PR öffnen.
3. **Die Workflow-Datei auf dem Default-Branch.** `schedule` läuft nur dort. Den ersten Lauf starten Sie von Hand über **Actions → Run workflow**.
4. **Ein Linux-Runner** (z. B. `ubuntu-latest`) mit Zugriff auf `registry.npmjs.org`: Die Action installiert ihre eigene CLI bei jedem Lauf von npm.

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
          terraform_wrapper: false # erforderlich: der Wrapper verfälscht die Ausgabe von `terraform validate -json`
      - uses: aquasecurity/setup-trivy@81e514348e19b6112ce2a7e3ecbafe19c1e1f567 # v0.3.1
        with:
          version: v0.76.2 # pin the TOOL too: a SHA-pinned action still installs floating-latest
      # checkov pinnt asteval exakt auf 1.0.6; erst 1.0.9 schließt dessen Sandbox-Ausbrüche, also anheben.
      - run: |
          pipx install checkov==3.3.22
          pipx runpip checkov install asteval==1.0.10

      - name: Run ArkWarden
        uses: arkwarden-io/arkwarden-refactor@v0.2.25 # x-release-please-version
        with:
          mode: remediate
          severity_threshold: medium # nur auf medium+ Concerns reagieren
          max_prs: 1 # ein scoped PR pro Lauf
          max_run_cost_usd: "5" # Lauf nach 5 $ Modellkosten stoppen (Standard: 200)
        env:
          # bring your own LLM key (BYOK) — ohne Key nutzt der Lauf ein kostenloses gehostetes Modell
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # der Lauf handelt mit dem eigenen Job-Token und den `permissions:` oben
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

ArkWarden liest `GH_TOKEN`, nicht `GITHUB_TOKEN`. Ohne `GH_TOKEN` (und ohne GitHub App mit `id-token: write`) bricht der Lauf mit ``missing `permissions: id-token: write` on the ArkWarden workflow job`` ab.

**tflint ist standardmäßig aus** (MPL-2.0). Zum Aktivieren installieren Sie es (`terraform-linters/setup-tflint`) und setzen `tools_enabled: +tflint` — siehe die [englische README](../../README.md#turn-on-tflint).

**Was den Runner verlässt:** Der Code, den ein Lauf liest, geht an den von Ihnen konfigurierten Modellanbieter, bei verwalteten Modellen über den Proxy von ArkWarden. Wenn Sie ArkWarden Cloud verbinden, erhält es die Ergebnisse jedes Laufs, einschließlich Findings mit kurzen Codeausschnitten. Ohne Key geht es auf einem öffentlichen Repository an das kostenlose gehostete Modell `opencode/big-pickle`; auf einem privaten oder mit ArkWarden Cloud verbundenen nur mit `allow_free_model: true`. Zu Beginn jedes Laufs lädt die Action ihre CLI von `registry.npmjs.org`. Details: [What leaves the runner](../../README.md#what-leaves-the-runner).

**Öffentliche Repositories:** Annotationen, Job-Zusammenfassung und Log nennen standardmäßig nur die Findings, die ein Pull Request eingeführt hat und die sein Diff ohnehin zeigt, und zählen den Rest, ohne Regel, Datei oder Ressource zu nennen. Private und interne Repositories erhalten alle Details; `details: full` listet sie auch in einem öffentlichen Repository, `details: counts` zählt sie auch in einem privaten (Standard: `details: auto`). Die `findings-*`-Outputs, das Gate, die SARIF-Datei und der Cloud-Bericht bleiben gleich.

> **Versionierung:** Verwende immer ein Tag, nie `@main`. Die Beispiele nennen die genaue Version des neuesten Releases; Dependabot oder Renovate schlägt die nächste vor. Tags wie `@v0.2` wandern mit jedem Release und führen neuen Code ohne deine Prüfung aus. Details: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Sofort nutzbare Workflows:** [`examples/`](../../examples/) enthält kopierfertige Workflows — geplante [Remediation](../../examples/remediate.yml), [verhaltenserhaltende Refactors](../../examples/refactor.yml), [kommentargesteuerte Fixes](../../examples/comment-fix.yml) und das komplette [SARIF- + Plan-Gate- + Policy-Setup](../../examples/remediate-advanced.yml).

## Funktionsweise

```mermaid
flowchart LR
  A[Scan<br/>fmt · validate · Trivy<br/>Checkov · tflint if on] --> B[Concerns<br/>severity-ranked,<br/>grouped]
  B --> C[Fix<br/>minimal change,<br/>Terraform-only]
  C --> D[Validate<br/>fmt · validate]
  D --> E[Plan, in a separate<br/>credentials job]
  E --> F[Re-scan the fix<br/>✗ → ✓ proof,<br/>gates the push]
  F --> G[Open one<br/>scoped PR]
  G -.->|needs-human| H[Label for a human]
```

**Die Scanner finden das Problem, der Agent wendet den minimalen Fix an, und die Scanner verifizieren ihn** — bevor ein einziger PR geöffnet wird. Die Abdeckung ist geerbt, nicht neu erfunden: Findings stammen aus den Scannern, die ArkWarden ausführt (Checkovs 1.000+ Policies, Trivys AVD-Checks, tflints Provider-Regelsätze (falls aktiviert), `fmt`/`validate`), sodass neue Upstream-Checks am selben Tag erscheinen, an dem Sie den Scanner aktualisieren. Der Abschnitt **Validation (✗ → ✓)** des PR ist der Teil, dem Sie vertrauen können, ohne ArkWarden zu vertrauen — führen Sie dieselben Scanner auf dem Branch erneut aus und reproduzieren Sie ihn. Höher-riskante Fixes (eine Regression, ein Stateful-Destroy/Replace, ein großer Blast-Radius, ein nicht-deterministischer Plan) erhalten ein `> [!CAUTION]`-Banner und ein `needs-human`-Label.

## Welcher Mode?

Brauchen Sie nur Findings und ein PR-Gate, nehmen Sie [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan), das kein Modell ausführt und `assess` ersetzt. Innerhalb von Refactor ist `assess` nur lesend, aber veraltet; es läuft weiter und gibt eine Warnung aus. Alle 12 Modes und ihre Aliase: [englische README](../../README.md#modes).

| Ich möchte … | `mode:` | Schreibt Code? |
| --- | --- | --- |
| die Sicherheitslage nur lesend sehen | `assess` | Nein |
| einen PR blockieren, der ein neues High/Critical-Finding einführt | `terraformcodereview` | Nein |
| das schwerwiegendste Finding als PR beheben | `remediate` | Ja |
| Code aufräumen oder modularisieren, ohne das Deployte zu ändern | `refactor` | Ja |
| beheben und modularisieren in einem PR | `remediateandrefactor` | Ja |
| veraltete Fix-PRs auffrischen | `refreshremediation` | Ja |
| veraltete Provider-/Modulversionen anheben | `updatedependencies` | Ja |
| veraltete Ressourcen ersetzen | `modernizedeprecated` | Ja |
| Kosten senken (`INFRACOST_API_KEY` optional) | `costoptimization` | Ja |
| gegen eigene Rego-Policies prüfen | `policygate` | Nein |
| Drift gegenüber dem Live-Zustand prüfen | `driftdetect` | Nein |
| Findings Controls zuordnen, OSCAL erzeugen | `complianceaudit` | Nein |

## Fehlersuche und FAQ

Log-Meldungen mit Ursache und Lösung, Gründe für „kein PR“, Kosten und Limits sowie Dependabot- und Fork-PRs: [Troubleshooting and FAQ](../troubleshooting.md) (englisch).

---

**Vollständige Dokumentation (Englisch):** <https://arkwarden.io/docs> — Modes, Inputs, Compliance-Crosswalk und Beispiele. Für alles, was diese Kurzfassung nicht abdeckt, siehe die [englische README](../../README.md).
