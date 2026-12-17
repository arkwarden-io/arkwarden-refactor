import { createHash } from "node:crypto";
import {
  type ControlRef,
  CROSSWALK_REVIEWED,
  CROSSWALK_TABLES,
  ENGINE_CROSSWALK_VERSION,
  mapConcernToControls as mapConcernToControlsUnchecked,
  packControlsForConcern as packControlsForConcernUnchecked,
  packControlsForThemes,
} from "@arkwarden/crosswalk/mapping";
import { EXPECTED_CROSSWALK_DIGEST } from "#app/mcp/crosswalk-digest";
import { FRAMEWORKS } from "#app/mcp/frameworks";
import { compareText } from "#app/mcp/terraform/text";
import {
  type ConcernVerificationStatus,
  concernVerificationStatus,
} from "#app/mcp/terraform/verification";
import type { Concern } from "#app/scan/index";

/**
 * Compliance crosswalk ("explain like I'm the auditor", the
 * seed of the moat). Maps a best-practice concern → the control families
 * it touches across UK public-sector + general frameworks, so a remediation can
 * be narrated to an assessor in their own language ("this closes NCSC Cloud
 * Principle 2 / Cyber Essentials Secure Configuration") rather than as a raw
 * scanner rule id.
 *
 * The reviewed mapping tables and the functions that read them are
 * `@arkwarden/crosswalk/mapping`, shared with every other program that labels
 * findings with controls. What stays here is this engine's own use of them: the
 * pinned integrity digest every verdict is gated on, and the auditor report.
 *
 * SCOPE / HONESTY: this is a deterministic STARTER rule-pack keyed on the
 * defect's THEME (encryption, public exposure, least-privilege, logging, …),
 * not a certified control-by-control mapping. The durable product is a
 * versioned, framework-revision-pinned crosswalk — so every mapping
 * carries the pack version + date and is labelled indicative, never an audit
 * verdict. No open crosswalk to UK frameworks exists; this is the wedge.
 */

/**
 * Map a single concern to the indicative control references it touches, behind
 * the integrity gate: no control claim is made from a table that does not match
 * the pinned digest. Returns empty lists when nothing matches (honest — better
 * than a forced mapping). Pure apart from the gate.
 */
export function mapConcernToControls(concern: {
  rule_id: string;
  evidence: string;
  category?: string;
}): { themes: string[]; controls: ControlRef[] } {
  assertCrosswalkIntegrity();
  return mapConcernToControlsUnchecked(concern);
}

// ── Integrity gate (LLM04) ──────────────────────────────────────────────────────
// The crosswalk drives compliance verdicts, so a poisoned control mapping would
// yield a false "compliant" — the worst failure for an attestation product. We pin a
// sha256 of the reviewed tables and verify it before any verdict is produced; a
// mismatch fail-closes. The tables come from `@arkwarden/crosswalk`, so a dependency
// update that changes a mapping trips this gate until it is reviewed and re-pinned with
// `pnpm run gen:crosswalk-digest`. The digest also rides in the (Ed25519-signed) evidence
// bundle, so the exact table that produced each attestation is cryptographically bound.

/** Deterministic, key-sorted serialization — the exact bytes the digest covers. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/** The canonical payload of the curated crosswalk tables + version stamps. Pure. */
export function canonicalCrosswalkPayload(): string {
  return stableStringify({
    version: ENGINE_CROSSWALK_VERSION,
    reviewed: CROSSWALK_REVIEWED,
    crosswalk: CROSSWALK_TABLES.crosswalk,
    themeToPackControls: CROSSWALK_TABLES.themeToPackControls,
    // a locked rule bypasses the signal match entirely, so re-pointing one at
    // another theme re-attributes every finding it raises — as much a mapping
    // change as editing the crosswalk table.
    themeLocked: CROSSWALK_TABLES.themeLocked,
    // hub layers — a poisoned spine or layer table would mis-verdict every
    // downstream framework, so the digest covers them (and the registry) too.
    frameworks: FRAMEWORKS,
    themeToNist: CROSSWALK_TABLES.themeToNist,
    nistTitles: CROSSWALK_TABLES.nistTitles,
    hubLayers: CROSSWALK_TABLES.hubLayers,
  });
}

