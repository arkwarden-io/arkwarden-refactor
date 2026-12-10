import { join, relative, resolve } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import arg from "arg";
import { parse as parseYaml } from "yaml";
import { classifyByPath } from "#app/mcp/terraform/iacLanguages";
import { loadSuppressionPolicy, type Suppression } from "#app/mcp/terraform/suppressions";
import { isTerraformFile } from "#app/mcp/terraform/types";
import {
  ARKWARDEN_CONFIG_FILENAMES,
  ARKWARDEN_CONFIG_KEYS,
  type ArkwardenConfigKey,
  type ArkwardenFileValues,
  parseArkwardenConfig,
  readConfigFile,
} from "#app/utils/config/arkwardenConfig";
import { normalizeExtends, resolvePresets } from "#app/utils/config/presets";

/**
 * `arkwarden-refactor explain <path>` — why this file is treated the way it is.
 *
 * THE QUESTION THIS ANSWERS. Every support conversation about a scan that
 * reported too much or too little ends in the same place: which layer decided
 * that? A value can come from a preset the repo extends, from the repo config
 * itself, or from the engine default, and a finding can be silenced by a policy
 * entry whose path glob nobody has re-read since it was written. All of it is
 * derivable from the repo, and none of it was previously printable.
 *
 * WHY A SEPARATE COMMAND AND NOT MORE LOG LINES. A run's log says what it did;
 * this says what it WOULD do, before spending a model call on finding out — and
 * it is the shape a person reaches for when a suppression has stopped working
 * and they need to know whether the rule id, the glob or the expiry is at
 * fault.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. It never runs a scanner, never calls a
 * model, and never reports a finding. It resolves configuration and nothing
 * else, so it is instant, offline, and safe to run against any tree.
 *
 * IT READS THE REPO'S OWN CONFIG, NOT THE BASE REF. On a pull request the run
 * sources gate keys from the base ref (see `baseRefConfig`); this command
 * always explains the checkout in front of you, and says so, because the
 * question being asked is about the file the user is looking at.
 */

/** where an effective value came from */
type ValueOrigin =
  | { kind: "file"; filename: string }
  | { kind: "preset"; preset: string }
  | { kind: "unset" };

type ResolvedKey = {
  key: ArkwardenConfigKey;
  value: string | undefined;
  origin: ValueOrigin;
};

type PathVerdict = {
  path: string;
  /** matched an `allowed_paths` glob — the run may write here */
  allowed: boolean | undefined;
  /** matched a `protected_paths` glob — the run may never write here */
  protected: boolean;
  /** a Terraform/OpenTofu source file the scanners parse */
  terraform: boolean;
  /** the IaC language the scanners would tag findings on this file with */
  language: string | undefined;
};

export type ExplainReport = {
  cwd: string;
  configFile: string | undefined;
  extends: string[];
  keys: ResolvedKey[];
  path: PathVerdict;
  suppressions: { entry: Suppression; expired: boolean }[];
  warnings: string[];
};

function readConfig(cwd: string): {
  filename: string;
  /** the MERGED values the run would use (file over preset over nothing) */
  values: ArkwardenFileValues;
  /** the keys the file itself sets — what makes provenance decidable */
  ownKeys: ReadonlySet<string>;
  extendsList: string[];
  warnings: string[];
} | null {
  for (const name of ARKWARDEN_CONFIG_FILENAMES) {
    let raw: string | null;
    try {
      raw = readConfigFile(join(cwd, name), name);
    } catch (err) {
      // a symlink, a non-regular or an oversized file: the run would stop on it, so say so
      return {
        filename: name,
        values: {},
        ownKeys: new Set(),
        extendsList: [],
        warnings: [errorMessage(err)],
      };
    }
    if (raw === null) continue;
    const format = name.endsWith(".json") ? "json" : "yaml";
    const { values, warnings } = parseArkwardenConfig(raw, format);
    // `parseArkwardenConfig` returns presets MERGED with the file's own keys,
    // which is right for running and useless for explaining: the whole question
    // is which layer set a value. Re-read the document's own top-level keys so
    // the two can be told apart. Same parser, so a file this one can read is
    // exactly a file the run can read.
    let ownKeys: ReadonlySet<string> = new Set();
    let extendsList: string[] = [];
    try {
      const doc = format === "json" ? JSON.parse(raw) : parseYaml(raw);
      if (doc && typeof doc === "object" && !Array.isArray(doc)) {
        const record = doc as Record<string, unknown>;
        ownKeys = new Set(Object.keys(record));
        extendsList = normalizeExtends(record.extends);
      }
    } catch {
      // a malformed document already produced a warning from the parser above
    }
    return { filename: name, values, ownKeys, extendsList, warnings };
  }
  return null;
}

