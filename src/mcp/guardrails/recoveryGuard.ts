/**
 * The settings a recovery depends on, and whether a change made one weaker: a shorter retention,
 * a backup or a protection turned off, a final snapshot skipped. A plan shows such a change as a
 * harmless in-place update and no scanner compares it with what was there, so nobody sees it until
 * a restore is needed.
 *
 * Only what the code says is judged. A value that becomes an expression, or one expression that
 * becomes another, is reported as changed: whether it is weaker depends on inputs this cannot read.
 */
import {
  normaliseExpression,
  ofModule,
  type ReadDir,
  settingsOfDir,
  splitOverrides,
} from "#app/mcp/guardrails/lifecycleGuard";
import { maskNonCode, parseBlocks, topLevelEntries } from "#app/scan/index";

/** how strongly a literal protects (days, or 0 and 1 for off and on), or the expression as written */
type Value = { strength: number } | { expr: string };
/** a value as written and, when it uses variables or locals of its directory, what they hold */
interface Written {
  raw: string;
  holds?: string;
}
/**
 * The settings one resource writes, by path (`settings.backup_configuration.enabled`). Each block
 * at its top level is there too, as `settings.`: an override file replaces such a block whole.
 */
export type RecoverySettings = ReadonlyMap<string, Written>;

interface Setting {
  /** `days`: more is stronger. `on` and `off`: which of the two protects. */
  kind: "days" | "on" | "off";
  /** the strength the provider gives it when nothing is written */
  unset: number | ((type: string) => number);
}

const SETTINGS: ReadonlyMap<string, Setting> = new Map<string, Setting>([
  // RDS keeps none on an instance and one day on a cluster
  ["backup_retention_period", { kind: "days", unset: (t) => (t.includes("cluster") ? 1 : 0) }],
  ["automated_snapshot_retention_period", { kind: "days", unset: 1 }],
  ["snapshot_retention_limit", { kind: "days", unset: 0 }],
  ["recovery_window_in_days", { kind: "days", unset: 30 }],
  ["backup_retention_days", { kind: "days", unset: 7 }],
  ["soft_delete_retention_days", { kind: "days", unset: 90 }],
  ["short_term_retention_policy.retention_days", { kind: "days", unset: 7 }],
  ["blob_properties.delete_retention_policy.days", { kind: "days", unset: 0 }],
  ["blob_properties.container_delete_retention_policy.days", { kind: "days", unset: 0 }],
  [
    "settings.backup_configuration.backup_retention_settings.retained_backups",
    { kind: "days", unset: 7 },
  ],
  ["skip_final_snapshot", { kind: "off", unset: 1 }],
  ["delete_automated_backups", { kind: "off", unset: 0 }],
  ["deletion_protection", { kind: "on", unset: (t) => (t.startsWith("google_") ? 1 : 0) }],
  ["deletion_protection_enabled", { kind: "on", unset: 0 }],
  ["purge_protection_enabled", { kind: "on", unset: 0 }],
  ["geo_redundant_backup_enabled", { kind: "on", unset: 0 }],
  ["multi_az", { kind: "on", unset: 0 }],
  ["multi_az_enabled", { kind: "on", unset: 0 }],
  ["point_in_time_recovery_enablement", { kind: "on", unset: 0 }],
  ["point_in_time_recovery.enabled", { kind: "on", unset: 0 }],
  ["versioning.enabled", { kind: "on", unset: 0 }],
  ["versioning_configuration.status", { kind: "on", unset: 0 }],
  ["blob_properties.versioning_enabled", { kind: "on", unset: 0 }],
  ["settings.backup_configuration.enabled", { kind: "on", unset: 0 }],
  ["settings.backup_configuration.point_in_time_recovery_enabled", { kind: "on", unset: 0 }],
  ["settings.backup_configuration.binary_log_enabled", { kind: "on", unset: 0 }],
]);

const ON = new Set(["true", "enabled", "point_in_time_recovery_enabled"]);
const OFF = new Set(["false", "disabled", "suspended", "point_in_time_recovery_disabled"]);

function read(setting: Setting, type: string, raw: string | undefined): Value {
  if (raw === undefined) {
    return { strength: typeof setting.unset === "number" ? setting.unset : setting.unset(type) };
  }
  const bare = raw.replace(/^"([^"$%]*)"$/, "$1").toLowerCase();
  if (setting.kind === "days") {
    return /^\d+$/.test(bare) ? { strength: Number(bare) } : { expr: raw };
  }
  if (!ON.has(bare) && !OFF.has(bare)) return { expr: raw };
  return { strength: ON.has(bare) === (setting.kind === "on") ? 1 : 0 };
}

/** the recovery settings a resource body writes, nested blocks included */
function recoverySettingsOf(body: string): RecoverySettings {
  const found = new Map<string, Written>();
  const walk = (text: string, prefix: string) => {
    for (const entry of topLevelEntries(text)) {
      if (entry.value === null) continue;
      const path = `${prefix}${entry.name}`;
      if (entry.kind === "block") {
        if (prefix === "") found.set(`${path}.`, { raw: "" });
        walk(entry.value, `${path}.`);
      } else if (SETTINGS.has(path)) {
        found.set(path, { raw: normaliseExpression(entry.value) });
      }
    }
  };
  walk(maskNonCode(body), "");
  return found;
}