/** sha256 (hex) of the canonical crosswalk payload. Pure. */
export function crosswalkDigest(): string {
  return createHash("sha256").update(canonicalCrosswalkPayload()).digest("hex");
}

/** The digest of the crosswalk actually loaded in this build (computed once). */
export const CROSSWALK_DIGEST = crosswalkDigest();

/**
 * Fail-closed integrity gate. Throws when the loaded crosswalk doesn't match the
 * pinned, reviewed digest — so no compliance verdict can be produced from a tampered
 * or poisoned table. Every verdict-producing entry calls this. The args are injectable
 * so a test can exercise the mismatch path without corrupting the real module.
 */
export function assertCrosswalkIntegrity(
  actual: string = CROSSWALK_DIGEST,
  expected: string = EXPECTED_CROSSWALK_DIGEST,
): void {
  if (actual !== expected) {
    throw new Error(
      `crosswalk integrity check failed: loaded digest ${actual} does not match the pinned ${expected}. ` +
        "The compliance crosswalk was modified without re-pinning — run `pnpm run gen:crosswalk-digest` if the " +
        "change is intended, otherwise treat this as tampering (LLM04).",
    );
  }
}

/**
 * EVERY control id this engine can ever put in a finding's `compliance[]`.
 *
 * The join key between the engine and the Cloud pack is an individual CONTROL
 * id, and until now nothing checked it. `contracts/frameworks.json` pins the
 * framework REGISTRY — ids, names, authority, revision — one level above the
 * value actually being joined on, so a control id the Cloud pack does not carry
 * passed every test on both sides. Such a finding contributes to no control
 * verdict and to no required-control gate: it lands in the dashboard evidencing
 * nothing, and a control with no failing evidence reads as a control that PASSED.
 * That is the compliance analogue of the unread-file gap — silence that reads as
 * coverage — and it is the claim this product is bought for.
 *
 * Derived, never hand-listed, from the same two tables `packControlsForThemes`
 * reads, so a new mapping cannot be added without appearing here. The theme
 * universe is the union of both tables' keys: a theme present in one and absent
 * from the other still emits through the half that has it.
 */
