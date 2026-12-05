/**
 * The `naming:` block of `.arkwarden.yml`: the repository's convention for the
 * names its cloud resources carry (the `name` argument, not the Terraform label).
 *
 * ```yaml
 * naming:
 *   preset: [azure-caf, google-blueprint]               # each vendor's abbreviations
 *   pattern: "{abbr}-{workload}-{env}-{region}-{instance}"  # or the team's own
 *   env: [dev, test, prod]
 *   regions: { uksouth: uks, westeurope: weu }
 *   exempt: ["azurerm_resource_group.legacy_*"]
 * ```
 *
 * THE BLOCK IS THE OPT-IN. With no `naming:` block neither cloud-name rule runs.
 * With one, `name-invalid` runs, and `name-off-convention` runs as well when a
 * `preset` (one or a list) or a `pattern` says what the convention is. `naming: {}` turns on the
 * validity check alone.
 *
 * It arrives here as JSON text: [[arkwardenConfig]] carries every file value as a
 * string, so a mapping is serialised there and parsed back here. That keeps the
 * block on the same road as the scalar keys, including the base-ref read that
 * stops a pull request from switching off the rules that review it.
 */

import { errorMessage } from "@arkwarden/core/errors";

/**
 * The presets a team can name. Each applies to its own cloud's resources: the
 * vendor's abbreviation must appear in the name. `azure-caf`: Microsoft's Cloud
 * Adoption Framework. `google-blueprint`: Google's enterprise foundations blueprint.
 */
export type NamingPreset = "azure-caf" | "google-blueprint";

export interface NamingPolicy {
  presets: NamingPreset[];
  /** the team's own pattern, with `{abbr}`, `{workload}`, `{env}`, `{region}` and `{instance}`. */
  pattern: string | null;
  /** the environment names `{env}` accepts; empty accepts any word. */
  env: string[];
  /** a resource's `location` (or Google `region`) → the short code `{region}` must use for it. */
  regions: Record<string, string>;
  /** resource addresses the rules skip: exact, or a prefix ending in `*`. */
  exempt: string[];
}

export const PLACEHOLDERS = ["abbr", "workload", "env", "region", "instance"] as const;

const PRESETS: ReadonlySet<string> = new Set<NamingPreset>(["azure-caf", "google-blueprint"]);
const KEYS: ReadonlySet<string> = new Set(["preset", "pattern", "env", "regions", "exempt"]);
const WORD = /^[a-z0-9]+$/i;

export interface ParsedNamingPolicy {
  /** null when the block is absent or unusable: both rules stay off. */
  policy: NamingPolicy | null;
  warnings: string[];
}

function stringList(value: unknown, key: string, warnings: string[]): string[] {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim() !== "") out.push(item.trim());
    else warnings.push(`naming.${key}: ignoring ${JSON.stringify(item)}, expected a string`);
  }
  return out;
}

/** The first problem with a pattern, or null when it can be used. */
export function patternProblem(pattern: string): string | null {
  const known: ReadonlySet<string> = new Set(PLACEHOLDERS);
  for (const [, name] of pattern.matchAll(/\{([^}]*)\}/g)) {
    if (!known.has(name ?? "")) {
      return `unknown placeholder {${name}} (expected ${PLACEHOLDERS.map((p) => `{${p}}`).join(", ")})`;
    }
  }
  if (!/\{[a-z]+\}/.test(pattern)) return "it has no placeholder";
  return null;
}

/**
 * Parse the serialised block. Never throws: a block that cannot be read turns
 * both rules off and says why, and a bad field is dropped with a warning while
 * the rest of the block still applies.
 */
export function parseNamingPolicy(raw: string | undefined): ParsedNamingPolicy {
  if (raw === undefined || raw.trim() === "") return { policy: null, warnings: [] };
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    return { policy: null, warnings: [`naming: could not be read (${errorMessage(err)})`] };
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return { policy: null, warnings: ["naming: must be a mapping; the naming rules stay off"] };
  }
  const record = doc as Record<string, unknown>;
  const warnings: string[] = [];
  for (const key of Object.keys(record)) {
    if (!KEYS.has(key)) warnings.push(`naming: ignoring unrecognised key "${key}"`);
  }

  const presets: NamingPreset[] = [];
  for (const name of stringList(record.preset, "preset", warnings)) {
    const p = name.toLowerCase();
    if (!PRESETS.has(p)) {
      warnings.push(
        `naming.preset: unknown preset "${name}" (expected ${[...PRESETS].join(" or ")})`,
      );
    } else if (!presets.includes(p as NamingPreset)) presets.push(p as NamingPreset);
  }

  let pattern: string | null = null;
  if (typeof record.pattern === "string" && record.pattern.trim() !== "") {
    const problem = patternProblem(record.pattern.trim());
    if (problem === null) pattern = record.pattern.trim();
    else warnings.push(`naming.pattern: ignored, ${problem}`);
  } else if (record.pattern !== undefined && record.pattern !== null) {
    warnings.push("naming.pattern: ignored, expected a string");
  }

  const env = stringList(record.env, "env", warnings).filter((e) => {
    if (WORD.test(e)) return true;
    warnings.push(`naming.env: ignoring "${e}", expected letters and digits only`);
    return false;
  });

  // no prototype: a location such as `constructor` must not read an inherited value
  const regions: Record<string, string> = Object.create(null);
  if (record.regions !== undefined && record.regions !== null) {
    if (typeof record.regions !== "object" || Array.isArray(record.regions)) {
      warnings.push("naming.regions: ignored, expected a mapping of location to short code");
    } else {
      for (const [location, code] of Object.entries(record.regions)) {
        if (typeof code === "string" && WORD.test(code)) {
          regions[location.toLowerCase().replace(/\s+/g, "")] = code;
        } else {
          warnings.push(`naming.regions.${location}: ignored, expected letters and digits only`);
        }
      }
    }
  }

  return {
    policy: {
      presets,
      pattern,
      env,
      regions,
      exempt: stringList(record.exempt, "exempt", warnings),
    },
    warnings,
  };
}

/** True when an exempt entry covers this address. */
export function isExempt(policy: NamingPolicy, address: string): boolean {
  return policy.exempt.some((e) =>
    e.endsWith("*") ? address.startsWith(e.slice(0, -1)) : address === e,
  );
}

/** True when the policy says what the convention is, so `name-off-convention` can run. */
export function hasConvention(policy: NamingPolicy): boolean {
  return policy.presets.length > 0 || policy.pattern !== null;
}
