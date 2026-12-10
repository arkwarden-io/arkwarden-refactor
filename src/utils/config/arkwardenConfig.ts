/**
 * Repo-committed `.arkwarden.yml` / `.arkwarden.json` config (the follow-up
 * to the unified `tools_enabled` input). A thin layer that sits **under** the
 * action inputs: an
 * explicit workflow input always wins; the file only fills the gaps. It versions
 * the toolchain + scoping policy *with the code* (and doubles as the auditable
 * record of which non-permissive tools the repo owner opted into), so the
 * workflow file can stay minimal and the policy lives next to the Terraform.
 *
 * Scope is deliberate — only repo-level **policy** knobs live here. Each maps
 * 1:1 to the matching action input and flows through the SAME parser, so the file
 * and the input validate identically. Secrets (`module_fetch_token`) and
 * per-run/workflow knobs (`mode`, `max_prs`, `base_branch`, `allow_replace`) are
 * intentionally NOT read from the file: a committed file is the wrong place for a
 * credential, and the run's shape belongs to the workflow that dispatches it.
 *
 * Trust boundary: `.arkwarden.yml` is controlled by whoever can push to the repo
 * — the same surface as the Terraform being remediated. It can only RELAX within
 * the licence gate's structure (naming a non-permissive tool is the repo owner's
 * licence acknowledgement, exactly as on the input) and it can never disable the
 * required substrate. A workflow author who needs to *enforce* a policy sets the
 * action input, which wins over the file.
 *
 * Fail closed: a missing file is silent, but a file that is there and cannot be
 * trusted — malformed YAML, a non-mapping document, an unknown (misspelt) key, a
 * value of the wrong shape, an unknown preset, a symlink, a non-regular file or an
 * oversized one — stops the run with an error naming the file. A gate setting that
 * silently fell back to its default would report a pass for a gate that is off.
 * (`parseArkwardenConfig` itself stays pure and returns the problems as `warnings`
 * for callers that only describe, such as `explain`.)
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { CONFIG_FILE, CONFIG_FILE_JSON, CONFIG_FILE_YAML } from "#app/brand";
import { log } from "#app/utils/cli";
import { normalizeExtends, resolvePresets } from "#app/utils/config/presets";

/** filenames checked, in order; the first that exists wins. `.arkwarden.json` is
 * listed first so the JSON form takes precedence if a repo (mis)commits both. */
export const ARKWARDEN_CONFIG_FILENAMES = [
  CONFIG_FILE_JSON,
  CONFIG_FILE,
  CONFIG_FILE_YAML,
] as const;

/** the repo-level keys `.arkwarden.yml` may set. Each is the snake_case name of
 * the matching action input, so the file value can be fed straight through the
 * input's own parser in `resolvePayload`. The two `shell_network*` keys are the
 * exception: they have no action input and are parsed by `shellNetworkPolicy.ts`, which also
 * refuses a withheld host (`github.com`, `pypi.org`) there: that opt-in is the
 * `shell_network_restore` input only. */
export const ARKWARDEN_CONFIG_KEYS = [
  "tools_enabled",
  "protected_paths",
  "allowed_paths",
  "scan_scope",
  "iac_languages",
  "language",
  "severity_threshold",
  "grouping",
  "autonomy_threshold",
  "module_catalogue",
  "repeated_literal_threshold",
  "identifier_style",
  // the `naming:` block, carried as JSON text and parsed by `namingPolicy.ts`;
  // file-only, like the `shell_network*` keys
  "naming",
  "required_controls",
  "block_on_inconclusive",
  "var_files",
  "review_comment_limit",
  "shell_network_allow",
  "shell_network",
] as const;

export type ArkwardenConfigKey = (typeof ARKWARDEN_CONFIG_KEYS)[number];

/** normalized string values (lists newline-joined), keyed by input name. */
export type ArkwardenFileValues = Partial<Record<ArkwardenConfigKey, string>>;

export interface ParsedArkwardenConfig {
  values: ArkwardenFileValues;
  /** non-fatal problems (malformed value, unknown key) for the caller to log. */
  warnings: string[];
}

const KEY_SET: ReadonlySet<string> = new Set(ARKWARDEN_CONFIG_KEYS);
// Keys parsed by a dedicated path, not the scalar value pipeline: `suppressions`
// (the suppression-policy block) and `extends` (shareable presets).
const STRUCTURED_KEYS: ReadonlySet<string> = new Set(["suppressions", "extends"]);

/**
 * Normalize a YAML value to the string shape the action-input parsers expect:
 * a scalar → its trimmed string; a list → newline-joined (the tool-selection,
 * glob, and module-catalogue parsers all split on newlines *or* commas). Returns
 * null for an unusable value (a mapping, an empty/blank string, null) so the
 * caller can warn and skip it.
 */
function normalizeValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const items = value
      .filter((v) => v !== null && v !== undefined && typeof v !== "object")
      .map((v) => String(v).trim())
      .filter(Boolean);
    return items.length > 0 ? items.join("\n") : null;
  }
  return null; // a nested mapping isn't a valid value for any of these keys.
}

/** A mapping value (the `naming:` block) as JSON text; null for anything else. */
function normalizeMapping(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return JSON.stringify(value);
}

