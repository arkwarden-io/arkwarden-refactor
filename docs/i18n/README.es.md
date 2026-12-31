<!-- ARKWARDEN_README_I18N: curated subset of ../../README.md — see scripts/check-readme-i18n.ts -->

# ArkWarden Refactor

> 🌐 **Idiomas:** [English (original)](../../README.md) · [Deutsch](README.de.md) · **Español** · [Polski](README.pl.md) · [Română](README.ro.md)
>
> _Esta traducción es un resumen abreviado, solo orientativo. La versión vinculante y completa es el [README en inglés](../../README.md); la documentación íntegra está en <https://arkwarden.io/docs>._

**ArkWarden lleva tu Terraform a las buenas prácticas automáticamente — como pull requests revisables.**

ArkWarden es una GitHub Action y un runtime de agente de código abierto ([AGPL-3.0-only](../../README.md#licence)). Apúntalo a un repositorio y escanea el Terraform con herramientas deterministas estándar; después abre **un único pull request acotado y revisable por cada concern** que corrige el problema y **demuestra la corrección** volviendo a escanear la rama (✗ → ✓). Nunca hace auto-merge — siempre revisa una persona.

- **Demuestra sus propias correcciones.** El cuerpo del PR registra `✗ → ✓ <rule> resolved`, producido al reejecutar los mismos scanners deterministas sobre la rama. Cualquiera puede reproducirlo — evidencia, no una afirmación.
- **Las herramientas deciden, el LLM asiste.** Los findings vienen de `terraform fmt`/`validate`, Trivy y Checkov, y tflint si lo activas — no de la opinión del modelo. El agente solo aplica la corrección mínima y acotada.
- **Un PR acotado por concern.** Diffs pequeños y revisables. Remediate usa ramas `remediate/<id>`; los demás modes que abren PRs usan `arkwarden/<tipo>-<nombre>`. Las reejecuciones actualizan el PR existente en vez de abrir duplicados.
- **Guardrails aplicados en el código, no en prompts.** Solo cambios en Terraform, sin secrets incrustados, sin destruir datos con estado, nunca auto-merge — todo fail-closed en el momento del push.
- **Consciente de módulos.** Las correcciones aterrizan en el módulo y no en cada llamador, las subidas de versión llegan como PRs acotados `chore(deps)`, y los montones de recursos se vuelven llamadas a módulo solo cuando una comprobación de equivalencia sin claves encuentra los mismos recursos, los mismos argumentos y un bloque `moved` para cada dirección trasladada. Sin un plan del commit, el PR se abre como borrador: lee el plan antes de aplicar.
- **Trae tu propia clave.** ArkWarden se ejecuta en tu CI, y ArkWarden Cloud nunca recibe tu árbol de código fuente. El código que lee una ejecución va al proveedor de modelos que configures o, con los modelos gestionados, pasa por el proxy de ArkWarden. **Sin clave, la ejecución usa en su lugar un modelo alojado gratuito en un repositorio público; en uno privado o conectado a ArkWarden Cloud, solo con `allow_free_model: true`.**

**¿Solo necesitas findings?** [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan) es el escáner: las mismas herramientas deterministas, findings, SARIF y PR gate, sin modelo y sin API key ([ejemplo](../../examples/code-scanning-pr-checks.yml)). Refactor corrige y ordena. `mode: assess`, las salidas `findings-*` y `akw assess` de Refactor siguen funcionando sin cambios, y ninguno se elimina antes de la 1.0; un workflow fijado nunca se mueve solo.

## Inicio rápido

### Antes de empezar

1. **Una clave de modelo** como secret del repositorio (aquí `ANTHROPIC_API_KEY`). Sin clave, la ejecución usa un modelo alojado gratuito y tu Terraform se envía allí.
2. **El ajuste del repositorio:** en **Settings → Actions → General → Workflow permissions** activa **Allow GitHub Actions to create and approve pull requests**. Si no, la ejecución no puede abrir un PR.
3. **El archivo de workflow en la rama por defecto.** `schedule` solo se ejecuta ahí. La primera ejecución, a mano: **Actions → Run workflow**.
4. **Un runner Linux** (p. ej. `ubuntu-latest`) con acceso a `registry.npmjs.org`: la Action instala su propia CLI desde npm en cada ejecución.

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
          terraform_wrapper: false # obligatorio: el wrapper contamina la salida de `terraform validate -json`
      - uses: aquasecurity/setup-trivy@81e514348e19b6112ce2a7e3ecbafe19c1e1f567 # v0.3.1
        with:
          version: v0.76.2 # pin the TOOL too: a SHA-pinned action still installs floating-latest
      # checkov fija asteval exactamente en 1.0.6; la 1.0.9 corrigió sus escapes del sandbox, así que se sube.
      - run: |
          pipx install checkov==3.3.22
          pipx runpip checkov install asteval==1.0.10

      - name: Run ArkWarden
        uses: arkwarden-io/arkwarden-refactor@v0.2.25 # x-release-please-version
        with:
          mode: remediate
          severity_threshold: medium # actuar solo en concerns medium+
          max_prs: 1 # un PR acotado por ejecución
          max_run_cost_usd: "5" # detiene la ejecución tras 5 $ de gasto en modelo (por defecto: 200)
        env:
          # bring your own LLM key (BYOK) — sin clave, la ejecución usa un modelo alojado gratuito
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          # la ejecución actúa con el token del propio job y los `permissions:` de arriba
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

ArkWarden lee `GH_TOKEN`, no `GITHUB_TOKEN`. Sin `GH_TOKEN` (y sin la GitHub App con `id-token: write`) la ejecución se detiene con ``missing `permissions: id-token: write` on the ArkWarden workflow job``.

**tflint está desactivado por defecto** (MPL-2.0). Para activarlo, instálalo (`terraform-linters/setup-tflint`) y añade `tools_enabled: +tflint` — véase el [README en inglés](../../README.md#turn-on-tflint).

**Qué sale del runner:** el código que lee una ejecución va al proveedor de modelos que configures o, con los modelos gestionados, pasa por el proxy de ArkWarden. Si conectas ArkWarden Cloud, recibe los resultados de cada ejecución, incluidos los findings con fragmentos cortos de código. Sin clave, va en un repositorio público al modelo alojado gratuito `opencode/big-pickle`; en uno privado o conectado a ArkWarden Cloud, solo con `allow_free_model: true`. Al inicio de cada ejecución la Action descarga su CLI de `registry.npmjs.org`. Detalles: [What leaves the runner](../../README.md#what-leaves-the-runner).

**Repositorios públicos:** las anotaciones, el resumen del job y el log por defecto solo nombran los hallazgos que introdujo un pull request, que su diff ya muestra, y cuentan el resto sin nombrar regla, archivo ni recurso. Los repositorios privados e internos reciben todo el detalle; `details: full` los lista también en un repositorio público y `details: counts` los cuenta también en uno privado (por defecto: `details: auto`). Los outputs `findings-*`, el gate, el archivo SARIF y el informe de Cloud no cambian.

> **Versionado:** usa siempre una etiqueta, nunca `@main`. Los ejemplos indican la versión exacta de la última release; Dependabot o Renovate propone la siguiente. Las etiquetas como `@v0.2` se mueven con cada release y ejecutan código nuevo sin tu revisión. Detalles: [Versioning and pinning](../../README.md#versioning-and-pinning).

> **Workflows listos para usar:** [`examples/`](../../examples/) tiene workflows para copiar y pegar — [remediation](../../examples/remediate.yml) programada, [refactors que preservan el comportamiento](../../examples/refactor.yml), [fixes por comentario](../../examples/comment-fix.yml) y la [configuración completa de SARIF + plan-gate + policy](../../examples/remediate-advanced.yml).

## Cómo funciona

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

**Los scanners encuentran el problema, el agente aplica la corrección mínima y los scanners la verifican** antes de abrir un solo PR. La cobertura es heredada, no reinventada: los findings vienen de los scanners que ArkWarden ejecuta (las 1.000+ policies de Checkov, los checks AVD de Trivy, los rulesets de proveedor de tflint (si lo activas), `fmt`/`validate`), así que los nuevos checks upstream aparecen el mismo día en que actualizas el scanner. La sección **Validation (✗ → ✓)** del PR es la parte en la que puedes confiar sin confiar en ArkWarden — reejecuta los mismos scanners sobre la rama y reprodúcelo. Las correcciones de mayor riesgo (una regresión, un destroy/replace con estado, un blast radius grande, un plan no determinista) reciben un banner `> [!CAUTION]` y una etiqueta `needs-human`.

## ¿Qué mode usar?

Si solo necesitas findings y un PR gate, usa [ArkWarden Scan](https://github.com/arkwarden-io/arkwarden-scan), que no ejecuta ningún modelo y reemplaza a `assess`. Dentro de Refactor, `assess` es de solo lectura, pero está obsoleto; sigue funcionando y emite un aviso. Los 12 modes y sus alias: [README en inglés](../../README.md#modes).

| Quiero … | `mode:` | ¿Escribe código? |
| --- | --- | --- |
| ver la postura de seguridad, solo lectura | `assess` | No |
| bloquear un PR que añade un finding high/critical nuevo | `terraformcodereview` | No |
| corregir el finding más grave como PR | `remediate` | Sí |
| ordenar o modularizar sin cambiar lo que se despliega | `refactor` | Sí |
| corregir y modularizar en un solo PR | `remediateandrefactor` | Sí |
| refrescar PRs de corrección obsoletos | `refreshremediation` | Sí |
| subir versiones obsoletas de providers y módulos | `updatedependencies` | Sí |
| sustituir recursos obsoletos | `modernizedeprecated` | Sí |
| reducir costes (`INFRACOST_API_KEY` opcional) | `costoptimization` | Sí |
| comprobar contra mi propia policy Rego | `policygate` | No |
| detectar drift respecto al estado real | `driftdetect` | No |
| mapear findings a controles y emitir OSCAL | `complianceaudit` | No |

## Solución de problemas y FAQ

Mensajes de log con causa y solución, motivos de «ningún PR», costes y límites, y PRs de Dependabot y de forks: [Troubleshooting and FAQ](../troubleshooting.md) (en inglés).

---

**Documentación completa (en inglés):** <https://arkwarden.io/docs> — modes, inputs, crosswalk de cumplimiento y ejemplos. Para todo lo que este resumen no cubre, consulta el [README en inglés](../../README.md).