/** As Terraform merges an override: an argument replaces its namesake, a block every block of its type. */
function mergeRecovery(base: RecoverySettings, over: RecoverySettings): RecoverySettings {
  const kept = [...base].filter(([path]) => {
    const block = /^[^.]+\./.exec(path)?.[0];
    return block === undefined || !over.has(block);
  });
  return new Map([...kept, ...over]);
}

/** what each variable's default and each local of a directory says, as `var.x` and `local.x` */
function definitionsOf(files: readonly { path: string; hcl: string }[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const f of splitOverrides(files).flat()) {
    for (const block of parseBlocks(f.hcl, ["variable", "locals"])) {
      const name = block.labels[0];
      for (const entry of topLevelEntries(maskNonCode(block.body))) {
        if (entry.value === null || entry.kind === "block") continue;
        if (name === undefined) found.set(`local.${entry.name}`, normaliseExpression(entry.value));
        else if (entry.name === "default") {
          found.set(`var.${name}`, normaliseExpression(entry.value));
        }
      }
    }
  }
  return found;
}

const REFERENCE = /\b(?:var|local)\.[A-Za-z_][\w-]*/g;

/**
 * What an expression comes to: the literal at the end when it is one reference (`local.a` to
 * `var.b` to `7`), or else every definition it uses, so that a change in any of them shows.
 * Undefined when nothing it names is defined here.
 */
function heldBy(raw: string, definitions: ReadonlyMap<string, string>): string | undefined {
  const used = new Map<string, string>();
  let end = raw;
  const follow = (expr: string, whole: boolean) => {
    for (const [name] of expr.matchAll(REFERENCE)) {
      const says = definitions.get(name);
      if (says === undefined || used.has(name)) continue;
      used.set(name, says);
      const only = whole && expr.replace(/^"\$\{(.*)\}"$/, "$1").trim() === name;
      if (only) end = says;
      follow(says, only);
    }
  };
  follow(raw, true);
  if (used.size === 0) return undefined;
  if (end !== raw && !end.match(REFERENCE)) return end;
  return `${raw} where ${[...used].map(([name, says]) => `${name} = ${says}`).join(", ")}`;
}

/** the recovery settings of every resource a directory declares, override files merged in */
export function recoveryOfDir(
  files: readonly { path: string; hcl: string }[],
): Map<string, RecoverySettings> {
  const none: RecoverySettings = new Map();
  const settings = settingsOfDir(files, recoverySettingsOf, none, mergeRecovery);
  const definitions = definitionsOf(files);
  for (const [address, written] of settings) {
    const resolved = [...written].map(([path, { raw }]): [string, Written] => {
      const holds = heldBy(raw, definitions);
      return [path, holds === undefined ? { raw } : { raw, holds }];
    });
    settings.set(address, new Map(resolved));
  }
  return settings;
}

/** {@link recoveryOfDir}, for a module and the local modules it calls, addressed from inside it */
export function recoveryOfModule(read: ReadDir, dir: string): Map<string, RecoverySettings> {
  return ofModule(recoveryOfDir, read, dir);
}

/** whether a resource writes any recovery setting, so that losing sight of it matters */
export function hasRecovery(settings: RecoverySettings): boolean {
  return [...settings.keys()].some((path) => SETTINGS.has(path));
}

/** what got weaker, or can no longer be told, between two versions of one resource; in words */
export function recoveryWeakened(
  address: string,
  was: RecoverySettings,
  now: RecoverySettings,
): string[] {
  const type = address.split(".")[0] ?? "";
  const said: string[] = [];
  for (const [path, setting] of SETTINGS) {
    const [wroteWas, wroteNow] = [was.get(path), now.get(path)];
    // the same variable or local on both sides: what it holds is what can have changed
    const same = wroteWas?.raw === wroteNow?.raw;
    if (same && wroteWas?.holds === wroteNow?.holds) continue;
    const rawWas = same ? wroteWas?.holds : wroteWas?.raw;
    const rawNow = same ? wroteNow?.holds : wroteNow?.raw;
    // a variable that had no default, or lost it, takes its value from elsewhere
    if (same && (rawWas === undefined || rawNow === undefined)) {
      said.push(`${path}: the default of ${wroteNow?.raw} changed, which cannot be compared`);
      continue;
    }
    const through = same ? ` (through ${wroteNow?.raw})` : "";
    const before = read(setting, type, rawWas);
    const after = read(setting, type, rawNow);
    const change = `${path}: ${rawWas ?? "not set"} is now ${rawNow ?? "not set"}${through}`;
    if ("strength" in before && "strength" in after) {
      if (after.strength < before.strength) said.push(change);
      // nothing was protected, so no expression can protect less
    } else if (!("strength" in before) || before.strength > 0) {
      said.push(`${change}, which cannot be compared`);
    }
  }
  return said;
}
