/**
 * The settings a recovery depends on, and whether a change made one weaker: a shorter retention,
 * a backup or a protection turned off, a final snapshot skipped. A plan shows such a change as a
 * harmless in-place update and no scanner compares it with what was there, so nobody sees it until
 * a restore is needed.
 *
 * Only what the code says is judged. A value that becomes an expression, or one expression that
 * becomes another, is reported as changed: whether it is weaker depends on inputs this cannot read.
 */
import { normaliseExpression, settingsOfDir } from "#app/mcp/guardrails/lifecycleGuard";
import { maskNonCode, topLevelEntries } from "#app/scan/index";

/** how strongly a literal protects (days, or 0 and 1 for off and on), or the expression as written */
type Value = { strength: number } | { expr: string };
/** the settings one resource writes, by path (`settings.backup_configuration.enabled`) */
export type RecoverySettings = ReadonlyMap<string, string>;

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
  const found = new Map<string, string>();
  const walk = (text: string, prefix: string) => {
    for (const entry of topLevelEntries(text)) {
      if (entry.value === null) continue;
      const path = `${prefix}${entry.name}`;
      if (entry.kind === "block") walk(entry.value, `${path}.`);
      else if (SETTINGS.has(path)) found.set(path, normaliseExpression(entry.value));
    }
  };
  walk(maskNonCode(body), "");
  return found;
}

/** the recovery settings of every resource a directory declares, override files merged in */
export function recoveryOfDir(
  files: readonly { path: string; hcl: string }[],
): Map<string, RecoverySettings> {
  const none: RecoverySettings = new Map();
  return settingsOfDir(
    files,
    recoverySettingsOf,
    none,
    (base, over) => new Map([...base, ...over]),
  );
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
    const [rawWas, rawNow] = [was.get(path), now.get(path)];
    if (rawWas === rawNow) continue;
    const before = read(setting, type, rawWas);
    const after = read(setting, type, rawNow);
    const change = `${path}: ${rawWas ?? "not set"} is now ${rawNow ?? "not set"}`;
    if ("strength" in before && "strength" in after) {
      if (after.strength < before.strength) said.push(change);
      // nothing was protected, so no expression can protect less
    } else if (!("strength" in before) || before.strength > 0) {
      said.push(`${change}, which cannot be compared`);
    }
  }
  return said;
}