/**
 * Parse raw `.arkwarden.yml`/`.arkwarden.json` text into normalized string values
 * + warnings. Pure — no I/O, no logging — so the parsing/validation is
 * unit-testable. `format` selects the syntax (and shapes the warning wording);
 * everything after the document is parsed is identical, since JSON and YAML both
 * yield a plain object here.
 */
export function parseArkwardenConfig(
  raw: string,
  format: "yaml" | "json" = "yaml",
): ParsedArkwardenConfig {
  const label = format === "json" ? CONFIG_FILE_JSON : CONFIG_FILE;
  let doc: unknown;
  if (format === "json") {
    // An empty/whitespace-only file is a valid no-op; JSON.parse would throw on it.
    if (raw.trim() === "") return { values: {}, warnings: [] };
    try {
      doc = JSON.parse(raw);
    } catch {
      // the parser's message quotes the offending source text, which must not reach the log
      return { values: {}, warnings: [`${label} is not valid JSON — ignored`] };
    }
  } else {
    try {
      doc = parseYaml(raw);
    } catch (err) {
      // the parser's message quotes the offending source text, which must not reach the log:
      // name the error code and line only
      const code = (err as { code?: unknown }).code;
      const line = (err as { linePos?: [{ line?: unknown }] }).linePos?.[0]?.line;
      const where = [
        typeof code === "string" ? code : undefined,
        typeof line === "number" ? `line ${line}` : undefined,
      ].filter(Boolean);
      return {
        values: {},
        warnings: [
          `${label} is not valid YAML — ignored${where.length > 0 ? ` (${where.join(", ")})` : ""}`,
        ],
      };
    }
  }
  // an empty file / only comments parses to null|undefined — a valid no-op.
  if (doc === null || doc === undefined) return { values: {}, warnings: [] };
  if (typeof doc !== "object" || Array.isArray(doc)) {
    const shape = format === "json" ? "JSON object" : "YAML mapping (key: value)";
    return { values: {}, warnings: [`${label} must be a ${shape} — ignored`] };
  }

  const record = doc as Record<string, unknown>;
  const warnings: string[] = [];

  // Resolve `extends` presets FIRST so the file's own keys (handled below) can
  // override them. Precedence: file key > later preset > earlier preset.
  const presets = resolvePresets(normalizeExtends(record.extends));
  warnings.push(...presets.warnings);
  const values: ArkwardenFileValues = { ...presets.values };

  for (const [key, value] of Object.entries(record)) {
    if (STRUCTURED_KEYS.has(key)) continue;
    if (!KEY_SET.has(key)) {
      warnings.push(`${label}: ignoring unrecognised key "${key}"`);
      continue;
    }
    const normalized = key === "naming" ? normalizeMapping(value) : normalizeValue(value);
    if (normalized === null) {
      const expected = key === "naming" ? "a mapping" : "a string or a list of strings";
      warnings.push(`${label}: ignoring "${key}" — expected ${expected}`);
      continue;
    }
    values[key as ArkwardenConfigKey] = normalized;
  }
  return { values, warnings };
}

/** The most a config file may weigh; real ones are a few hundred bytes. */
const MAX_CONFIG_BYTES = 256 * 1024;

/**
 * Read one config file from a tree that may be a pull request's own: never through a
 * symlink (`.arkwarden.yml -> /dev/zero` would block the read forever), only a regular
 * file, and no larger than {@link MAX_CONFIG_BYTES}. Null when there is no such file;
 * throws, naming the file and never quoting it, when there is one that cannot be used.
 */
export function readConfigFile(path: string, name: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "ELOOP") {
      throw new Error(`${name} is a symbolic link: the config must be a regular file in the repo`);
    }
    throw new Error(`${name} could not be read (${code ?? "unknown error"})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${name} is not a regular file`);
    if (stat.size > MAX_CONFIG_BYTES) {
      throw new Error(`${name} is larger than ${MAX_CONFIG_BYTES} bytes`);
    }
    return readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Read + parse the repo's `.arkwarden.yml` (first of the supported filenames
 * found under `cwd`). Returns the normalized values. A missing file resolves to
 * `{}` silently — the common, valid case. A file that is there but unusable
 * (see the header) throws: the run stops instead of judging with defaults.
 */
export function loadArkwardenConfig(cwd: string | undefined): ArkwardenFileValues {
  const root = cwd ?? process.cwd();
  for (const name of ARKWARDEN_CONFIG_FILENAMES) {
    const raw = readConfigFile(join(root, name), name);
    if (raw === null) continue; // not this filename — try the next, or fall through to {}.
    const { values, warnings } = parseArkwardenConfig(
      raw,
      name.endsWith(".json") ? "json" : "yaml",
    );
    if (warnings.length > 0) throw invalidConfigError(name, warnings);
    if (Object.keys(values).length > 0) {
      log.info(`» loaded ${name} (${Object.keys(values).join(", ")})`);
    }
    return values;
  }
  return {};
}

/** The error for a config whose parse produced problems: the run must not continue on defaults. */
export function invalidConfigError(name: string, warnings: readonly string[]): Error {
  return new Error(
    `${name} is invalid, so the run stops instead of falling back to defaults that would switch ` +
      `gate settings off: ${warnings.join("; ")}`,
  );
}