export function emittableControlIds(): string[] {
  const themes = new Set([
    ...Object.keys(CROSSWALK_TABLES.themeToPackControls),
    ...Object.keys(CROSSWALK_TABLES.themeToNist),
  ]);
  const ids = new Set<string>();
  // one theme at a time: `packControlsForThemes` unions its inputs, so passing
  // the whole set at once would hide a theme whose ids another theme also emits.
  for (const theme of themes) {
    for (const id of packControlsForThemes([theme])) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * The maintained Cloud-pack control ids a single concern maps to — the values
 * the cloud report puts in each finding's `compliance[]` so the dashboard's
 * control verdicts and required-control gate join on real findings. Behind the
 * integrity gate, like {@link mapConcernToControls}.
 */
export function packControlsForConcern(concern: {
  rule_id: string;
  evidence: string;
  category?: string;
}): string[] {
  assertCrosswalkIntegrity();
  return packControlsForConcernUnchecked(concern);
}

export interface ConcernForCrosswalk {
  id: string;
  rule_id: string;
  evidence: string;
  category?: string;
  severity?: string;
  location?: { file: string; line: number | null };
}

interface CrosswalkEntry {
  concern_id: string;
  rule_id: string;
  themes: string[];
  controls: ControlRef[];
  /** the five-status verdict for this control statement: `fail` (code-verified
   * violation) or `not-code-verifiable` (a human-decision control the engine can
   * flag but not prove). Lets an assessor read the crosswalk honestly. */
  status: ConcernVerificationStatus;
}

export interface CrosswalkReport {
  version: string;
  reviewed: string;
  /** per-concern control mappings (only concerns that mapped to ≥1 control). */
  entries: CrosswalkEntry[];
  /** framework → the distinct controls this scan touched, for an auditor index. */
  by_framework: Record<string, { control: string; title: string }[]>;
  /** concerns that did not map to any control (honest coverage signal). */
  unmapped_concern_ids: string[];
}

/**
 * Build the auditor crosswalk for a set of concerns: per-concern control refs
 * plus a `by_framework` index (which controls this scan touched, deduped) and an
 * honest `unmapped` list. Pure + deterministic. Carries the pack version + date
 * so the report is reproducible and clearly indicative.
 */
export function buildCrosswalkReport(concerns: ConcernForCrosswalk[]): CrosswalkReport {
  assertCrosswalkIntegrity();
  const entries: CrosswalkEntry[] = [];
  const unmapped: string[] = [];
  const byFramework = new Map<string, Map<string, string>>();
  for (const c of concerns) {
    const { themes, controls } = mapConcernToControls(c);
    if (controls.length === 0) {
      unmapped.push(c.id);
      continue;
    }
    entries.push({
      concern_id: c.id,
      rule_id: c.rule_id,
      themes,
      controls,
      status: concernVerificationStatus(c).status,
    });
    for (const ctl of controls) {
      const map = byFramework.get(ctl.framework) ?? new Map<string, string>();
      if (!map.has(ctl.control)) map.set(ctl.control, ctl.title);
      byFramework.set(ctl.framework, map);
    }
  }
  const by_framework: Record<string, { control: string; title: string }[]> = {};
  for (const [framework, controls] of [...byFramework.entries()].sort((a, b) =>
    compareText(a[0], b[0]),
  )) {
    by_framework[framework] = [...controls.entries()]
      .map(([control, title]) => ({ control, title }))
      .sort((a, b) => compareText(a.control, b.control));
  }
  return {
    version: ENGINE_CROSSWALK_VERSION,
    reviewed: CROSSWALK_REVIEWED,
    entries,
    by_framework,
    unmapped_concern_ids: unmapped,
  };
}

/**
 * The tokens a `required_controls` policy can match a concern on (lower-cased):
 * each mapped control's framework, control id, `framework|control` key and title,
 * the defect themes, AND the maintained-pack control ids the concern evidences.
 * So a policy entry can require a whole framework ("Cyber Essentials"), a single
 * control ("Secure Configuration" or "Cyber Essentials|Secure Configuration"), a
 * theme ("encryption-at-rest"), or a Cloud-pack control id ("A2.1") — the last is
 * what the Cloud "required controls" policy sends down via run-context. Pure.
 */
export function controlMatchTokens(concern: {
  rule_id: string;
  evidence: string;
  category?: string;
}): string[] {
  const { themes, controls } = mapConcernToControls(concern);
  const tokens = new Set<string>();
  for (const t of themes) tokens.add(t.toLowerCase());
  for (const c of controls) {
    tokens.add(c.framework.toLowerCase());
    tokens.add(c.control.toLowerCase());
    tokens.add(`${c.framework}|${c.control}`.toLowerCase());
    tokens.add(c.title.toLowerCase());
  }
  // The Cloud pack control ids (e.g. "A2.1") so an org's dashboard required-control
  // policy, delivered as pack ids over run-context, enforces in the CI gate.
  for (const id of packControlsForThemes(themes)) tokens.add(id.toLowerCase());
  return [...tokens];
}

/**
 * The OPEN concerns that map to at least one REQUIRED compliance control — these
 * fail the CI gate regardless of severity (the 2g-vi "required control" policy:
 * a CISO marks the controls that MUST stay clean, e.g. encryption-at-rest for
 * SOC 2). `required` is matched case-insensitively against each concern's
 * framework / control / `framework|control` / title / theme (see
 * `controlMatchTokens`). Suppressed (accepted) concerns never count. Pure.
 */
export function requiredControlViolations(concerns: Concern[], required: string[]): Concern[] {
  assertCrosswalkIntegrity();
  const wanted = new Set(required.map((r) => r.trim().toLowerCase()).filter(Boolean));
  if (wanted.size === 0) return [];
  return concerns.filter(
    (c) => !c.suppression && controlMatchTokens(c).some((token) => wanted.has(token)),
  );
}