function matchesAny(globs: string | undefined, path: string): boolean {
  if (!globs) return false;
  return isPathAllowed(
    path,
    globs
      .split(/[\n,]/)
      .map((g) => g.trim())
      .filter(Boolean),
  );
}

function suppressionMatchesPath(entry: Suppression, path: string): boolean {
  // an inline directive belongs to the file it was written in
  if (entry.file) return entry.file === path;
  // a policy entry with no paths applies repo-wide
  if (entry.paths.length === 0) return true;
  return isPathAllowed(path, entry.paths);
}

export function buildExplainReport(
  cwd: string,
  targetPath: string,
  now = new Date(),
): ExplainReport {
  // resolved then re-relativised, so `./env/main.tf` and `env/../env/main.tf`
  // reach the matchers as `env/main.tf` — the repo-relative form the run's
  // findings carry. A raw `./` prefix would silently miss an inline directive's
  // exact-file match and every glob that does not start with `**`.
  const rel = relative(cwd, resolve(cwd, targetPath)).replace(/\\/g, "/");
  const config = readConfig(cwd);
  const presets = resolvePresets(config?.extendsList ?? []);
  // the parser already folded the preset warnings into `config.warnings`
  const warnings = config?.warnings ?? [];

  const keys: ResolvedKey[] = ARKWARDEN_CONFIG_KEYS.map((key) => {
    const merged = config?.values[key];
    if (merged === undefined) return { key, value: undefined, origin: { kind: "unset" } };
    // A key the document names is the document's — UNLESS its value did not
    // survive validation. The parser warns and skips an unusable value, leaving
    // the preset's in place, so naming a key is not the same as setting one:
    // crediting the file there would misattribute the very value the warning is
    // about, in the one command whose whole job is provenance. Comparing
    // against the preset's value settles it. (File and preset agreeing on the
    // same value reads as the preset, which changes nothing a reader would act
    // on — both are true.)
    const presetValue = presets.values[key];
    if (config?.ownKeys.has(key) && merged !== presetValue) {
      return { key, value: merged, origin: { kind: "file", filename: config.filename } };
    }
    // otherwise a preset put it there: name the LAST one that sets it, which is
    // the one `resolvePresets` lets win.
    const winner = [...(config?.extendsList ?? [])]
      .reverse()
      .find((name) => resolvePresets([name]).values[key] !== undefined);
    return { key, value: merged, origin: { kind: "preset", preset: winner ?? "(preset)" } };
  });

  const effectiveValue = (key: ArkwardenConfigKey): string | undefined =>
    keys.find((k) => k.key === key)?.value;

  const allowedGlobs = effectiveValue("allowed_paths");
  const policy = loadSuppressionPolicy(cwd);
  // Same comparison the run applies: an entry waives THROUGH its expiry date
  // (UTC), so it is expired only once today's date is past it.
  const today = now.toISOString().slice(0, 10);
  const suppressions = policy.suppressions
    .filter((entry) => suppressionMatchesPath(entry, rel))
    .map((entry) => ({
      entry,
      expired: entry.expires ? entry.expires < today : false,
    }));

  return {
    cwd,
    configFile: config?.filename,
    extends: config?.extendsList ?? [],
    keys,
    path: {
      path: rel,
      // undefined when the repo sets no globs: the run then uses the engine
      // default, which this command does not restate (one source of truth).
      allowed: allowedGlobs === undefined ? undefined : matchesAny(allowedGlobs, rel),
      protected: matchesAny(effectiveValue("protected_paths"), rel),
      terraform: isTerraformFile(rel),
      // `needs-content` means the extension alone cannot decide (a `.yml` that
      // may be Kubernetes, Ansible or neither); reported as such rather than
      // guessed, and never by opening the file — this command reads no source.
      language: classifyByPath(rel) ?? undefined,
    },
    suppressions,
    warnings: [...warnings, ...policy.warnings],
  };
}

