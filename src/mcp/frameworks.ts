/**
 * The unified framework registry (§5.14 step 1).
 *
 * One `FrameworkDef` per compliance framework the crosswalk references, shared
 * by the engine's indicative crosswalk (`crosswalk.ts`) and — by hand-sync,
 * exactly like the report wire schema — the Cloud pack
 * (infraweaver-ui `src/features/crosswalk/pack.ts`). Before this registry the
 * engine used free-text framework names and the Cloud pack used slug ids: two
 * hand-synced naming systems with nothing enforcing either.
 *
 * The `licence` field makes the free-only constraint MACHINE-ENFORCED: we build
 * only on frameworks whose text is free to access and lawful to use
 * commercially (we pay for nothing), and for paywalled/no-derivative texts we
 * ship control IDS + short editorial titles only, never framework text — the
 * lawful lane NIST OLIR itself uses for its ISO mappings. `crosswalk.test.ts`
 * fails any crosswalk entry that embeds text against an `ids-only` licence.
 */

/** What we may lawfully ship for a framework, commercially, at zero cost. */
export type FrameworkLicence =
  /** US-government work / CC0 (e.g. NIST OSCAL) — full control text embeddable. */
  | "public-domain"
  /** OGL v3 / EUR-Lex (Decision 2011/833/EU) — reproducible with attribution. */
  | "open-government"
  /** CC BY 4.0 — reproducible with attribution. */
  | "cc-by-4.0"
  /** Paywalled or no-derivatives text (ISO, CIS, AICPA) — control ids + short
   *  editorial titles ONLY; never reproduce the framework's own text. */
  | "ids-only";

/** Whether a framework ships free in the OSS engine (`starter`) or is part of the
 *  maintained subscription pack (`maintained`). NOTE this is the ENGINE view: the
 *  Cloud `STARTER_FRAMEWORK_IDS` gate is narrower (Cyber Essentials only) because
 *  most `starter` frameworks here exist solely as the engine`s indicative
 *  narration and have no Cloud pack rows to gate. */
export type FrameworkTier = "starter" | "maintained";

export interface FrameworkDef {
  /** Stable slug id — the Cloud pack / API join key. */
  id: string;
  /** Display name — the value the engine's `ControlRef.framework` carries. */
  name: string;
  /** Publishing authority, e.g. "NIST", "NCSC". */
  authority: string;
  /** Where the framework applies, e.g. "UK", "EU", "US", "International". */
  jurisdiction: string;
  /** The pinned upstream revision this crosswalk layer was authored against. */
  revision: string;
  /** ISO date this REGISTRY ENTRY (name/revision/licence classification) was
   *  last reviewed. Mapping-layer review dates live with each layer (the engine
   *  `CROSSWALK_REVIEWED`, the Cloud pack's per-framework `reviewed`) and
   *  version independently (§5.14 step 5). */
  reviewed: string;
  licence: FrameworkLicence;
  tier: FrameworkTier;
  /** Mapped through the themes → NIST 800-53 hub (`THEME_TO_NIST`) rather than
   *  hand-themed directly — the §5.14 "one mechanical, auditable hop" path. */
  hubAnchored: boolean;
}

/** True when the licence permits embedding the framework's own control text. */
export function canEmbedControlText(licence: FrameworkLicence): boolean {
  return licence !== "ids-only";
}

/**
 * Every framework the crosswalk references. Ordered starter-first, then the
 * NIST hub, then the remaining maintained layers.
 *
 * NB the slug for NCSC Cloud Security Principles is the legacy `ncsc-caf` —
 * the Cloud pack and persisted `framework_reporting` rows already use it, so a
 * rename is a data migration. The real CAF therefore ships as `ncsc-caf-v4`
 * (B.2); when the legacy slug is eventually migrated, THAT is the moment to
 * consider collapsing the version suffix — not before, because two frameworks
 * would briefly answer to the same key.
 */
