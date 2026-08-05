/**
 * Shareable config presets — the Renovate `extends:` analog.
 *
 * A repo can write `extends: [infraweaver:recommended]` (or `:strict`,
 * `:ukCyberEssentials`) in `.infraweaver.yml`/`.infraweaver.json` instead of spelling
 * out every policy knob. A preset is just a named bundle of the SAME repo-level
 * keys the file already supports, so resolution is a plain merge with a strict
 * precedence chain:
 *
 *   action input  >  the file's own keys  >  later preset  >  earlier preset
 *
 * i.e. an explicit value always wins over a preset, and a later entry in
 * `extends` wins over an earlier one. Presets only RELAX/tune within the same
 * structure the inputs validate — they can't introduce new keys or bypass the
 * licence gate (a named non-permissive tool is still the repo owner's opt-in).
 */

import type {
  InfraweaverConfigKey,
  InfraweaverFileValues,
} from "#app/utils/infraweaverConfig";

/** A preset is a partial bundle of the repo-level config keys. */
export type Preset = InfraweaverFileValues;

/**
 * The built-in preset registry. Values are written in the SAME normalized string
 * shape the file parser produces, so they feed the existing input parsers as-is.
 */
export const INFRAWEAVER_PRESETS: Readonly<Record<string, Preset>> = {
  // Balanced defaults for most repos: act on medium+ findings, one PR per file
  // (small blast radius), escalate only high-severity security to a human.
  "infraweaver:recommended": {
    scan_scope: "full",
    severity_threshold: "medium",
    grouping: "file",
    autonomy_threshold: "high",
  },
  // Strict posture: surface everything (low+), run the full toolchain, group a
  // rule's fixes into one sweeping PR, and escalate medium+ security to a human.
  "infraweaver:strict": {
    scan_scope: "full",
    severity_threshold: "low",
    grouping: "rule",
    autonomy_threshold: "medium",
    tools_enabled: "all",
  },
  // Tuned for UK Cyber Essentials: the CE-relevant scanners, all severities, with
  // human review for high-severity security findings.
  "infraweaver:ukCyberEssentials": {
    scan_scope: "full",
    severity_threshold: "low",
    grouping: "file",
    autonomy_threshold: "high",
    tools_enabled: "checkov,trivy",
  },
};

export interface ResolvedPresets {
  values: InfraweaverFileValues;
  warnings: string[];
}

/**
 * Resolve an `extends` list into a merged set of config values. Unknown preset
 * names are warned and skipped (degrade-green). Later presets override earlier
 * ones; the caller then overlays the file's own explicit keys on top.
 */
export function resolvePresets(names: readonly string[]): ResolvedPresets {
  const values: InfraweaverFileValues = {};
  const warnings: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name) continue;
    const preset = INFRAWEAVER_PRESETS[name];
    if (!preset) {
      const known = Object.keys(INFRAWEAVER_PRESETS).join(", ");
      warnings.push(
        `extends: unknown preset "${name}" — ignored (known: ${known})`,
      );
      continue;
    }
    for (const [key, value] of Object.entries(preset)) {
      values[key as InfraweaverConfigKey] = value as string;
    }
  }
  return { values, warnings };
}

/** Normalize the raw `extends` value (string | string[]) into a clean name list. */
export function normalizeExtends(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}