function originText(origin: ValueOrigin): string {
  if (origin.kind === "file") return origin.filename;
  if (origin.kind === "preset") return `extends: ${origin.preset}`;
  return "unset (Action default)";
}

/**
 * A repo-controlled string made safe for one line of terminal output. The
 * config, its preset names and every suppression field come from the tree
 * being explained, and a C0/C1 control (an ANSI escape, a carriage return) can
 * repaint or overwrite the lines around it — a waiver made to look expired, or
 * a warning erased. Newlines collapse to spaces so a value cannot start a line
 * of its own; a tab is harmless and kept.
 */
function printable(text: string): string {
  return (
    text
      .replace(/\r?\n/g, " ")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
      .replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, "")
  );
}

export function renderExplainReport(report: ExplainReport): string {
  const lines: string[] = [];
  lines.push(`path: ${printable(report.path.path)}`);
  lines.push(
    `config: ${report.configFile ?? "none found"}${
      report.extends.length > 0 ? ` (extends ${printable(report.extends.join(", "))})` : ""
    }`,
  );
  lines.push("");
  lines.push("resolved settings:");
  for (const k of report.keys) {
    const value = k.value === undefined ? "—" : printable(k.value.replace(/\n/g, ","));
    lines.push(`  ${k.key.padEnd(26)} ${value.padEnd(28)} ${printable(originText(k.origin))}`);
  }
  lines.push("");
  lines.push("this path:");
  lines.push(
    `  writable (allowed_paths)   ${
      report.path.allowed === undefined
        ? "— (repo sets none; Action default applies)"
        : report.path.allowed
    }`,
  );
  lines.push(`  protected_paths            ${report.path.protected}`);
  lines.push(`  terraform source           ${report.path.terraform}`);
  lines.push(`  iac language               ${report.path.language ?? "—"}`);
  lines.push("");
  if (report.suppressions.length === 0) {
    lines.push("suppressions matching this path: none");
  } else {
    lines.push(`suppressions matching this path (${report.suppressions.length}):`);
    for (const { entry, expired } of report.suppressions) {
      const where = entry.line
        ? `${entry.file}:${entry.line}`
        : entry.paths.join(", ") || "repo-wide";
      // a resource-scoped entry waives only the blocks it names, not the file
      const scope =
        entry.resources.length > 0 ? `${where}; resources: ${entry.resources.join(", ")}` : where;
      lines.push(
        `  ${printable(entry.rule).padEnd(30)} ${entry.source.padEnd(8)} ${printable(scope)}${
          entry.expires
            ? `  expires ${entry.expires}${expired ? " (EXPIRED — no longer waives)" : ""}`
            : ""
        }`,
      );
      if (entry.reason) lines.push(`      reason: ${printable(entry.reason)}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("warnings:");
    for (const w of report.warnings) lines.push(`  ${printable(w)}`);
  }
  lines.push("");
  lines.push(
    "note: this explains the checkout in front of you. On a pull request the run sources gate keys from the BASE ref.",
  );
  return lines.join("\n");
}

const USAGE = `usage: <prog> explain <path> [--cwd <dir>] [--format text|json]

Explain how this repository's configuration applies to one file: which layer
decided each setting, whether the path is writable or protected, and which
suppressions match it. Reads configuration only — no scanners, no model, no
network.

options:
  --cwd <dir>       repository root to resolve config from (default: cwd)
  --format <fmt>    text (default) or json
  -h, --help        show this help`;

export async function runExplainCli(params: {
  args: string[];
  prog: string;
  showHelp?: boolean;
}): Promise<void> {
  const parsed = arg(
    { "--cwd": String, "--format": String, "--help": Boolean, "-h": "--help" },
    { argv: params.args, permissive: false },
  );
  if (params.showHelp || parsed["--help"]) {
    console.log(USAGE.replace("<prog>", params.prog));
    return;
  }
  const target = parsed._[0];
  if (!target) {
    console.error("explain: a path is required\n");
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  const format = parsed["--format"] ?? "text";
  if (format !== "text" && format !== "json") {
    console.error(`explain: unknown --format "${format}" (expected text or json)`);
    process.exitCode = 2;
    return;
  }
  const report = buildExplainReport(parsed["--cwd"] ?? process.cwd(), target);
  console.log(format === "json" ? JSON.stringify(report, null, 2) : renderExplainReport(report));
}