export const FRAMEWORKS: readonly FrameworkDef[] = [
  {
    id: "cyber-essentials",
    name: "Cyber Essentials",
    authority: "NCSC",
    jurisdiction: "UK",
    revision: "v3.1 (Montpellier)",
    reviewed: "2026-07-24",
    licence: "open-government",
    tier: "starter",
    hubAnchored: false,
  },
  {
    id: "nist-800-53",
    name: "NIST SP 800-53",
    authority: "NIST",
    jurisdiction: "International",
    revision: "rev 5 (5.2.0)",
    reviewed: "2026-07-24",
    licence: "public-domain",
    tier: "maintained",
    hubAnchored: true,
  },
  {
    id: "nist-csf-2.0",
    name: "NIST CSF 2.0",
    authority: "NIST",
    jurisdiction: "International",
    revision: "2.0 (Feb 2024)",
    reviewed: "2026-07-24",
    licence: "public-domain",
    tier: "maintained",
    hubAnchored: true,
  },
  {
    // §5.15. The RTS that gives DORA (Reg. (EU) 2022/2554) Art. 9 "Protection and
    // prevention" + Art. 10 "Detection" their concrete technical form. Cited as
    // the RTS throughout — RTS article numbers do NOT track DORA Level-1 ones.
    id: "dora-rts-2024-1774",
    name: "DORA RTS (EU) 2024/1774",
    authority: "European Commission",
    jurisdiction: "EU",
    // `revision` is the INSTRUMENT's authored scope — the articles the crosswalk
    // was mapped against — not the subset this engine happens to emit. The engine
    // emits Arts. 6-14, 20-21; the pack additionally authors 18-19, 22 and 25 as
    // org-band honesty rows. Stating the emitted subset here made the same
    // auditor-facing provenance field read differently on the two sides, so it
    // now mirrors infraweaver-ui/src/features/crosswalk/pack.ts verbatim. The
    // hand-synced revision strings are pinned by that repo's crosswalk-pack test.
    revision: "Delegated Reg. (EU) 2024/1774, Arts. 6-14, 18-22, 25",
    reviewed: "2026-07-25",
    // EUR-Lex text is reusable commercially under Commission Decision 2011/833/EU.
    licence: "open-government",
    tier: "maintained",
    hubAnchored: true,
  },
  {
    // XWALK-EU wave 1. The Commission Implementing Regulation that expresses
    // NIS2 Art. 21(2) as technical requirements. Cited as the CIR throughout:
    // its Annex point numbers ("6.3") are not NIS2 article numbers, and the two
    // must never be conflated the way DORA's RTS articles once were.
    //
    // ⚠️ The CIR BINDS only the Art. 1 entity types (DNS, TLD, cloud, data
    // centre, CDN, managed/MSSP, marketplaces, search, social, trust services).
    // For other NIS2 entities it is the reference expression of Art. 21(2), not
    // directly applicable law — the `revision` string says so out loud because
    // it is the auditor-facing provenance field.
    id: "nis2-cir-2024-2690",
    name: "NIS2 CIR (EU) 2024/2690",
    authority: "European Commission",
    jurisdiction: "EU",
    revision: "Implementing Reg. (EU) 2024/2690, Annex (NIS2 Art. 21(2))",
    reviewed: "2026-08-02",
    // EUR-Lex text is reusable commercially under Commission Decision 2011/833/EU.
    licence: "open-government",
    tier: "maintained",
    hubAnchored: true,
  },
  {
    // XWALK-EU wave 2. Scoped to the two articles an infrastructure declaration
    // can evidence — never "GDPR" whole, which would claim lawful basis,
    // data-subject rights and transfers this product knows nothing about. The
    // name carries the scope so no surface can shorten it to "GDPR" by accident.
    id: "gdpr-security-of-processing",
    name: "GDPR security of processing",
    authority: "European Union",
    jurisdiction: "EU",
    revision: "Reg. (EU) 2016/679, Arts. 25 and 32",
    reviewed: "2026-08-02",
    licence: "open-government",
    tier: "maintained",
    hubAnchored: true,
  },
  {
    // B.2. The ACTUAL Cyber Assessment Framework — distinct from the entry
    // below, whose legacy `ncsc-caf` slug names the Cloud Security Principles.
    // Until this layer existed, nothing in the product could lawfully be
    // described as "CAF"; five surfaces once did and were corrected 2026-07-25.
    id: "ncsc-caf-v4",
    name: "NCSC Cyber Assessment Framework",
    authority: "NCSC",
    jurisdiction: "UK",
    revision: "v4.0 (2025)",
    reviewed: "2026-07-26",
    // Crown copyright, Open Government Licence v3.0.
    licence: "open-government",
    tier: "maintained",
    hubAnchored: true,
  },
  {
    id: "ncsc-caf",
    name: "NCSC Cloud Security Principles",
    authority: "NCSC",
    jurisdiction: "UK",
    revision: "14 principles",
    reviewed: "2026-07-24",
    licence: "open-government",
    tier: "maintained",
    hubAnchored: false,
  },
  {
    id: "iso-27001",
    name: "ISO/IEC 27001",
    authority: "ISO",
    jurisdiction: "International",
    revision: "2022 (Annex A)",
    reviewed: "2026-07-24",
    licence: "ids-only",
    tier: "maintained",
    hubAnchored: false,
  },
  {
    id: "cis-controls-v8",
    name: "CIS Controls v8",
    authority: "CIS",
    jurisdiction: "International",
    revision: "v8",
    reviewed: "2026-07-24",
    licence: "ids-only",
    tier: "starter",
    hubAnchored: false,
  },
  {
    id: "nhs-dspt",
    name: "NHS DSPT",
    authority: "NHS England",
    jurisdiction: "UK",
    revision: "2024-25 standards",
    reviewed: "2026-07-24",
    licence: "open-government",
    tier: "starter",
    hubAnchored: false,
  },
  {
    id: "secure-by-design",
    name: "Secure by Design",
    authority: "UK Government (GDS)",
    jurisdiction: "UK",
    revision: "10 principles",
    reviewed: "2026-07-24",
    licence: "open-government",
    tier: "starter",
    hubAnchored: false,
  },
  {
    id: "gds-service-standard",
    name: "GDS Service Standard",
    authority: "UK Government (GDS)",
    jurisdiction: "UK",
    revision: "14 points",
    reviewed: "2026-07-24",
    licence: "open-government",
    tier: "starter",
    hubAnchored: false,
  },
  {
    id: "soc-2",
    name: "SOC 2",
    authority: "AICPA",
    jurisdiction: "International",
    revision: "2017 TSC (2022 points of focus)",
    reviewed: "2026-07-24",
    licence: "ids-only",
    tier: "starter",
    hubAnchored: false,
  },
];

/** Look up a framework by its display name (the engine `ControlRef.framework`). */
export function frameworkByName(name: string): FrameworkDef | undefined {
  return FRAMEWORKS.find((f) => f.name === name);
}

/** Look up a framework by its slug id (the Cloud pack / API join key). */
export function frameworkById(id: string): FrameworkDef | undefined {
  return FRAMEWORKS.find((f) => f.id === id);
}
