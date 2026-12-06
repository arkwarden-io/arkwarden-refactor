<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden

> 🌐 **Języki:** [English (oryginał)](../../README.md) · [Deutsch](README.de.md) · [Español](README.es.md) · **Polski** · [Română](README.ro.md)
>
> _To tłumaczenie jest skróconą wersją poglądową. Wiążąca i pełna jest [README po angielsku](../../README.md); pełna dokumentacja znajduje się pod adresem <https://arkwarden.io/docs>._

**ArkWarden automatycznie doprowadza Twój Terraform do najlepszych praktyk — jako możliwe do przejrzenia pull requesty.**

ArkWarden to otwartoźródłowa ([AGPL-3.0-or-later](../../README.md#licence)) GitHub Action i środowisko uruchomieniowe agenta. Skieruj je na repozytorium, a przeskanuje Terraform standardowymi deterministycznymi narzędziami, po czym otworzy **jeden wąsko zakresowy, możliwy do przejrzenia pull request na każdy concern**, który naprawia problem i **dowodzi naprawy**, ponownie skanując gałąź (✗ → ✓). Nigdy nie scala automatycznie — zawsze sprawdza człowiek.

- **Dowodzi własnych napraw.** Treść PR zapisuje `✗ → ✓ <rule> resolved`, wytworzone przez ponowne uruchomienie tych samych deterministycznych skanerów na gałęzi. Każdy może to odtworzyć — dowód, nie deklaracja.
- **Narzędzia decydują, LLM asystuje.** Findings pochodzą z `terraform fmt`/`validate`, tflint, Trivy i Checkov — nie z opinii modelu. Agent stosuje tylko minimalną, ściśle ograniczoną naprawę.
- **Jeden zakresowy PR na concern.** Małe, możliwe do przejrzenia diffy na stabilnych gałęziach `remediate/<id>`. Ponowne uruchomienia aktualizują istniejący PR zamiast otwierać duplikaty.
- **Guardrails egzekwowane w kodzie, nie w promptach.** Tylko zmiany w Terraform, żadnych wbudowanych secretów, żadnego niszczenia danych ze stanem, nigdy auto-merge — wszystko fail-closed w momencie push.
- **Świadomy modułów.** Naprawy trafiają do źródła modułu, aktualizacje wersji przychodzą jako zakresowe PR-y `chore(deps)`, a sterty zasobów stają się wywołaniami modułu tylko wtedy, gdy czysty plan `moved` dowodzi, że refactor to no-op.
- **Bring your own key, bez hostowanego backendu.** Dostarcz własny klucz LLM, skierowany na zatwierdzony endpoint tam, gdzie liczy się rezydencja danych. Nic nie opuszcza Twojego runnera bez Twojej konfiguracji.

## Szybki start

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
          severity_threshold: medium # reaguj tylko na concerny medium+
          max_prs: 1 # jeden zakresowy PR na uruchomienie
        env:
          # bring your own LLM key (BYOK)
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GITHUB_TOKEN: ${{ github.token }}
```

> **Wersjonowanie:** zawsze używaj tagu, nigdy `@main`. `@v0.1` to float wersji minor — dostarcza poprawki (0.1.0 → 0.1.1), ale nigdy nie przekracza zmiany łamiącej zgodność: przed 1.0 taka zmiana podnosi wersję minor, dlatego `@v0` byłby tu złym wyborem. Szczegóły: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Gotowe workflowy:** [`examples/`](../../examples/) zawiera workflowy do skopiowania — zaplanowana [remediation](../../examples/remediate.yml), [refactory zachowujące zachowanie](../../examples/refactor.yml), [naprawy z komentarza](../../examples/comment-fix.yml) oraz pełna [konfiguracja SARIF + plan-gate + policy](../../examples/remediate-advanced.yml).

## Jak to działa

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

**Skanery znajdują problem, agent stosuje minimalną naprawę, a skanery ją weryfikują** — zanim zostanie otwarty choćby jeden PR. Pokrycie jest dziedziczone, nie wymyślane od nowa: findings pochodzą ze skanerów, które uruchamia ArkWarden (1000+ policy Checkova, checki AVD Trivy, zestawy reguł providerów tflint, `fmt`/`validate`), więc nowe checki upstream pojawiają się tego samego dnia, w którym zaktualizujesz skaner. Sekcja **Validation (✗ → ✓)** w PR to część, której możesz zaufać bez ufania ArkWardenowi — uruchom te same skanery na gałęzi i odtwórz wynik. Naprawy wyższego ryzyka (regresja, destroy/replace zasobu ze stanem, duży blast radius, niedeterministyczny plan) dostają baner `> [!CAUTION]` i etykietę `needs-human`.

---

**Pełna dokumentacja (po angielsku):** <https://arkwarden.io/docs> — modes, inputs, crosswalk zgodności i przykłady. Wszystko, czego ta skrócona wersja nie obejmuje, znajdziesz w [README po angielsku](../../README.md).
