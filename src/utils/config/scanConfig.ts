/**
 * The scan settings: which scanners run, where they may connect, what the
 * scan reads and what fails the gate. Parsed from the action inputs with
 * `.arkwarden.yml` as the fallback where the key may come from the file (the
 * input always wins), and composed into the run's payload by [[payload]].
 *
 * Nothing here reads the agent's settings (prompts, modes, push and shell
 * permissions, the web fetch), so the scanner code reads its configuration
 * from this module alone.
 *
 * Settings the scan derives rather than reads (whether the tree is trusted,
 * the committed baseline, the suppression review) have no input here: they
 * come from the trigger and the gate's base ref at scan time.
 */

import type { IdentifierStyle } from "#app/mcp/terraform/identifierStyle";
import { type NamingPolicy, parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { parseToolsNetwork, type ToolsNetworkDirective } from "#app/mcp/terraform/scannerEgress";
import { SEVERITIES } from "#app/mcp/terraform/severities";
import { parseVarFileMappings, type VarFileMapping } from "#app/mcp/terraform/treeLayout";
import { log } from "#app/utils/cli";
import type { ArkwardenFileValues } from "#app/utils/config/arkwardenConfig";
import { parseBooleanInput, parseEnumInput, parseGlobList } from "#app/utils/config/inputParsers";
import { parseToolSelection, type ToolDirective } from "#app/utils/config/toolSelection";

/** The action inputs the scan settings are read from (unset or empty is `undefined`). */
export interface ScanInputs {
  scan_scope?: string | undefined;
  iac_languages?: string | undefined;
  severity_threshold?: string | undefined;
  repeated_literal_threshold?: string | undefined;
  identifier_style?: string | undefined;
  var_files?: string | undefined;
  required_controls?: string | undefined;
  block_on_inconclusive?: string | undefined;
  gitleaks?: string | undefined;
  terratest?: string | undefined;
  terraform_mcp?: string | undefined;
  opentofu_mcp?: string | undefined;
  tools_enabled?: string | undefined;
  tools_network?: string | undefined;
}

/** The `.arkwarden.yml` keys a scan setting falls back to when its input is unset. */
export type ScanFileValues = Pick<
  ArkwardenFileValues,
  | "scan_scope"
  | "iac_languages"
  | "severity_threshold"
  | "repeated_literal_threshold"
  | "identifier_style"
  | "naming"
  | "var_files"
  | "required_controls"
  | "block_on_inconclusive"
  | "tools_enabled"
>;

export interface ScanConfigOptions {
  /** The org's mandatory control ids, unioned with the local `required_controls`. */
  orgRequiredControls?: readonly string[];
  /**
   * Whether the gate settings could not be read from a reviewed state (the base
   * ref). Asked only when the `block_on_inconclusive` input is unset; when true,
   * the gate blocks on an inconclusive result instead of reading the file.
   */
  gateConfigUnreadable?: () => boolean;
}

/**
 * The scan settings. Defaults are applied at the consumer, not here, so
 * "unset" stays distinguishable from an explicit value.
 */
export interface ScanConfig {
  /** `diff` scans the changed files only; undefined → `full`. */
  scanScope: "diff" | "full" | undefined;
  /** Raw `auto` | `terraform` | comma list, resolved against the tree at scan time; undefined → `auto`. */
  iacLanguages: string | undefined;
  /** The lowest severity that fails the gate; undefined → `low`. */
  severityThreshold: string | undefined;
  /** How many copies of a string literal in one directory make it a `local`. */
  repeatedLiteralThreshold: number | undefined;
  /** The opt-in naming rule for resource, data and module labels. */
  identifierStyle: IdentifierStyle;
  /** The `naming:` block (file only); null leaves the cloud-name rules off. */
  naming: NamingPolicy | null;
  /** `-var-file` files and the root each belongs to. */
  varFiles: VarFileMapping[] | undefined;
  /** Controls that must have no open finding: the local list unioned with the org's. */
  requiredControls: string[] | undefined;
  /** Fail the step when a gate is inconclusive and none failed. */
  blockOnInconclusive: boolean;
  /** The dedicated tool-selection opt-ins that pre-date `tools_enabled`. */
  gitleaks: boolean;
  terratest: boolean;
  terraformMcp: boolean;
  opentofuMcp: boolean;
  /** The `tools_enabled` allow/deny list, combined with the opt-ins and the licence gate by `resolveToolSelection`. */
  toolsEnabled: ToolDirective | undefined;
  /** Per-scanner egress policy; unset is the default allow-list, not "open". */
  toolsNetwork: ToolsNetworkDirective;
}

/** parse scan_scope; "diff" or "full" (default). Anything else fails the run. */
function parseScanScope(raw: string | undefined): "diff" | "full" | undefined {
  return parseEnumInput("scan_scope", raw, ["diff", "full"] as const);
}

const SEVERITY_VALUES: ReadonlySet<string> = new Set(SEVERITIES);

/** A severity threshold input; a value that is not a severity fails the run. */
export function parseSeverityThreshold(name: string, raw: string | undefined): string | undefined {
  return parseEnumInput(name, raw, SEVERITY_VALUES);
}

/**
 * The `repeated_literal_threshold` input as a whole number of at least 2. Unset is the
 * rule's own default; anything unusable — non-numeric, negative, fractional, or below 2
 * (a threshold of 1 makes every string in the repo a finding, which is not a setting
 * anyone means) — fails the run instead of being replaced by the default unannounced.
 */
function parseRepeatThreshold(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 2) {
    throw new Error(
      `invalid repeated_literal_threshold: "${text}" is not a whole number of at least 2. Fix or remove the input — ` +
        "a value that cannot be read would otherwise be dropped and the default applied without notice.",
    );
  }
  return n;
}

