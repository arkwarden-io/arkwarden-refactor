<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden

> 🌐 **Limbi:** [English (original)](../../README.md) · [Deutsch](README.de.md) · [Español](README.es.md) · [Polski](README.pl.md) · **Română**
>
> _Această traducere este un rezumat prescurtat, doar orientativ. Versiunea obligatorie și completă este [README-ul în engleză](../../README.md); documentația integrală se află la <https://arkwarden.io/docs>._

**ArkWarden îți aduce Terraform-ul la cele mai bune practici automat — sub formă de pull request-uri care pot fi revizuite.**

ArkWarden este o GitHub Action și un runtime de agent open-source ([AGPL-3.0-or-later](../../README.md#licence)). Îndreaptă-l către un repository și scanează Terraform-ul cu unelte deterministe standard, apoi deschide **un singur pull request delimitat și revizuibil pentru fiecare concern**, care rezolvă problema și **dovedește rezolvarea** rescanând ramura (✗ → ✓). Nu face niciodată auto-merge — întotdeauna revizuiește un om.

- **Își dovedește propriile rezolvări.** Corpul PR-ului consemnează `✗ → ✓ <rule> resolved`, produs prin rerularea acelorași scanere deterministe pe ramură. Oricine îl poate reproduce — dovadă, nu o afirmație.
- **Uneltele decid, LLM-ul asistă.** Findings-urile provin din `terraform fmt`/`validate`, tflint, Trivy și Checkov — nu din opinia modelului. Agentul aplică doar rezolvarea minimă și strict delimitată.
- **Un PR delimitat per concern.** Diff-uri mici, revizuibile, pe ramuri stabile `remediate/<id>`. Rerulările actualizează PR-ul existent în loc să deschidă duplicate.
- **Guardrails impuse în cod, nu în prompturi.** Doar modificări Terraform, fără secrete încorporate, fără distrugerea datelor cu stare, niciodată auto-merge — totul fail-closed în momentul push-ului.
- **Conștient de module.** Rezolvările ajung la sursa modulului, upgrade-urile de versiune vin ca PR-uri delimitate `chore(deps)`, iar grămezile de resurse devin apeluri de modul doar când un plan `moved` pur dovedește că refactorul este un no-op.
- **Bring your own key, fără backend găzduit.** Adu-ți propria cheie LLM, îndreptată către un endpoint aprobat acolo unde contează rezidența datelor. Nimic nu părăsește runner-ul tău fără să fi configurat tu.

## Pornire rapidă

```yaml
name: ArkWarden — Terraform remediation
on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1" # scanare săptămânală de drift

permissions:
  contents: write # push pe ramura de remediation
  pull-requests: write # deschide PR-ul

jobs:
  remediate:
    runs-on: ubuntu-latest
    steps:
      # Fixează action-urile terțe pe un SHA de commit — un tag poate fi reorientat.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1

      # instalează toolchain-ul de bune practici Terraform (uneltele absente sunt sărite, niciodată fatale)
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
          severity_threshold: medium # acționează doar pe concern-uri medium+
          max_prs: 1 # un PR delimitat per rulare
        env:
          # bring your own LLM key (BYOK)
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GITHUB_TOKEN: ${{ github.token }}
```

> **Versionare:** folosește întotdeauna un tag, niciodată `@main`. `@v0.1` este float-ul de minor — aduce patch-uri (0.1.0 → 0.1.1), dar nu trece niciodată peste o modificare incompatibilă: înainte de 1.0 o astfel de modificare incrementează versiunea minor, motiv pentru care `@v0` ar fi float-ul greșit. Detalii: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Workflow-uri gata de folosit:** [`examples/`](../../examples/) conține workflow-uri de copiat — [remediation](../../examples/remediate.yml) programată, [refactorizări care păstrează comportamentul](../../examples/refactor.yml), [fix-uri declanșate din comentariu](../../examples/comment-fix.yml) și [configurația completă SARIF + plan-gate + policy](../../examples/remediate-advanced.yml).

## Cum funcționează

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

**Scanerele găsesc problema, agentul aplică rezolvarea minimă, iar scanerele o verifică** înainte să se deschidă un singur PR. Acoperirea este moștenită, nu reinventată: findings-urile provin din scanerele pe care le rulează ArkWarden (cele 1.000+ de policy-uri Checkov, verificările AVD Trivy, seturile de reguli de provider tflint, `fmt`/`validate`), așa că verificările noi din upstream apar în aceeași zi în care actualizezi scanerul. Secțiunea **Validation (✗ → ✓)** a PR-ului este partea în care poți avea încredere fără să ai încredere în ArkWarden — rerulează aceleași scanere pe ramură și reprodu rezultatul. Rezolvările cu risc mai mare (o regresie, un destroy/replace cu stare, un blast radius mare, un plan nedeterminist) primesc un banner `> [!CAUTION]` și o etichetă `needs-human`.

---

**Documentația completă (în engleză):** <https://arkwarden.io/docs> — modes, inputs, crosswalk de conformitate și exemple. Pentru tot ce nu acoperă acest rezumat, vezi [README-ul în engleză](../../README.md).
