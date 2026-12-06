<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden

> 🌐 **Idiomas:** [English (original)](../../README.md) · [Deutsch](README.de.md) · **Español** · [Polski](README.pl.md) · [Română](README.ro.md)
>
> _Esta traducción es un resumen abreviado, solo orientativo. La versión vinculante y completa es el [README en inglés](../../README.md); la documentación íntegra está en <https://arkwarden.io/docs>._

**ArkWarden lleva tu Terraform a las buenas prácticas automáticamente — como pull requests revisables.**

ArkWarden es una GitHub Action y un runtime de agente de código abierto ([AGPL-3.0-or-later](../../README.md#licence)). Apúntalo a un repositorio y escanea el Terraform con herramientas deterministas estándar; después abre **un único pull request acotado y revisable por cada concern** que corrige el problema y **demuestra la corrección** volviendo a escanear la rama (✗ → ✓). Nunca hace auto-merge — siempre revisa una persona.

- **Demuestra sus propias correcciones.** El cuerpo del PR registra `✗ → ✓ <rule> resolved`, producido al reejecutar los mismos scanners deterministas sobre la rama. Cualquiera puede reproducirlo — evidencia, no una afirmación.
- **Las herramientas deciden, el LLM asiste.** Los findings vienen de `terraform fmt`/`validate`, tflint, Trivy y Checkov — no de la opinión del modelo. El agente solo aplica la corrección mínima y acotada.
- **Un PR acotado por concern.** Diffs pequeños y revisables en ramas estables `remediate/<id>`. Las reejecuciones actualizan el PR existente en vez de abrir duplicados.
- **Guardrails aplicados en el código, no en prompts.** Solo cambios en Terraform, sin secrets incrustados, sin destruir datos con estado, nunca auto-merge — todo fail-closed en el momento del push.
- **Consciente de módulos.** Las correcciones aterrizan en la fuente del módulo, las subidas de versión llegan como PRs acotados `chore(deps)`, y los montones de recursos se vuelven llamadas a módulo solo cuando un plan `moved` puro demuestra que el refactor es un no-op.
- **Trae tu propia clave, sin backend alojado.** Aporta tu clave de LLM, apuntada a un endpoint aprobado cuando importa la residencia de datos. Nada sale de tu runner que no hayas configurado.

## Inicio rápido

```yaml
name: ArkWarden — Terraform remediation
on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1" # barrido de drift semanal

permissions:
  contents: write # hacer push de la rama de remediation
  pull-requests: write # abrir el PR

jobs:
  remediate:
    runs-on: ubuntu-latest
    steps:
      # Fija las actions de terceros a un SHA de commit — una etiqueta puede reapuntarse.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1

      # instala la toolchain de buenas prácticas de Terraform (las herramientas ausentes se omiten, nunca es fatal)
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
          severity_threshold: medium # actuar solo en concerns medium+
          max_prs: 1 # un PR acotado por ejecución
        env:
          # bring your own LLM key (BYOK)
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GITHUB_TOKEN: ${{ github.token }}
```

> **Versionado:** usa siempre una etiqueta, nunca `@main`. `@v0.1` es el float de minor — recibe parches (0.1.0 → 0.1.1) pero nunca cruza un cambio incompatible: antes de 1.0 un cambio incompatible incrementa la minor, por lo que `@v0` sería el float equivocado. Detalles: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Workflows listos para usar:** [`examples/`](../../examples/) tiene workflows para copiar y pegar — [remediation](../../examples/remediate.yml) programada, [refactors que preservan el comportamiento](../../examples/refactor.yml), [fixes por comentario](../../examples/comment-fix.yml) y la [configuración completa de SARIF + plan-gate + policy](../../examples/remediate-advanced.yml).

## Cómo funciona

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

**Los scanners encuentran el problema, el agente aplica la corrección mínima y los scanners la verifican** antes de abrir un solo PR. La cobertura es heredada, no reinventada: los findings vienen de los scanners que ArkWarden ejecuta (las 1.000+ policies de Checkov, los checks AVD de Trivy, los rulesets de proveedor de tflint, `fmt`/`validate`), así que los nuevos checks upstream aparecen el mismo día en que actualizas el scanner. La sección **Validation (✗ → ✓)** del PR es la parte en la que puedes confiar sin confiar en ArkWarden — reejecuta los mismos scanners sobre la rama y reprodúcelo. Las correcciones de mayor riesgo (una regresión, un destroy/replace con estado, un blast radius grande, un plan no determinista) reciben un banner `> [!CAUTION]` y una etiqueta `needs-human`.

---

**Documentación completa (en inglés):** <https://arkwarden.io/docs> — modes, inputs, crosswalk de cumplimiento y ejemplos. Para todo lo que este resumen no cubre, consulta el [README en inglés](../../README.md).
