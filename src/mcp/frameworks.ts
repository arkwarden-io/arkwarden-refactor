/**
 * The unified framework registry, as the engine sees it.
 *
 * The metadata — id, name, authority, jurisdiction, revision, licence, tier,
 * hubAnchored — is `@infraweaver-io/crosswalk`, resolved by this repo and by the
 * Cloud. It used to be declared twice and hand-synced, pinned from both sides by
 * `contracts/frameworks.json`. That fixture DETECTED drift; one declaration
 * prevents it. `revision` is why it mattered: it is the auditor-facing provenance
 * string naming the instrument revision a crosswalk layer was authored against,
 * so two values for it is a compliance defect rather than a cosmetic one, and it
 * had drifted before.
 *
 * What stays here is `reviewed`, and only because the two repos mean different
 * things by the word. THIS one is when the registry ENTRY (name, revision,
 * licence classification) was last checked. The Cloud pack's per-framework
 * `reviewed` is when that framework's MAPPING was last reviewed. The layers are
 * re-reviewed independently and legitimately hold different dates, so a shared
 * field would force a false lockstep.
 *
 * The `licence` field makes the free-only constraint MACHINE-ENFORCED: we build
 * only on frameworks whose text is free to access and lawful to use commercially
 * (we pay for nothing), and for paywalled/no-derivative texts we ship control
 * IDS + short editorial titles only, never framework text — the lawful lane NIST
 * OLIR itself uses for its ISO mappings. `crosswalk.test.ts` fails any crosswalk
 * entry that embeds text against an `ids-only` licence.
 */
import {
  canEmbedControlText,
  type FrameworkLicence,
  type FrameworkRegistryEntry,
  type FrameworkTier,
  FRAMEWORKS as REGISTRY,
} from "@infraweaver-io/crosswalk/frameworks";

export type { FrameworkLicence, FrameworkTier };
export { canEmbedControlText };

export interface FrameworkDef extends FrameworkRegistryEntry {
  /** ISO date this REGISTRY ENTRY (name/revision/licence classification) was
   *  last reviewed. Mapping-layer review dates live with each layer (the engine
   *  `CROSSWALK_REVIEWED`, the Cloud pack's per-framework `reviewed`) and
   *  version independently — see the note above. */
  reviewed: string;
}

/**
 * When each registry entry was last checked against its upstream publication.
 *
 * Keyed by id rather than positional so a reordering of the shared registry
 * cannot silently reassign dates, and exhaustive by construction: a framework the
 * package adds with no date here throws at module load rather than shipping an
 * entry whose provenance nobody has looked at.
 */
const ENTRY_REVIEWED: Readonly<Record<string, string>> = {
  "cyber-essentials": "2026-07-24",
  "nist-800-53": "2026-07-24",
  "nist-csf-2.0": "2026-07-24",
  "dora-rts-2024-1774": "2026-07-25",
  "nis2-cir-2024-2690": "2026-08-02",
  "gdpr-security-of-processing": "2026-08-02",
  "ncsc-caf-v4": "2026-07-26",
  "ncsc-caf": "2026-07-24",
  "iso-27001": "2026-07-24",
  "cis-controls-v8": "2026-07-24",
  "nhs-dspt": "2026-07-24",
  "secure-by-design": "2026-07-24",
  "gds-service-standard": "2026-07-24",
  "soc-2": "2026-07-24",
};

/**
 * Every framework the crosswalk references, in the shared registry's order:
 * starter-first, then the NIST hub, then the remaining maintained layers.
 *
 * NB the slug for NCSC Cloud Security Principles is the legacy `ncsc-caf` — the
 * Cloud pack and persisted `framework_reporting` rows already use it, so a rename
 * is a data migration. The real CAF therefore ships as `ncsc-caf-v4`; when the
 * legacy slug is eventually migrated, THAT is the moment to consider collapsing
 * the version suffix — not before, because two frameworks would briefly answer to
 * the same key.
 */
export const FRAMEWORKS: readonly FrameworkDef[] = REGISTRY.map((entry) => {
  const reviewed = ENTRY_REVIEWED[entry.id];
  if (!reviewed)
    throw new Error(
      `framework '${entry.id}' is in @infraweaver-io/crosswalk but has no registry-entry review date — ` +
        "check its name, revision and licence classification against the upstream publication, then add the date here",
    );
  return { ...entry, reviewed };
});

/** Look up a framework by its display name (the engine `ControlRef.framework`). */
export function frameworkByName(name: string): FrameworkDef | undefined {
  return FRAMEWORKS.find((f) => f.name === name);
}

/** Look up a framework by its slug id (the Cloud pack / API join key). */
export function frameworkById(id: string): FrameworkDef | undefined {
  return FRAMEWORKS.find((f) => f.id === id);
}
