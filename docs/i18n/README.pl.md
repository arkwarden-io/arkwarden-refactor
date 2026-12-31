<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden Refactor

> 🌐 **Języki:** [English (oryginał)](../../README.md) · [Deutsch](README.de.md) · [Español](README.es.md) · **Polski** · [Română](README.ro.md)
>
> _To tłumaczenie jest skróconą wersją poglądową. Wiążąca i pełna jest [README po angielsku](../../README.md); pełna dokumentacja znajduje się pod adresem <https://arkwarden.io/docs>._

**ArkWarden automatycznie doprowadza Twój Terraform do najlepszych praktyk — jako możliwe do przejrzenia pull requesty.**

ArkWarden to otwartoźródłowa ([AGPL-3.0-only](../../README.md#licence)) GitHub Action i środowisko uruchomieniowe agenta. Skieruj je na repozytorium, a przeskanuje Terraform standardowymi deterministycznymi narzędziami, po czym otworzy **jeden wąsko zakresowy, możliwy do przejrzenia pull request na każdy concern**, który naprawia problem i **dowodzi naprawy**, ponownie skanując gałąź (✗ → ✓). Nigdy nie scala automatycznie — zawsze sprawdza człowiek.

- **Dowodzi własnych napraw.** Treść PR zapisuje `✗ → ✓ <rule> resolved`, wytworzone przez ponowne uruchomienie tych samych deterministycznych skanerów na gałęzi. Każdy może to odtworzyć — dowód, nie deklaracja.
- **Narzędzia decydują, LLM asystuje.** Findings pochodzą z `terraform fmt`/`validate`, Trivy i Checkov oraz tflint, jeśli go włączysz — nie z opinii modelu. Agent stosuje tylko minimalną, ściśle ograniczoną naprawę.
- **Jeden zakresowy PR na concern.** Małe, możliwe do przejrzenia diffy. Remediate używa gałęzi `remediate/<id>`, pozostałe mode'y otwierające PR-y — `arkwarden/<rodzaj>-<nazwa>`. Ponowne uruchomienia aktualizują istniejący PR zamiast otwierać duplikaty.
- **Guardrails egzekwowane w kodzie, nie w promptach.** Tylko zmiany w Terraform, żadnych wbudowanych secretów, żadnego niszczenia danych ze stanem, nigdy auto-merge — wszystko fail-closed w momencie push.
- **Świadomy modułów.** Naprawy trafiają do modułu, a nie do każdego wywołującego, aktualizacje wersji przychodzą jako zakresowe PR-y `chore(deps)`, a sterty zasobów stają się wywołaniami modułu tylko wtedy, gdy bezkluczowa kontrola równoważności znajdzie te same zasoby, te same argumenty i blok `moved` dla każdego przeniesionego adresu. Bez planu tego commita PR otwiera się jako wersja robocza: przeczytaj plan przed apply.
- **Bring your own key.** ArkWarden działa w Twoim CI, a ArkWarden Cloud nigdy nie otrzymuje Twojego drzewa kodu źródłowego. Kod czytany przez uruchomienie trafia do skonfigurowanego przez Ciebie dostawcy modelu albo, przy modelach zarządzanych, przechodzi przez proxy ArkWarden. **Bez klucza uruchomienie używa zamiast tego darmowego modelu hostowanego w repozytorium publicznym; w prywatnym lub połączonym z ArkWarden Cloud tylko z `allow_free_model: true`.**

**Potrzebujesz tylko findings?** [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan) to skaner: te same deterministyczne narzędzia, findings, SARIF i bramka PR, bez modelu i bez klucza API ([przykład](../../examples/code-scanning-pr-checks.yml)). Refactor naprawia i porządkuje. `mode: assess`, wyjścia `findings-*` i `akw assess` w Refactor działają dalej bez zmian i żadne z nich nie zostanie usunięte przed 1.0; przypięty workflow nigdy nie przesuwa się sam.

## Szybki start

### Zanim zaczniesz

1. **Klucz modelu** jako secret repozytorium (tu `ANTHROPIC_API_KEY`). Bez klucza uruchomienie używa darmowego modelu hostowanego, a Twój Terraform jest tam wysyłany.
2. **Ustawienie repozytorium:** w **Settings → Actions → General → Workflow permissions** zaznacz **Allow GitHub Actions to create and approve pull requests**. Bez tego uruchomienie nie otworzy PR.
3. **Plik workflow na domyślnej gałęzi.** `schedule` działa tylko stamtąd. Pierwsze uruchomienie zrób ręcznie: **Actions → Run workflow**.
4. **Runner Linux** (np. `ubuntu-latest`) z dostępem do `registry.npmjs.org`: Action przy każdym uruchomieniu instaluje własne CLI z npm.

```yaml
name: ArkWarden — Terraform remediation
on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1" # cotygodniowy przegląd driftu

permissions:
  contents: write # wypchnięcie gałęzi remediation
  pull-requests: write # otwarcie PR

jobs:
  remediate:
    runs-on: ubuntu-latest
    steps:
      # Przypnij zewnętrzne actions do SHA commita — tag można przekierować.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1

      # zainstaluj toolchain najlepszych praktyk Terraform (brakujące narzędzia są pomijane, nigdy nie są krytyczne)
      - uses: hashicorp/setup-terraform@b9cd54a3c349d3f38e8881555d616ced269862dd # v3
        with:
          terraform_version: 1.17.3
          terraform_wrapper: false # wymagane: wrapper zanieczyszcza wyjście `terraform validate -json`
      - uses: aquasecurity/setup-trivy@81e514348e19b6112ce2a7e3ecbafe19c1e1f567 # v0.3.1
        with:
          version: v0.76.2 # pin the TOOL too: a SHA-pinned action still installs floating-latest
      # checkov przypina asteval dokładnie na 1.0.6; dopiero 1.0.9 naprawia ucieczki z piaskownicy, więc podnieś wersję.
      - run: |
          pipx install checkov==3.3.22
          pipx runpip checkov install asteval==1.0.10

      - name: Run ArkWarden
        uses: arkwarden-io/arkwarden-refactor@v0.2.24 # x-release-please-version
        with:
          mode: remediate
          severity_threshold: medium # reaguj tylko na concerny medium+
          max_prs: 1 # jeden zakresowy PR na uruchomienie
          max_run_cost_usd: "5" # zatrzymaj uruchomienie po 5 USD kosztu modelu (domyślnie: 200)
        env:
          # bring your own LLM key (BYOK) — bez klucza uruchomienie używa darmowego modelu hostowanego
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # uruchomienie działa na tokenie własnego joba i `permissions:` powyżej
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

ArkWarden czyta `GH_TOKEN`, a nie `GITHUB_TOKEN`. Bez `GH_TOKEN` (i bez GitHub App z `id-token: write`) uruchomienie kończy się komunikatem ``missing `permissions: id-token: write` on the ArkWarden workflow job``.

**tflint jest domyślnie wyłączony** (MPL-2.0). Aby go włączyć, zainstaluj go (`terraform-linters/setup-tflint`) i dodaj `tools_enabled: +tflint` — zob. [README po angielsku](../../README.md#turn-on-tflint).

**Co opuszcza runner:** kod czytany przez uruchomienie trafia do skonfigurowanego dostawcy modelu albo, przy modelach zarządzanych, przechodzi przez proxy ArkWarden. Jeśli połączysz ArkWarden Cloud, otrzymuje ono wyniki każdego uruchomienia, w tym findings z krótkimi fragmentami kodu. Bez klucza w repozytorium publicznym trafia do darmowego modelu hostowanego `opencode/big-pickle`; w prywatnym lub połączonym z ArkWarden Cloud tylko z `allow_free_model: true`. Na początku każdego uruchomienia Action pobiera swoje CLI z `registry.npmjs.org`. Szczegóły: [What leaves the runner](../../README.md#what-leaves-the-runner).

**Repozytoria publiczne:** adnotacje, podsumowanie joba i log domyślnie wymieniają tylko znaleziska wprowadzone przez pull request, które i tak widać w jego diffie, a resztę liczą, bez podawania reguły, pliku ani zasobu. Repozytoria prywatne i wewnętrzne dostają pełne szczegóły; `details: full` wymienia je także w repozytorium publicznym, a `details: counts` liczy je także w prywatnym (domyślnie: `details: auto`). Outputy `findings-*`, gate, plik SARIF i raport do Cloud się nie zmieniają.

> **Wersjonowanie:** zawsze używaj tagu, nigdy `@main`. Przykłady podają dokładną wersję najnowszego wydania; Dependabot lub Renovate zaproponuje następną. Tagi takie jak `@v0.2` przesuwają się z każdym wydaniem i uruchamiają nowy kod bez Twojej kontroli. Szczegóły: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Gotowe workflowy:** [`examples/`](../../examples/) zawiera workflowy do skopiowania — zaplanowana [remediation](../../examples/remediate.yml), [refactory zachowujące zachowanie](../../examples/refactor.yml), [naprawy z komentarza](../../examples/comment-fix.yml) oraz pełna [konfiguracja SARIF + plan-gate + policy](../../examples/remediate-advanced.yml).

## Jak to działa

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

**Skanery znajdują problem, agent stosuje minimalną naprawę, a skanery ją weryfikują** — zanim zostanie otwarty choćby jeden PR. Pokrycie jest dziedziczone, nie wymyślane od nowa: findings pochodzą ze skanerów, które uruchamia ArkWarden (1000+ policy Checkova, checki AVD Trivy, zestawy reguł providerów tflint (jeśli włączony), `fmt`/`validate`), więc nowe checki upstream pojawiają się tego samego dnia, w którym zaktualizujesz skaner. Sekcja **Validation (✗ → ✓)** w PR to część, której możesz zaufać bez ufania ArkWardenowi — uruchom te same skanery na gałęzi i odtwórz wynik. Naprawy wyższego ryzyka (regresja, destroy/replace zasobu ze stanem, duży blast radius, niedeterministyczny plan) dostają baner `> [!CAUTION]` i etykietę `needs-human`.

## Który mode wybrać?

Jeśli potrzebujesz tylko findings i bramki PR, użyj [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan), który nie uruchamia żadnego modelu i zastępuje `assess`. W Refactor `assess` jest tylko do odczytu, ale jest przestarzały; nadal działa i wypisuje ostrzeżenie. Wszystkie 12 mode'ów i ich aliasy: [README po angielsku](../../README.md#modes).

| Chcę … | `mode:` | Zapisuje kod? |
| --- | --- | --- |
| zobaczyć stan bezpieczeństwa, tylko odczyt | `assess` | Nie |
| zablokować PR, który dodaje nowy finding high/critical | `terraformcodereview` | Nie |
| naprawić najpoważniejszy finding jako PR | `remediate` | Tak |
| uporządkować lub zmodularyzować bez zmiany tego, co się wdraża | `refactor` | Tak |
| naprawić i zmodularyzować w jednym PR | `remediateandrefactor` | Tak |
| odświeżyć nieaktualne PR-y z naprawami | `refreshremediation` | Tak |
| podnieść nieaktualne wersje providerów i modułów | `updatedependencies` | Tak |
| zastąpić przestarzałe zasoby | `modernizedeprecated` | Tak |
| obniżyć koszty (`INFRACOST_API_KEY` opcjonalnie) | `costoptimization` | Tak |
| sprawdzić względem własnej policy Rego | `policygate` | Nie |
| sprawdzić drift względem stanu na żywo | `driftdetect` | Nie |
| zmapować findings na kontrole i wygenerować OSCAL | `complianceaudit` | Nie |

## Rozwiązywanie problemów i FAQ

Komunikaty z logu z przyczyną i rozwiązaniem, powody braku PR, koszty i limity oraz PR-y Dependabota i z forków: [Troubleshooting and FAQ](../troubleshooting.md) (po angielsku).

---

**Pełna dokumentacja (po angielsku):** <https://arkwarden.io/docs> — modes, inputs, crosswalk zgodności i przykłady. Wszystko, czego ta skrócona wersja nie obejmuje, znajdziesz w [README po angielsku](../../README.md).
