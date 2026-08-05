/**
 * Fixed engine scaffolding strings, keyed by the run's user-facing `language`
 * (the `language:` action input — see `utils/payload.ts`). This is the small
 * message table the i18n plan (docs/I18N-AND-MULTI-REGION-PLAN.md A.5) calls for:
 * the LLM-authored PROSE is localized by the vetted directive, but the fixed
 * wrapper text a renderer emits (section headers, empty-state notes) lives here.
 *
 * Scope note: only the self-contained pure body renderer that reads it today is
 * the Remediation Dashboard (`mcp/dashboard.ts`). Other scaffolding surfaces
 * (comment.ts section labels) are intentionally NOT migrated yet — their prose is
 * already localized by the run directive; extracting their labels is a follow-up.
 *
 * Translation provenance: the non-English entries are machine translations pending
 * a native-speaker review pass (same posture as the website catalogs). The glossary
 * is honoured — the product names Infraweaver / Remediate and the `@infraweaver fix`
 * command, plus Terraform / PR, stay verbatim in every language.
 */

import { COMMENT_COMMAND, PRODUCT_NAME } from "#app/brand";
import type { UserFacingLanguage } from "#app/utils/payload";

/** the fixed strings the Remediation Dashboard body renders around its data. */
export interface DashboardStrings {
  /** the italic blurb at the top of the issue. */
  maintainedBy: string;
  /** `## <openPrs> (N)` heading label. */
  openPrs: string;
  /** empty state under the open-PRs heading. */
  noneOpen: string;
  /** `## <waiting> (N)` heading label. */
  waiting: string;
  /** empty state under the waiting heading. */
  nothingWaiting: string;
  /** the "how to open one of these" line above the waiting list. */
  openOnDemand: string;
  /** `## <suppressed> (N)` heading label. */
  suppressed: string;
}

const DASHBOARD_STRINGS: Readonly<
  Record<UserFacingLanguage, DashboardStrings>
> = {
  en: {
    maintainedBy:
      `_Maintained by ${PRODUCT_NAME} — a single view of this repository's Terraform remediation ` +
      `state. ${PRODUCT_NAME} never merges or deploys anything automatically; every PR here is yours ` +
      "to review._",
    openPrs: "Open remediation PRs",
    noneOpen: "_None open._",
    waiting: "Waiting — not yet opened",
    nothingWaiting: "_Nothing waiting._",
    openOnDemand:
      "Open a PR for any of these on demand — use the dashboard's Remediate button, or comment " +
      `\`${COMMENT_COMMAND} fix …\` (by file, severity, or rule).`,
    suppressed: "Suppressed",
  },
  de: {
    maintainedBy:
      `_Gepflegt von ${PRODUCT_NAME} — eine einzige Übersicht über den Terraform-Remediation-Status ` +
      `dieses Repositorys. ${PRODUCT_NAME} führt niemals automatisch Merges oder Deployments durch; ` +
      "jeder PR hier liegt zur Prüfung bei Ihnen._",
    openPrs: "Offene Remediation-PRs",
    noneOpen: "_Keine offen._",
    waiting: "Wartend — noch nicht geöffnet",
    nothingWaiting: "_Nichts wartend._",
    openOnDemand:
      "Öffnen Sie bei Bedarf einen PR für jeden davon — nutzen Sie die Remediate-Schaltfläche " +
      `des Dashboards oder kommentieren Sie \`${COMMENT_COMMAND} fix …\` (nach Datei, Schweregrad oder Regel).`,
    suppressed: "Unterdrückt",
  },
  es: {
    maintainedBy:
      `_Mantenido por ${PRODUCT_NAME} — una vista única del estado de remediación de Terraform de este ` +
      `repositorio. ${PRODUCT_NAME} nunca fusiona ni despliega nada automáticamente; cada PR aquí es ` +
      "tuyo para revisar._",
    openPrs: "PRs de remediación abiertos",
    noneOpen: "_Ninguno abierto._",
    waiting: "En espera — aún no abiertos",
    nothingWaiting: "_Nada en espera._",
    openOnDemand:
      "Abre un PR para cualquiera de estos cuando lo necesites — usa el botón Remediate del panel, " +
      `o comenta \`${COMMENT_COMMAND} fix …\` (por archivo, severidad o regla).`,
    suppressed: "Suprimidos",
  },
  pl: {
    maintainedBy:
      `_Utrzymywane przez ${PRODUCT_NAME} — jeden widok stanu remediacji Terraform tego repozytorium. ` +
      `${PRODUCT_NAME} nigdy nie scala ani nie wdraża niczego automatycznie; każdy PR tutaj należy do ` +
      "Ciebie do przeglądu._",
    openPrs: "Otwarte PR-y remediacji",
    noneOpen: "_Brak otwartych._",
    waiting: "Oczekujące — jeszcze nieotwarte",
    nothingWaiting: "_Nic nie oczekuje._",
    openOnDemand:
      "Otwórz PR dla dowolnego z nich na żądanie — użyj przycisku Remediate na pulpicie lub " +
      `skomentuj \`${COMMENT_COMMAND} fix …\` (według pliku, ważności lub reguły).`,
    suppressed: "Wyciszone",
  },
  ro: {
    maintainedBy:
      `_Întreținut de ${PRODUCT_NAME} — o singură vedere a stării de remediere Terraform a acestui ` +
      `repository. ${PRODUCT_NAME} nu îmbină și nu implementează nimic automat; fiecare PR de aici este ` +
      "al tău pentru revizuire._",
    openPrs: "PR-uri de remediere deschise",
    noneOpen: "_Niciunul deschis._",
    waiting: "În așteptare — încă nedeschise",
    nothingWaiting: "_Nimic în așteptare._",
    openOnDemand:
      "Deschide un PR pentru oricare dintre acestea la cerere — folosește butonul Remediate din " +
      `panou sau comentează \`${COMMENT_COMMAND} fix …\` (după fișier, severitate sau regulă).`,
    suppressed: "Suprimate",
  },
};

