<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden Refactor

> 🌐 **Limbi:** [English (original)](../../README.md) · [Deutsch](README.de.md) · [Español](README.es.md) · [Polski](README.pl.md) · **Română**
>
> _Această traducere este un rezumat prescurtat, doar orientativ. Versiunea obligatorie și completă este [README-ul în engleză](../../README.md); documentația integrală se află la <https://arkwarden.io/docs>._

**ArkWarden îți aduce Terraform-ul la cele mai bune practici automat — sub formă de pull request-uri care pot fi revizuite.**

ArkWarden este o GitHub Action și un runtime de agent open-source ([AGPL-3.0-only](../../README.md#licence)). Îndreaptă-l către un repository și scanează Terraform-ul cu unelte deterministe standard, apoi deschide **un singur pull request delimitat și revizuibil pentru fiecare concern**, care rezolvă problema și **dovedește rezolvarea** rescanând ramura (✗ → ✓). Nu face niciodată auto-merge — întotdeauna revizuiește un om.

- **Își dovedește propriile rezolvări.** Corpul PR-ului consemnează `✗ → ✓ <rule> resolved`, produs prin rerularea acelorași scanere deterministe pe ramură. Oricine îl poate reproduce — dovadă, nu o afirmație.
- **Uneltele decid, LLM-ul asistă.** Findings-urile provin din `terraform fmt`/`validate`, Trivy și Checkov, plus tflint dacă îl activezi — nu din opinia modelului. Agentul aplică doar rezolvarea minimă și strict delimitată.
- **Un PR delimitat per concern.** Diff-uri mici, revizuibile. Remediate folosește ramuri `remediate/<id>`; celelalte mode-uri care deschid PR-uri folosesc `arkwarden/<fel>-<nume>`. Rerulările actualizează PR-ul existent în loc să deschidă duplicate.
- **Guardrails impuse în cod, nu în prompturi.** Doar modificări Terraform, fără secrete încorporate, fără distrugerea datelor cu stare, niciodată auto-merge — totul fail-closed în momentul push-ului.
- **Conștient de module.** Rezolvările ajung în modul, nu în fiecare apelant, upgrade-urile de versiune vin ca PR-uri delimitate `chore(deps)`, iar grămezile de resurse devin apeluri de modul doar când o verificare de echivalență fără chei găsește aceleași resurse, aceleași argumente și un bloc `moved` pentru fiecare adresă mutată. Fără un plan al commitului, PR-ul se deschide ca ciornă: citește planul înainte de apply.
- **Bring your own key.** ArkWarden rulează în CI-ul tău, iar ArkWarden Cloud nu primește niciodată arborele tău de cod sursă. Codul citit de o rulare ajunge la furnizorul de modele pe care îl configurezi sau, cu modelele administrate, trece prin proxy-ul ArkWarden. **Fără cheie, rularea folosește în schimb un model găzduit gratuit într-un repository public; într-unul privat sau conectat la ArkWarden Cloud, doar cu `allow_free_model: true`.**

**Ai nevoie doar de findings?** [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan) este scannerul: aceleași instrumente deterministe, findings, SARIF și PR gate, fără model și fără cheie API ([exemplu](../../examples/code-scanning-pr-checks.yml)). Refactor repară și face ordine. `mode: assess`, ieșirile `findings-*` și `akw assess` din Refactor funcționează în continuare neschimbate și niciunul nu este eliminat înainte de 1.0; un workflow fixat nu se mută niciodată singur.

## Pornire rapidă

### Înainte să începi

1. **O cheie de model** ca secret al repository-ului (aici `ANTHROPIC_API_KEY`). Fără cheie, rularea folosește un model găzduit gratuit și Terraform-ul tău este trimis acolo.
2. **Setarea repository-ului:** în **Settings → Actions → General → Workflow permissions** bifează **Allow GitHub Actions to create and approve pull requests**. Altfel rularea nu poate deschide un PR.
3. **Fișierul de workflow pe ramura implicită.** `schedule` rulează doar de acolo. Prima rulare o pornești manual: **Actions → Run workflow**.
4. **Un runner Linux** (de ex. `ubuntu-latest`) cu acces la `registry.npmjs.org`: Action-ul își instalează propriul CLI din npm la fiecare rulare.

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
          terraform_wrapper: false # obligatoriu: wrapper-ul strică ieșirea `terraform validate -json`
      - uses: aquasecurity/setup-trivy@81e514348e19b6112ce2a7e3ecbafe19c1e1f567 # v0.3.1
        with:
          version: v0.76.2 # pin the TOOL too: a SHA-pinned action still installs floating-latest
      # checkov fixează asteval exact la 1.0.6; abia 1.0.9 repară evadările din sandbox, așa că ridică versiunea.
      - run: |
          pipx install checkov==3.3.22
          pipx runpip checkov install asteval==1.0.10

      - name: Run ArkWarden
        uses: arkwarden-io/arkwarden-refactor@v0.2.26 # x-release-please-version
        with:
          mode: remediate
          severity_threshold: medium # acționează doar pe concern-uri medium+
          max_prs: 1 # un PR delimitat per rulare
          max_run_cost_usd: "5" # oprește rularea după 5 $ cheltuiți pe model (implicit: 200)
        env:
          # bring your own LLM key (BYOK) — fără cheie, rularea folosește un model găzduit gratuit
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # rularea acționează cu tokenul propriului job și cu `permissions:` de mai sus
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

ArkWarden citește `GH_TOKEN`, nu `GITHUB_TOKEN`. Fără `GH_TOKEN` (și fără GitHub App cu `id-token: write`) rularea se oprește cu ``missing `permissions: id-token: write` on the ArkWarden workflow job``.

**tflint este dezactivat implicit** (MPL-2.0). Ca să-l activezi, instalează-l (`terraform-linters/setup-tflint`) și adaugă `tools_enabled: +tflint` — vezi [README-ul în engleză](../../README.md#turn-on-tflint).

**Ce părăsește runner-ul:** codul citit de o rulare ajunge la furnizorul de modele configurat de tine sau, cu modelele administrate, trece prin proxy-ul ArkWarden. Dacă conectezi ArkWarden Cloud, acesta primește rezultatele fiecărei rulări, inclusiv findings cu fragmente scurte de cod. Fără cheie, într-un repository public ajunge la modelul găzduit gratuit `opencode/big-pickle`; într-unul privat sau conectat la ArkWarden Cloud, doar cu `allow_free_model: true`. La începutul fiecărei rulări Action-ul descarcă CLI-ul său de pe `registry.npmjs.org`. Detalii: [What leaves the runner](../../README.md#what-leaves-the-runner).

**Repository-uri publice:** adnotările, rezumatul job-ului și log-ul numesc implicit doar constatările introduse de un pull request, pe care diff-ul său le arată deja, și le numără pe celelalte, fără a numi regula, fișierul sau resursa. Repository-urile private și interne primesc toate detaliile; `details: full` le listează și într-un repository public, iar `details: counts` le numără și într-unul privat (implicit: `details: auto`). Output-urile `findings-*`, gate-ul, fișierul SARIF și raportul către Cloud rămân neschimbate.

> **Versionare:** folosește întotdeauna un tag, niciodată `@main`. Exemplele indică versiunea exactă a celei mai noi versiuni publicate; Dependabot sau Renovate o propune pe următoarea. Tag-urile precum `@v0.2` se mută la fiecare release și rulează cod nou fără verificarea ta. Detalii: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Workflow-uri gata de folosit:** [`examples/`](../../examples/) conține workflow-uri de copiat — [remediation](../../examples/remediate.yml) programată, [refactorizări care păstrează comportamentul](../../examples/refactor.yml), [fix-uri declanșate din comentariu](../../examples/comment-fix.yml) și [configurația completă SARIF + plan-gate + policy](../../examples/remediate-advanced.yml).

## Cum funcționează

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

**Scanerele găsesc problema, agentul aplică rezolvarea minimă, iar scanerele o verifică** înainte să se deschidă un singur PR. Acoperirea este moștenită, nu reinventată: findings-urile provin din scanerele pe care le rulează ArkWarden (cele 1.000+ de policy-uri Checkov, verificările AVD Trivy, seturile de reguli de provider tflint (dacă e activat), `fmt`/`validate`), așa că verificările noi din upstream apar în aceeași zi în care actualizezi scanerul. Secțiunea **Validation (✗ → ✓)** a PR-ului este partea în care poți avea încredere fără să ai încredere în ArkWarden — rerulează aceleași scanere pe ramură și reproduci rezultatul. Rezolvările cu risc mai mare (o regresie, un destroy/replace cu stare, un blast radius mare, un plan nedeterminist) primesc un banner `> [!CAUTION]` și o etichetă `needs-human`.

## Ce mode să alegi?

Dacă ai nevoie doar de findings și de un PR gate, folosește [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan), care nu rulează niciun model și înlocuiește `assess`. În Refactor, `assess` este doar citire, dar este depreciat; funcționează în continuare și afișează un avertisment. Toate cele 12 mode-uri și aliasurile lor: [README-ul în engleză](../../README.md#modes).

| Vreau să … | `mode:` | Scrie cod? |
| --- | --- | --- |
| văd postura de securitate, doar citire | `assess` | Nu |
| blochez un PR care adaugă un finding nou high/critical | `terraformcodereview` | Nu |
| repar cel mai grav finding ca PR | `remediate` | Da |
| ordonez sau modularizez fără să schimb ce se implementează | `refactor` | Da |
| repar și modularizez într-un singur PR | `remediateandrefactor` | Da |
| reîmprospătez PR-urile de reparare vechi | `refreshremediation` | Da |
| urc versiunile vechi de provider și module | `updatedependencies` | Da |
| înlocuiesc resursele depășite | `modernizedeprecated` | Da |
| reduc costurile (`INFRACOST_API_KEY` opțional) | `costoptimization` | Da |
| verific față de propria policy Rego | `policygate` | Nu |
| verific drift-ul față de starea reală | `driftdetect` | Nu |
| asociez findings cu controale și emit OSCAL | `complianceaudit` | Nu |

## Depanare și FAQ

Mesaje din log cu cauza și remedierea, motive pentru „niciun PR”, costuri și limite, plus PR-urile Dependabot și din fork-uri: [Troubleshooting and FAQ](../troubleshooting.md) (în engleză).

---

**Documentația completă (în engleză):** <https://arkwarden.io/docs> — modes, inputs, crosswalk de conformitate și exemple. Pentru tot ce nu acoperă acest rezumat, vezi [README-ul în engleză](../../README.md).