/**
 * The `identifier_style` setting: `snake_case` turns the opt-in
 * `identifier-style` rule on, and unset or `off` leaves it off. An unknown
 * value leaves it off and says so, rather than failing the run over a style knob.
 */
function parseIdentifierStyle(raw: string | undefined): IdentifierStyle {
  const v = raw?.trim().toLowerCase();
  if (!v || v === "off") return "off";
  if (v === "snake_case") return "snake_case";
  log.warning(
    `identifier_style: unknown value "${raw}" (expected snake_case or off); the rule stays off`,
  );
  return "off";
}

/**
 * The `naming:` block, from the file only (it has no action input). A block that
 * cannot be read leaves the cloud-name rules off and says why.
 */
function parseNaming(raw: string | undefined): NamingPolicy | null {
  const { policy, warnings } = parseNamingPolicy(raw);
  for (const w of warnings) log.warning(`» ${w}`);
  return policy;
}

/** The `var_files` setting as mappings; a malformed entry is reported and left out. */
function parseVarFiles(raw: string | undefined): VarFileMapping[] | undefined {
  const { mappings, invalid } = parseVarFileMappings(raw);
  for (const entry of invalid) {
    log.warning(`» var_files: "${entry}" is not root=file — ignored`);
  }
  return mappings.length > 0 ? mappings : undefined;
}

/** Union the locally-configured required controls (action input / `.arkwarden.yml`)
 *  with the org's Cloud "required controls" policy (delivered over run-context).
 *  Either source can mandate a control; both are the org's own settings. Undefined
 *  when both are empty, to preserve the "no policy" shape the gate treats as a no-op. */
function mergeRequiredControls(
  local: string[] | undefined,
  org: readonly string[],
): string[] | undefined {
  const merged = [...new Set([...(local ?? []), ...org])];
  return merged.length ? merged : undefined;
}

/**
 * Resolve the scan settings: each input wins over its `.arkwarden.yml` key. A
 * value that cannot be read fails the run (a gate setting must not be dropped
 * without notice) or, for a style knob, is reported and left at its default.
 *
 * `tools_network` is input-only: a security posture belongs to the workflow
 * that dispatches the run, not to a file the scanned ref can edit. So are the
 * dedicated tool opt-ins.
 */
export function resolveScanConfig(
  inputs: ScanInputs,
  file: ScanFileValues,
  options: ScanConfigOptions = {},
): ScanConfig {
  return {
    scanScope: parseScanScope(inputs.scan_scope ?? file.scan_scope),
    iacLanguages: (inputs.iac_languages ?? file.iac_languages)?.trim() || undefined,
    severityThreshold: parseSeverityThreshold(
      "severity_threshold",
      inputs.severity_threshold ?? file.severity_threshold,
    ),
    repeatedLiteralThreshold: parseRepeatThreshold(
      inputs.repeated_literal_threshold ?? file.repeated_literal_threshold,
    ),
    identifierStyle: parseIdentifierStyle(inputs.identifier_style ?? file.identifier_style),
    naming: parseNaming(file.naming),
    varFiles: parseVarFiles(inputs.var_files ?? file.var_files),
    requiredControls: mergeRequiredControls(
      parseGlobList(inputs.required_controls ?? file.required_controls),
      options.orgRequiredControls ?? [],
    ),
    blockOnInconclusive: parseBooleanInput(
      "block_on_inconclusive",
      inputs.block_on_inconclusive ??
        // gate settings that could not be read from a reviewed state are the defaults, which
        // are looser than the repo's own: block unless the workflow said otherwise.
        (options.gateConfigUnreadable?.() ? "true" : file.block_on_inconclusive),
    ),
    gitleaks: parseBooleanInput("gitleaks", inputs.gitleaks),
    terratest: parseBooleanInput("terratest", inputs.terratest),
    terraformMcp: parseBooleanInput("terraform_mcp", inputs.terraform_mcp),
    opentofuMcp: parseBooleanInput("opentofu_mcp", inputs.opentofu_mcp),
    toolsEnabled: parseToolSelection(inputs.tools_enabled ?? file.tools_enabled),
    toolsNetwork: parseToolsNetwork(inputs.tools_network),
  };
}