/** the dashboard scaffolding pack for a language (English for an unknown code). */
export function dashboardStrings(
  language: UserFacingLanguage | undefined,
): DashboardStrings {
  return DASHBOARD_STRINGS[language ?? "en"] ?? DASHBOARD_STRINGS.en;
}

/**
 * Fixed "chrome" labels Infraweaver renders around its comments/PRs/reviews: the
 * footer's model prefix and the action-link labels (the `[… ➔](url)` buttons in a
 * comment footer). The link TARGET and the `➔` glyph are the caller's; only the
 * label text is localized. Model names and product names stay verbatim.
 */
export interface ChromeStrings {
  /** footer: `<using> \`Model Name\``. */
  using: string;
  /** plan comment: open the implement-plan trigger. */
  implementPlan: string;
  /** error comment: re-dispatch the failed job. */
  rerunFailedJob: string;
  /** review footer: dispatch a fix for every finding. */
  fixAll: string;
  /** review footer: dispatch a fix for the 👍-approved findings only. */
  fixApproved: string;
  /** review footer: dispatch a fix for the single finding. */
  fixIt: string;
}

const CHROME_STRINGS: Readonly<Record<UserFacingLanguage, ChromeStrings>> = {
  en: {
    using: "Using",
    implementPlan: "Implement plan",
    rerunFailedJob: "Rerun failed job",
    fixAll: "Fix all",
    fixApproved: "Fix 👍s",
    fixIt: "Fix it",
  },
  de: {
    using: "Verwendet",
    implementPlan: "Plan umsetzen",
    rerunFailedJob: "Fehlgeschlagenen Job erneut ausführen",
    fixAll: "Alle beheben",
    fixApproved: "👍 beheben",
    fixIt: "Beheben",
  },
  es: {
    using: "Usando",
    implementPlan: "Implementar plan",
    rerunFailedJob: "Reejecutar el job fallido",
    fixAll: "Corregir todo",
    fixApproved: "Corregir 👍s",
    fixIt: "Corregir",
  },
  pl: {
    using: "Używa",
    implementPlan: "Wdróż plan",
    rerunFailedJob: "Uruchom ponownie nieudany job",
    fixAll: "Napraw wszystko",
    fixApproved: "Napraw 👍s",
    fixIt: "Napraw",
  },
  ro: {
    using: "Folosește",
    implementPlan: "Implementează planul",
    rerunFailedJob: "Rerulează job-ul eșuat",
    fixAll: "Repară tot",
    fixApproved: "Repară 👍s",
    fixIt: "Repară",
  },
};

/** the comment/PR/review chrome pack for a language (English for an unknown code). */
export function chromeStrings(
  language: UserFacingLanguage | undefined,
): ChromeStrings {
  return CHROME_STRINGS[language ?? "en"] ?? CHROME_STRINGS.en;
}
