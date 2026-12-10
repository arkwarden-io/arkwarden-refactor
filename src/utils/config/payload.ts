import { isAbsolute, resolve } from "node:path";
import * as core from "@actions/core";
import { inspectRunCostQuota } from "@arkwarden/models/costQuota";
import { inspectRunTokenQuota } from "@arkwarden/models/tokenQuota";
import { validateGlob } from "@arkwarden/sandbox/glob";
import { type } from "arktype";
import { resolveWebFetchAllow, webFetchIsOpen } from "#app/agents/webFetchPolicy";
import { PRODUCT_SLUG } from "#app/brand";
import type { AuthorPermission, PayloadEvent, ShellPermission } from "#app/external";
import { resolveShellNetwork, type ShellNetworkPolicy } from "#app/mcp/shellNetworkPolicy";
import type { IdentifierStyle } from "#app/mcp/terraform/identifierStyle";
import { type NamingPolicy, parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import {
  DEFAULT_MIN_RELEASE_AGE_DAYS,
  DEFAULT_RELEASE_POLICY,
  type ReleasePolicy,
} from "#app/mcp/terraform/releaseHold";
import { parseToolsNetwork } from "#app/mcp/terraform/scannerEgress";
import { SEVERITIES } from "#app/mcp/terraform/severities";
import { parseVarFileMappings, type VarFileMapping } from "#app/mcp/terraform/treeLayout";
import { log } from "#app/utils/cli";
import type { RepoSettings } from "#app/utils/cloud/runContext";
import { loadArkwardenConfig } from "#app/utils/config/arkwardenConfig";
import {
  applyBaseRefConfigPolicy,
  checkedOutRefIsDefaultBranch,
  unreadableGateConfigReason,
} from "#app/utils/config/baseRefConfig";
import { gateBase } from "#app/utils/config/gateBaseRef";
import {
  isOutsiderSteerableEvent,
  triggererBelowWriteReason,
} from "#app/utils/config/triggerTrust";
import { validateCompatibility } from "#app/utils/config/versioning";
import { readPrCommentEvent } from "#app/utils/github/prCommentEvent";
import { readPullRequestEvent } from "#app/utils/github/pullRequestEvent";
import { parseRemediationCommand } from "#app/utils/github/remediationCommand";
import { readTriggerText } from "#app/utils/github/triggerEvent";
import {
  IMPORT_HANDOFF_EVENT,
  IMPORT_HANDOFF_LABEL,
  importHandoffBase,
  importHandoffMode,
  parseImportHandoff,
  withImportHandoffDirective,
} from "#app/utils/importHandoff";
import {
  parseMode,
  resolveEffectivePrompt,
  VETTED_MODE_PROMPTS,
} from "#app/utils/prompt/modePrompts";
import {
  parseConcernIds,
  parseLanguage,
  parseRefactorSource,
  withCommandScope,
  withConcernFocus,
  withLanguageDirective,
  withRefactorSource,
} from "#app/utils/prompt/promptDirectives";
import { parseToolSelection } from "#app/utils/prompt/toolSelection";
import packageJson from "#package.json" with { type: "json" };

// E12 split: the vetted mode standards and the engine-owned prompt directives
// were extracted to their own modules (`modePrompts.ts`, `promptDirectives.ts`)
// and are re-exported here VERBATIM, so `#app/utils/config/payload` remains the one
// import path every consumer and test already uses.
export {
  parseMode,
  resolveEffectivePrompt,
  VETTED_MODE_PROMPTS,
} from "#app/utils/prompt/modePrompts";
export {
  parseConcernIds,
  parseLanguage,
  parseRefactorSource,
  type UserFacingLanguage,
  withConcernFocus,
  withLanguageDirective,
  withRefactorSource,
} from "#app/utils/prompt/promptDirectives";

import { liveEnv, runnerEnv } from "#app/utils/processEnv";

// tool permission enum types for inputs
const ShellPermissionInput = type.enumerated("disabled", "restricted", "enabled");
const PushPermissionInput = type.enumerated("disabled", "restricted", "enabled");

// schema for JSON payload passed via prompt (internal dispatch invocation)
// note: permissions are intentionally NOT included here to prevent injection attacks
// permissions are derived from event.authorPermission instead
export const JsonPayload = type({
  "~arkwarden": "true",
  version: "string",
  "model?": "string | undefined",
  prompt: "string",
  "triggerer?": "string | undefined",

  "eventInstructions?": "string",
  "previousRunsNote?": "string",
  "event?": "object",
  "timeout?": "string | undefined",
  "progressComment?": type({
    id: "string",
    type: "'issue' | 'review'",
  }).or("undefined"),
  "generateSummary?": "boolean | undefined",
});

// permission levels that indicate collaborator status (have push access)
const COLLABORATOR_PERMISSIONS: AuthorPermission[] = ["admin", "maintain", "write"];

// check if the event author has collaborator-level permissions
function isCollaborator(event: PayloadEvent): boolean {
  const perm = event.authorPermission;
  return perm !== undefined && COLLABORATOR_PERMISSIONS.includes(perm);
}

// inputs schema - action inputs from core.getInput()
// note: tool permissions use .or("undefined") because getInput() || undefined
// explicitly sets the property to undefined when empty, which is different from
// the property being absent. arktype's "prop?" means "optional to include" but
// if included, must match the type - so we need to explicitly allow undefined.
export const Inputs = type({
  prompt: "string",
  "model?": type.string.or("undefined"),
  "mode?": type.string.or("undefined"),
  "timeout?": type.string.or("undefined"),
  "push?": PushPermissionInput.or("undefined"),
  "shell?": ShellPermissionInput.or("undefined"),
  "cwd?": type.string.or("undefined"),
  "output_schema?": type.string.or("undefined"),
  // Terraform remediation config (all optional; defaults applied downstream)
  "scan_scope?": type.string.or("undefined"),
  "iac_languages?": type.string.or("undefined"),
  // language for user-facing prose (PR bodies, review text, summaries). en (default)
  // | de | es | pl | ro — the LLM-authored explanations only; never the Terraform.
  "language?": type.string.or("undefined"),
  "severity_threshold?": type.string.or("undefined"),
  "concern_ids?": type.string.or("undefined"),
  "grouping?": type.string.or("undefined"),
  "max_prs?": type.string.or("undefined"),
  "max_run_tokens?": type.string.or("undefined"),
  "max_run_cost_usd?": type.string.or("undefined"),
  "max_llm_calls?": type.string.or("undefined"),
  "pr_concurrent_limit?": type.string.or("undefined"),
  "pr_hourly_limit?": type.string.or("undefined"),
  "allowed_paths?": type.string.or("undefined"),
  "base_branch?": type.string.or("undefined"),
  // the opt-in ${IMPORT_HANDOFF_LABEL}: the import PR's head branch, number and stage
  "import_branch?": type.string.or("undefined"),
  "import_pr?": type.string.or("undefined"),
  "import_stage?": type.string.or("undefined"),
  "allow_replace?": type.string.or("undefined"),
  "allow_major_upgrade?": type.string.or("undefined"),
  "protected_paths?": type.string.or("undefined"),
  "allowed_labels?": type.string.or("undefined"),
  "autonomy_threshold?": type.string.or("undefined"),
  "repeated_literal_threshold?": type.string.or("undefined"),
  "identifier_style?": type.string.or("undefined"),
  "var_files?": type.string.or("undefined"),
  "review_comment_limit?": type.string.or("undefined"),
  "required_controls?": type.string.or("undefined"),
  "block_on_inconclusive?": type.string.or("undefined"),
  "gitleaks?": type.string.or("undefined"),
  "cost_increase_block_usd?": type.string.or("undefined"),
  "module_catalogue?": type.string.or("undefined"),
  "terratest?": type.string.or("undefined"),
  "docs?": type.string.or("undefined"),
  "terraform_mcp?": type.string.or("undefined"),
  "opentofu_mcp?": type.string.or("undefined"),
  "fix_memory?": type.string.or("undefined"),
  "pr_approve?": type.string.or("undefined"),
  "diagram?": type.string.or("undefined"),
  "tools_enabled?": type.string.or("undefined"),
  "tools_network?": type.string.or("undefined"),
  "web_fetch_allow?": type.string.or("undefined"),
  "shell_network_restore?": type.string.or("undefined"),
  "hashicorp_release_hold?": type.string.or("undefined"),
  "minimum_release_age_days?": type.string.or("undefined"),
  "module_fetch_token?": type.string.or("undefined"),
  "module_fetch_ssh_key?": type.string.or("undefined"),
  "registry_token?": type.string.or("undefined"),
  "registry_host?": type.string.or("undefined"),
  // Refactor: which module-source variant the operator wants (auto | same-repo |
  // org-repo | author | third-party). Structured scope, not prompt text — see
  // parseRefactorSource / withRefactorSource. Gates the behaviour-altering b.4.
  "refactor_source?": type.string.or("undefined"),
  "refactor_examples?": type.string.or("undefined"),
  "review_instructions?": type.string.or("undefined"),
  "fp_filtering_instructions?": type.string.or("undefined"),
  "remediation_instructions?": type.string.or("undefined"),
  "refactor_instructions?": type.string.or("undefined"),
  // ArkWarden Cloud org token (akw_...) — when present, the run reports its
  // findings/posture to Cloud after success (utils/cloudReport.ts). Optional.
  "api_token?": type.string.or("undefined"),
});

export type Inputs = typeof Inputs.infer;

function isPayloadEvent(value: unknown): value is PayloadEvent {
  return typeof value === "object" && value !== null && "trigger" in value;
}

function resolveCwd(cwd: string | undefined): string | undefined {
  const workspace = runnerEnv.GITHUB_WORKSPACE;
  if (!cwd) return workspace;
  if (isAbsolute(cwd)) return cwd;
  return workspace ? resolve(workspace, cwd) : cwd;
}

export type ResolvedPromptInput = string | typeof JsonPayload.infer;

export function resolvePromptInput(): ResolvedPromptInput {
  // Two surfaces resolve here. `prompt` is the PUBLIC input (declared in
  // action.yml): the free-form task for an un-pinned OSS/self-hosted run — the
  // only way to task the action when no vetted mode is pinned and there is no
  // dispatch UI. `command` is internal plumbing (NOT declared): the
  // `@arkwarden fix …` comment flow (comment-fix.yml) forwards the comment
  // body through it. A pinned vetted mode (remediate/assess/…) supplies its own
  // task and IGNORES a free-form prompt — see resolveEffectivePrompt, the
  // security boundary — so those runs send neither; resolvePayload validates
  // one is present otherwise.
  const forwarded = core.getInput("command");
  // SECURITY: `command` carries a comment body anyone who passes the workflow's
  // author check can write, so it is always plain text. Only the PUBLIC `prompt`
  // input may carry the JSON dispatch payload, which sets the run's event, author
  // permission, model, limits and the progress comment the bot edits.
  if (forwarded.trim()) return forwarded;

  const command = core.getInput("prompt");
  if (!command.trim()) return "";

  let parsed: unknown;
  try {
    parsed = JSON.parse(command);
  } catch {
    // JSON parse error is fine (plain text command)
    return command;
  }

  if (!parsed || typeof parsed !== "object" || !("~arkwarden" in parsed)) {
    // if it doesn't look like an arkwarden payload, return the plain text command
    return command;
  }

  // SECURITY: the envelope states the run's author permission, event and prompt, so
  // it is only believed where the caller had to hold write access to send it: a
  // dispatch (the Cloud's, or any write token's), a schedule or a push. On an event
  // whose text an outsider writes (a comment, an issue, a pull request) a workflow
  // may forward that text into `prompt`, and an envelope in it would be the
  // outsider's claim to be an admin. There it is the plain text it came as.
  const eventName = runnerEnv.GITHUB_EVENT_NAME?.trim() || undefined;
  if (isOutsiderSteerableEvent(eventName)) {
    log.warning(
      `» the prompt input holds a dispatch envelope, but a ${eventName} event is started by text an outsider can write — treating it as plain text`,
    );
    return command;
  }

  // validation errors should propagate
  const jsonPayload = JsonPayload.assert(parsed);
  validateCompatibility(jsonPayload.version, packageJson.version);
  return jsonPayload;
}

function resolveNonPromptInputs() {
  return Inputs.omit("prompt").assert({
    model: core.getInput("model") || undefined,
    mode: core.getInput("mode") || undefined,
    timeout: core.getInput("timeout") || undefined,
    cwd: core.getInput("cwd") || undefined,
    push: core.getInput("push") || undefined,
    shell: core.getInput("shell") || undefined,
    scan_scope: core.getInput("scan_scope") || undefined,
    iac_languages: core.getInput("iac_languages") || undefined,
    language: core.getInput("language") || undefined,
    severity_threshold: core.getInput("severity_threshold") || undefined,
    concern_ids: core.getInput("concern_ids") || undefined,
    grouping: core.getInput("grouping") || undefined,
    max_prs: core.getInput("max_prs") || undefined,
    max_run_tokens: core.getInput("max_run_tokens") || undefined,
    max_run_cost_usd: core.getInput("max_run_cost_usd") || undefined,
    max_llm_calls: core.getInput("max_llm_calls") || undefined,
    pr_concurrent_limit: core.getInput("pr_concurrent_limit") || undefined,
    pr_hourly_limit: core.getInput("pr_hourly_limit") || undefined,
    allowed_paths: core.getInput("allowed_paths") || undefined,
    base_branch: core.getInput("base_branch") || undefined,
    import_branch: core.getInput("import_branch") || undefined,
    import_pr: core.getInput("import_pr") || undefined,
    import_stage: core.getInput("import_stage") || undefined,
    allow_replace: core.getInput("allow_replace") || undefined,
    allow_major_upgrade: core.getInput("allow_major_upgrade") || undefined,
    protected_paths: core.getInput("protected_paths") || undefined,
    allowed_labels: core.getInput("allowed_labels") || undefined,
    autonomy_threshold: core.getInput("autonomy_threshold") || undefined,
    repeated_literal_threshold: core.getInput("repeated_literal_threshold") || undefined,
    identifier_style: core.getInput("identifier_style") || undefined,
    var_files: core.getInput("var_files") || undefined,
    review_comment_limit: core.getInput("review_comment_limit") || undefined,
    required_controls: core.getInput("required_controls") || undefined,
    block_on_inconclusive: core.getInput("block_on_inconclusive") || undefined,
    gitleaks: core.getInput("gitleaks") || undefined,
    cost_increase_block_usd: core.getInput("cost_increase_block_usd") || undefined,
    module_catalogue: core.getInput("module_catalogue") || undefined,
    terratest: core.getInput("terratest") || undefined,
    docs: core.getInput("docs") || undefined,
    terraform_mcp: core.getInput("terraform_mcp") || undefined,
    opentofu_mcp: core.getInput("opentofu_mcp") || undefined,
    fix_memory: core.getInput("fix_memory") || undefined,
    pr_approve: core.getInput("pr_approve") || undefined,
    diagram: core.getInput("diagram") || undefined,
    tools_enabled: core.getInput("tools_enabled") || undefined,
    tools_network: core.getInput("tools_network") || undefined,
    web_fetch_allow: core.getInput("web_fetch_allow") || undefined,
    shell_network_restore: core.getInput("shell_network_restore") || undefined,
    hashicorp_release_hold: core.getInput("hashicorp_release_hold") || undefined,
    minimum_release_age_days: core.getInput("minimum_release_age_days") || undefined,
    module_fetch_token: core.getInput("module_fetch_token") || undefined,
    module_fetch_ssh_key: core.getInput("module_fetch_ssh_key") || undefined,
    registry_token: core.getInput("registry_token") || undefined,
    registry_host: core.getInput("registry_host") || undefined,
    refactor_source: core.getInput("refactor_source") || undefined,
    refactor_examples: core.getInput("refactor_examples") || undefined,
    review_instructions: core.getInput("review_instructions") || undefined,
    fp_filtering_instructions: core.getInput("fp_filtering_instructions") || undefined,
    remediation_instructions: core.getInput("remediation_instructions") || undefined,
    refactor_instructions: core.getInput("refactor_instructions") || undefined,
    api_token: core.getInput("api_token") || undefined,
  });
}

/**
 * Read an input that takes one of a fixed set of words. Unset or blank is unset (the
 * consumer's default applies); a value outside the set fails the run. A typo used to be
 * dropped and the default applied without a word, so a threshold or scope an operator
 * believed was in force was not.
 */
function parseEnumInput<T extends string>(
  name: string,
  raw: string | undefined,
  allowed: ReadonlySet<string> | readonly T[],
): T | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  const set: ReadonlySet<string> =
    allowed instanceof Set ? allowed : new Set(allowed as readonly T[]);
  if (set.has(v)) return v as T;
  throw new Error(
    `invalid ${name}: "${raw?.trim()}" is not one of ${[...set].join(", ")}. Fix or remove the input — ` +
      "a value that cannot be read would otherwise be dropped and the default applied without notice.",
  );
}

/** parse scan_scope; "diff" or "full" (default). Anything else fails the run. */
function parseScanScope(raw: string | undefined): "diff" | "full" | undefined {
  return parseEnumInput("scan_scope", raw, ["diff", "full"] as const);
}

/** parse the remediation grouping strategy; "file" (default — one PR per file,
 * smaller blast radius) or "rule" (one PR per rule across files — for sweeping,
 * low-risk fixes). undefined when unset, so the consumer default applies; anything
 * else fails the run. */
function parseGrouping(raw: string | undefined): "file" | "rule" | undefined {
  return parseEnumInput("grouping", raw, ["file", "rule"] as const);
}

const SEVERITY_VALUES: ReadonlySet<string> = new Set(SEVERITIES);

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

/** Inline comments one review posts when `review_comment_limit` is unset. */
const DEFAULT_REVIEW_COMMENT_LIMIT = 25;

/**
 * The `review_comment_limit` setting: a whole number of inline comments, 0 for
 * no limit. Unset or unusable falls back to the default rather than failing the
 * run — a presentation knob set wrong is not worth losing a review over — and an
 * unusable value says so, since silently ignoring it would look like a bug.
 */
function parseReviewCommentLimit(raw: string | undefined): number {
  const text = raw?.trim();
  if (!text) return DEFAULT_REVIEW_COMMENT_LIMIT;
  const n = Number(text);
  if (Number.isInteger(n) && n >= 0) return n;
  log.warning(
    `» review_comment_limit: "${text}" is not a whole number — using ${DEFAULT_REVIEW_COMMENT_LIMIT}`,
  );
  return DEFAULT_REVIEW_COMMENT_LIMIT;
}

/** The hosts the agent's web fetch may reach; an entry that is not a host is reported and left out. */
function resolveWebFetch(raw: string | undefined): string[] {
  const { hosts, ignored } = resolveWebFetchAllow(raw);
  for (const entry of ignored) {
    log.warning(`» web_fetch_allow: "${entry}" is not a hostname (or *.hostname) — ignored`);
  }
  if (webFetchIsOpen(hosts)) {
    log.warning(
      "» web_fetch_allow includes '*': the agent's web fetch is unrestricted, so a fetch can carry data out of the run",
    );
  }
  return hosts;
}

/** The sandboxed shell's network policy; an entry that is not a host is reported and left out. */
function resolveShellNetworkSetting(
  hostsRaw: string | undefined,
  modeRaw: string | undefined,
  restoreRaw: string | undefined,
): ShellNetworkPolicy {
  const { policy, warnings } = resolveShellNetwork(hostsRaw, modeRaw, restoreRaw);
  for (const warning of warnings) log.warning(`» ${warning}`);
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

function parseSeverityThreshold(name: string, raw: string | undefined): string | undefined {
  return parseEnumInput(name, raw, SEVERITY_VALUES);
}

const WHOLE_NUMBER = /^\d+$/;
const DECIMAL_NUMBER = /^\d+(\.\d+)?$/;

/**
 * Refuse a spend or flood limit that was set but cannot be read. A malformed
 * `max_run_cost_usd: "$5"` used to fall back to the $200 default and a bad
 * `cost_increase_block_usd` turned the check off, so an operator who believed
 * they had capped a run had not, and nothing said so. Unset stays unset.
 */
function assertReadableLimit(
  name: string,
  raw: string | undefined,
  readable: boolean | RegExp,
): void {
  const text = raw?.trim();
  if (!text) return;
  const ok = typeof readable === "boolean" ? readable : readable.test(text);
  if (ok) return;
  throw new Error(
    `invalid ${name}: "${text}" is not a number this limit can read. Fix or remove the input — ` +
      "a limit that cannot be read would otherwise be dropped and the default applied without notice.",
  );
}

/** parse max_prs; a positive integer, else undefined (downstream default is 1). */
function parseMaxPrs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** parse max_llm_calls; a positive integer, else undefined (no cap). The caller has
 * already refused an unreadable value, so only unset and `0` reach here as "no cap". */
function parseLlmCallCap(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** parse a PR-flood limit (pr_concurrent_limit / pr_hourly_limit): a non-negative
 * integer where 0 means "unlimited". undefined when unset or invalid, so the
 * downstream default applies. */
function parsePrLimit(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** parse cost_increase_block_usd; a positive number of dollars/month, else
 * undefined (no cost escalation). */
function parseCostIncreaseBlock(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** parse a comma- or newline-separated glob list (allowed_paths /
 * protected_paths); undefined when unset or empty after trimming. Newlines are
 * accepted so a YAML block scalar in the workflow — and a list in
 * `.arkwarden.yml` (joined with newlines) — parse the same as a comma list. */
function parseGlobList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const globs = raw
    .split(/[\n,]/)
    .map((g) => g.trim())
    .filter(Boolean);
  return globs.length > 0 ? globs : undefined;
}

/** parseGlobList for a list of PATH globs (allowed_paths / protected_paths), warning about each
 * glob this dialect would match literally (`{a,b}`, `[ab]`, `!x`, `prod/`). On a protected list
 * such a glob fails open: it protects nothing and nothing else says so. The list is returned as
 * written, since the matcher's behaviour is pinned and a warning must not change what is enforced. */
function parsePathGlobList(name: string, raw: string | undefined): string[] | undefined {
  const globs = parseGlobList(raw);
  for (const glob of globs ?? []) {
    const reason = validateGlob(glob);
    if (reason !== null) log.warning(`» ${name}: "${glob}" ${reason} — it is matched literally`);
  }
  return globs;
}

/** parse a boolean action input: true/1/yes/on and false/0/no/off, any case, trimmed; unset
 * or empty is false. Anything else fails the run: a typo like "ture" must not switch an
 * opt-in scanner or gate off (or an opt-in capability on) without a word. */
function parseBooleanInput(name: string, raw: string | undefined): boolean {
  const text = raw?.trim().toLowerCase();
  if (!text || ["false", "0", "no", "off"].includes(text)) return false;
  if (["true", "1", "yes", "on"].includes(text)) return true;
  throw new Error(
    `invalid ${name}: "${raw?.trim()}" is not a boolean. Use true or false — an input that cannot be ` +
      "read would otherwise be taken as false and the gate it controls switched off without notice.",
  );
}

/**
 * The release policy: the HashiCorp hold (on unless `hashicorp_release_hold` says false) and the
 * minimum release age (default 7 days, `0` off). Both are Action inputs only — a security posture
 * belongs to the workflow that dispatches the run, not to a file the scanned ref can edit.
 *
 * The hold is strict: a value that is not a boolean fails the run, because a typo must not lift it.
 * The age is lenient in the safe direction: anything that is not a whole number of days keeps the
 * default and says so.
 */
export function parseReleasePolicy(
  holdRaw: string | undefined,
  ageRaw: string | undefined,
): ReleasePolicy {
  const holdText = holdRaw?.trim();
  // unset means ON, so the strict parser (unset = false) only sees a value that was written
  const hashicorpHold = holdText ? parseBooleanInput("hashicorp_release_hold", holdText) : true;
  const ageText = ageRaw?.trim();
  let minAgeDays = DEFAULT_RELEASE_POLICY.minAgeDays;
  if (ageText) {
    if (/^\d{1,4}$/.test(ageText)) minAgeDays = Number(ageText);
    else
      log.warning(
        `» minimum_release_age_days: "${ageText}" is not a whole number of days — keeping the default of ${DEFAULT_MIN_RELEASE_AGE_DAYS}`,
      );
  }
  return { hashicorpHold, minAgeDays };
}

/** parse the base_branch override; trims and strips a leading `refs/heads/`,
 * undefined when unset (downstream resolves the run-start branch / default). */
export function parseBaseBranch(raw: string | undefined): string | undefined {
  const v = raw?.trim().replace(/^refs\/heads\//, "");
  return v || undefined;
}

/** parse the comma-separated allow_replace list — resource addresses (or globs,
 * or `*`/`all`) permitted to be destroyed/replaced; undefined when unset. */
export function parseAllowReplace(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const entries = raw
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

/**
 * true when `actor` is ArkWarden's own GitHub identity — the bot login
 * (`arkwarden[bot]` / `arkwardendev[bot]`) or the bare account. used to skip
 * self-triggered events and to recognise ArkWarden-originated review threads
 * (the never-approve-with-outstanding-findings gate). matches with or without
 * the `[bot]` suffix since GraphQL and REST report the login differently.
 */
export const isArkwarden = (actor: string | null | undefined): boolean => {
  actor = actor?.replace("[bot]", "");
  return !!actor && (actor === PRODUCT_SLUG || actor === `${PRODUCT_SLUG}dev`);
};

/** Union the locally-configured required controls (action input / `.arkwarden.yml`)
 *  with the org's Cloud "required controls" policy (delivered over run-context).
 *  Either source can mandate a control; both are the org's own settings. Undefined
 *  when both are empty, to preserve the "no policy" shape the gate treats as a no-op. */
function mergeRequiredControls(local: string[] | undefined, org: string[]): string[] | undefined {
  const merged = [...new Set([...(local ?? []), ...org])];
  return merged.length ? merged : undefined;
}

export function resolvePayload(
  resolvedPromptInput: ResolvedPromptInput,
  repoSettings: RepoSettings,
  /** The org's mandatory pack-control ids from the Cloud run-context (org-scoped).
   *  Merged with the local `required_controls` so the dashboard policy gates CI. */
  orgRequiredControls: string[] = [],
  /** Cloud-managed module credentials from the run-context (the dashboard Refactor
   *  dialog). A FALLBACK only — an explicit `module_fetch_token` / `registry_token`
   *  input always wins. undefined when none are stored for the repo. */
  managedCredentials?: { moduleFetchToken?: string; registryToken?: string },
  /** The repository permission of a MEMBER or COLLABORATOR whose comment or change started
   *  the run, looked up by the caller (see `lookupTriggererPermission`). Without it those
   *  associations are not taken for write access. */
  collaboratorPermission?: string,
) {
  const [rawPrompt, jsonPayload] =
    typeof resolvedPromptInput !== "string"
      ? [resolvedPromptInput.prompt, resolvedPromptInput]
      : [resolvedPromptInput, undefined];

  const inputs = resolveNonPromptInputs();

  // spend and flood limits fail the run when set but unreadable, rather than
  // quietly running with the default (or with no limit at all)
  assertReadableLimit("max_prs", inputs.max_prs, WHOLE_NUMBER);
  assertReadableLimit("pr_concurrent_limit", inputs.pr_concurrent_limit, WHOLE_NUMBER);
  assertReadableLimit("pr_hourly_limit", inputs.pr_hourly_limit, WHOLE_NUMBER);
  assertReadableLimit("cost_increase_block_usd", inputs.cost_increase_block_usd, DECIMAL_NUMBER);
  const runTokenLimit = inspectRunTokenQuota(inputs.max_run_tokens);
  const runCostLimit = inspectRunCostQuota(inputs.max_run_cost_usd);
  assertReadableLimit("max_run_tokens", inputs.max_run_tokens, runTokenLimit.kind !== "invalid");
  assertReadableLimit("max_run_cost_usd", inputs.max_run_cost_usd, runCostLimit.kind !== "invalid");
  assertReadableLimit("max_llm_calls", inputs.max_llm_calls, WHOLE_NUMBER);

  // Deterministic mode pin for CI (action input only). Resolved here so the prompt
  // can be locked to the mode's vetted standard below.
  // The opt-in ${IMPORT_HANDOFF_LABEL} (import_branch / import_pr / import_stage): parsed
  // strictly, only on a workflow_dispatch, and it pins the run to Refactor.
  const importHandoff = parseImportHandoff(inputs);
  if (importHandoff && runnerEnv.GITHUB_EVENT_NAME !== IMPORT_HANDOFF_EVENT) {
    throw new Error(
      `an ${IMPORT_HANDOFF_LABEL} arrives on a ${IMPORT_HANDOFF_EVENT} event, not on "${runnerEnv.GITHUB_EVENT_NAME ?? "none"}".`,
    );
  }
  const mode = importHandoff ? importHandoffMode(parseMode(inputs.mode)) : parseMode(inputs.mode);

  // A `@arkwarden fix …` command parsed from the (raw) prompt — parse from rawPrompt
  // so the comment-driven flow survives the vetted-prompt override below.
  const remediationCommand = parseRemediationCommand(rawPrompt);

  // For a pinned vetted mode the engine owns the prompt (free-form workflow prompt
  // ignored); a recognised fix-command and the trusted JSON dispatch payload pass
  // through. Otherwise the workflow prompt is used and required.
  const basePrompt = resolveEffectivePrompt(rawPrompt, jsonPayload !== undefined, mode);
  // A dashboard "Remediate" dispatch targets specific findings via the structured
  // `concern_ids` input (NOT prose). Narrow the engine-owned Remediate task to
  // those concerns; the comment-command path carries its own scope, so skip it there.
  const concernIds = parseConcernIds(inputs.concern_ids);
  // a pinned module-source variant (the Cloud refactor picker / `refactor_source`
  // input) narrows the engine-owned Refactor task to one b-variant — structured
  // scope, not prose. Applies to Refactor and the combined Remediate+Refactor mode.
  const refactorSource = parseRefactorSource(inputs.refactor_source);
  const wantsConcernFocus =
    (mode === "Remediate" || mode === "RemediateAndRefactor") && remediationCommand === null;
  const wantsRefactorSource = mode === "Refactor" || mode === "RemediateAndRefactor";
  let prompt = basePrompt;
  // a pinned mode's vetted prompt is never replaced by comment text: only the command's
  // parsed scope joins it, and only for the modes that act on a fix scope
  if (remediationCommand && jsonPayload === undefined && mode !== undefined) {
    if (mode === "Remediate" || mode === "RemediateAndRefactor")
      prompt = withCommandScope(prompt, remediationCommand);
    else if (VETTED_MODE_PROMPTS[mode])
      log.warning(
        `» ignoring the \`fix\` comment command for pinned mode ${mode}: it carries no fix scope.`,
      );
  }
  if (wantsConcernFocus) prompt = withConcernFocus(prompt, concernIds);
  if (wantsRefactorSource) prompt = withRefactorSource(prompt, refactorSource);
  if (importHandoff) prompt = withImportHandoffDirective(prompt, importHandoff);

  // Mask credential inputs in logs the moment we read them — GitHub only auto-masks
  // registered secrets, not arbitrary input values, so a token passed inline (or
  // echoed by a debug line) would otherwise leak. Covers the Cloud org token and the
  // private-module credentials (git-transport + private-registry).
  for (const secret of [
    inputs.api_token,
    inputs.module_fetch_token,
    inputs.module_fetch_ssh_key,
    inputs.registry_token,
  ]) {
    if (secret) core.setSecret(secret);
  }

  // resolve event: a dispatch payload's event wins; a workflow triggered directly
  // by `pull_request` reads its own event file, so the run is bound to that PR;
  // anything else is an unknown trigger.
  const rawEvent = jsonPayload?.event;
  const pullRequestEvent = isPayloadEvent(rawEvent) ? undefined : readPullRequestEvent();
  const prCommentEvent =
    isPayloadEvent(rawEvent) || pullRequestEvent ? undefined : readPrCommentEvent();
  const event: PayloadEvent = isPayloadEvent(rawEvent)
    ? rawEvent
    : (pullRequestEvent?.event ?? { trigger: "unknown" });

  const model = jsonPayload?.model ?? inputs.model ?? repoSettings.model ?? undefined;

  const triggerer =
    jsonPayload?.triggerer ??
    // it's not a common use case but GITHUB_ACTOR can be a user when the workflow is manually triggered by a user through GitHub Actions UI
    (!isArkwarden(runnerEnv.GITHUB_ACTOR) ? runnerEnv.GITHUB_ACTOR : undefined);
  // the workflow's own event, when it carries somebody's text: who wrote it decides the
  // run's reach (a plain issue comment has no `prComment`, but is steered by its author)
  const trigger = readTriggerText();
  const belowWriteReason = triggererBelowWriteReason({
    prComment: prCommentEvent,
    event,
    triggerer,
    trigger,
    collaboratorPermission,
  });
  // parsed before the write check so an unreadable value fails the run for every triggerer
  const prApproveRequested = parseBooleanInput("pr_approve", inputs.pr_approve);
  if (belowWriteReason && inputs.push !== "disabled") {
    log.info(`» push disabled for this run: ${belowWriteReason}`);
  }

  // determine shell permission: the workflow input, else restricted;
  // non-collaborators always get at least "restricted"
  const isNonCollaborator = !isCollaborator(event);
  // The shell and push permissions are the workflow's to set, never the network's:
  // `repoSettings.shell` and `.push` are not read (fetchRunContext drops them from
  // the run-context response too). Unset, the shell is `restricted`; an explicit
  // input picks any tier, and the non-collaborator clamp below still applies.
  let resolvedShell: ShellPermission = inputs.shell ?? "restricted";

  // non-collaborators get at least "restricted" (can't have "enabled")
  if (isNonCollaborator && resolvedShell === "enabled") {
    resolvedShell = "restricted";
  }

  const cwd = resolveCwd(inputs.cwd);
  // repo-committed `.arkwarden.yml` policy, layered UNDER the
  // action inputs: a workflow input always wins; the file fills the gaps. Read
  // from the checked-out repo root; a missing file is a silent no-op. See
  // utils/arkwardenConfig.ts for the trust boundary + supported keys.
  //
  // On a PULL-REQUEST run the checked-out ref is the PR's own head, so the
  // GATE-relevant keys are re-resolved from the base ref: a PR must not be able
  // to widen `allowed_paths`, empty `required_controls`, raise
  // `severity_threshold` or disable a scanner in the very run that reviews it.
  // Presentational keys still come from the head. Degrades honestly (keeps the
  // head value + logs) when the base ref isn't fetched. See utils/baseRefConfig.ts.
  const gatedBase = gateBase();
  const fileConfig = applyBaseRefConfigPolicy({
    cwd,
    headValues: loadArkwardenConfig(cwd),
    baseRef: gatedBase.kind === "base" ? gatedBase.ref : undefined,
    prCodeWithoutBase: gatedBase.kind === "none-trusted",
    eventName: runnerEnv.GITHUB_EVENT_NAME?.trim() || undefined,
    refIsDefaultBranch: checkedOutRefIsDefaultBranch(liveEnv()),
  });

  // Language for user-facing prose (input wins, then `.arkwarden.yml`). Appended
  // as an engine-owned directive to the run's task (all modes + free-form), since
  // it only governs the language of the explanations the run writes back. A no-op
  // for the default English, so existing runs are byte-for-byte unchanged.
  const language = parseLanguage(inputs.language ?? fileConfig.language);
  prompt = withLanguageDirective(prompt, language);

  // build payload - precedence: inputs > .arkwarden.yml > repoSettings > fallbacks
  // note: modes are NOT in payload - they come from repoSettings in main()
  return {
    "~arkwarden": true as const,
    version: jsonPayload?.version ?? packageJson.version,
    model,
    // deterministic mode pin for CI (action input only — not accepted from the
    // JSON payload, which is the internal dispatch surface). undefined → the
    // agent chooses via select_mode as before.
    mode,
    prompt,
    triggerer,
    eventInstructions: jsonPayload?.eventInstructions,
    previousRunsNote: jsonPayload?.previousRunsNote,
    event,
    // the PR facts a native `pull_request` run decides its early exits and scan
    // delta on. undefined on a dispatched or non-PR run.
    pullRequest: pullRequestEvent?.pr,
    // the PR comment a native `issue_comment` run was started by — read for the
    // engine's own commands (`@arkwarden apply`), which run no agent. The event
    // stays as it was, so a comment-driven agent run behaves exactly as before.
    prComment: prCommentEvent,
    trigger,
    // read again wherever the trigger's trust is judged (the git token's scope, the tree)
    collaboratorPermission,
    timeout: inputs.timeout ?? jsonPayload?.timeout,
    cwd,
    progressComment: jsonPayload?.progressComment,
    generateSummary: jsonPayload?.generateSummary,

    // permissions: inputs > fallbacks (never the run-context response)
    // a triggerer known to be below write access never gets to push, whatever the
    // workflow asked for: what that person wrote steers this run
    push: belowWriteReason ? "disabled" : (inputs.push ?? "restricted"),
    shell: resolvedShell,
    // whether a review may submit APPROVE and REQUEST_CHANGES instead of only COMMENT. The
    // workflow file's to set, never the network's (see NETWORK_FORBIDDEN_SETTINGS), and off for a
    // run steered by somebody below write access, like push.
    prApproveEnabled: prApproveRequested && !belowWriteReason,
    // whether a review of a pull request carries a diagram of the resources it changes, when
    // the checkout has an ArkWarden Import graph. The workflow file decides: it adds a section to
    // every review, and runs the renderer the workflow installed.
    diagram: parseBooleanInput("diagram", inputs.diagram),

    // Terraform remediation config — consumed by mcp/terraform/ + the
    // Remediate mode. Defaults are applied at the consumer, not here, so
    // "unset" stays distinguishable from an explicit value.
    // Terraform policy fields accept a `.arkwarden.yml` fallback (input wins).
    scanScope: parseScanScope(inputs.scan_scope ?? fileConfig.scan_scope),
    // multi-language Assess scope for the READ-ONLY surfaces only. Raw string
    // ("auto" | "terraform" | comma list); resolved against the tree by
    // resolveLanguageScope at scan time. Input wins, then `.arkwarden.yml`.
    // undefined → "auto" at the consumer. The fix loop ignores this (Terraform-first).
    iacLanguages: (inputs.iac_languages ?? fileConfig.iac_languages)?.trim() || undefined,
    severityThreshold: parseSeverityThreshold(
      "severity_threshold",
      inputs.severity_threshold ?? fileConfig.severity_threshold,
    ),
    // repo-wide default remediation grouping (input wins, then the
    // `.arkwarden.yml`/`.json` file). A per-scan `group_by` tool arg still wins
    // over this. undefined → the consumer default ("file").
    grouping: parseGrouping(inputs.grouping ?? fileConfig.grouping),
    // specific concern ids a dashboard "Remediate" dispatch targets — narrows the
    // run to the group(s) containing them (folded into the task by withConcernFocus
    // above). Action-input only (not the untrusted repo file). undefined → the
    // engine acts on the highest-severity group as usual.
    concernIds,
    maxPrs: parseMaxPrs(inputs.max_prs),
    // LLM10 per-run token + cost ceilings. Action-input only, like the PR-flood
    // guards below and `tools_network`: a safety limit a pull request
    // could raise from `.arkwarden.yml` in the run that reviews it is not a
    // limit. Tokens bound volume; cost bounds money — tokens are a poor proxy
    // for spend across models with ~10× price spreads.
    maxRunTokens: runTokenLimit.kind === "ok" ? runTokenLimit.value : undefined,
    maxRunCostUsd: runCostLimit.kind === "ok" ? runCostLimit.value : undefined,
    // cap on model calls, the count half of the same bound. Action-input only for the same
    // reason. Unset or 0 → no cap (see agents/callCap.ts).
    maxLlmCalls: parseLlmCallCap(inputs.max_llm_calls),
    // Cross-run PR-flood guards (action-input only, like max_prs — deliberately
    // NOT read from the untrusted repo file, so a malicious PR can't loosen them).
    // prConcurrentLimit caps simultaneously-open remediation PRs (consumer default
    // 10); prHourlyLimit caps creation velocity (consumer default 0 = off). 0 =
    // unlimited for both. See guardrails.assertUnderOpenPrCaps.
    prConcurrentLimit: parsePrLimit(inputs.pr_concurrent_limit),
    prHourlyLimit: parsePrLimit(inputs.pr_hourly_limit),
    allowedPaths: parsePathGlobList(
      "allowed_paths",
      inputs.allowed_paths ?? fileConfig.allowed_paths,
    ),
    // globs the fixer must never auto-modify (inverse of allowed_paths).
    protectedPaths: parsePathGlobList(
      "protected_paths",
      inputs.protected_paths ?? fileConfig.protected_paths,
    ),
    // extra labels the add_labels tool may add, on top of the ones the engine sets. Action-input
    // only, never the repo file: a label can trigger the repository's automation, so the list
    // that widens it must come from the workflow, not from a ref a pull request can edit.
    allowedLabels: parseGlobList(inputs.allowed_labels),
    // minimum severity at which a security concern escalates to a human.
    autonomyThreshold: parseSeverityThreshold(
      "autonomy_threshold",
      inputs.autonomy_threshold ?? fileConfig.autonomy_threshold,
    ),
    // how many copies of a string literal in one directory make it a `local`.
    repeatedLiteralThreshold: parseRepeatThreshold(
      inputs.repeated_literal_threshold ?? fileConfig.repeated_literal_threshold,
    ),
    // the opt-in naming rule for resource, data and module labels.
    identifierStyle: parseIdentifierStyle(inputs.identifier_style ?? fileConfig.identifier_style),
    naming: parseNaming(fileConfig.naming),
    // `-var-file` files and the root each belongs to, for the files no
    // matching can place (`treeLayout.ts`).
    varFiles: parseVarFiles(inputs.var_files ?? fileConfig.var_files),
    // inline comments one review posts; the rest are listed in its body.
    reviewCommentLimit: parseReviewCommentLimit(
      inputs.review_comment_limit ?? fileConfig.review_comment_limit,
    ),
    // compliance controls that must have NO open finding — a finding mapping to
    // one fails the gate regardless of severity (the "required controls" policy:
    // binds the crosswalk to the gate). Matched by framework / control /
    // `framework|control` / title / theme / Cloud pack id. The local config (input
    // > `.arkwarden.yml`) is UNIONED with the org's Cloud policy (run-context).
    requiredControls: mergeRequiredControls(
      parseGlobList(inputs.required_controls ?? fileConfig.required_controls),
      orgRequiredControls,
    ),
    // fail the step when `findings-gate` or `policy-gate` is inconclusive and no gate
    // failed (input > `.arkwarden.yml`; read from the base ref on a pull request).
    blockOnInconclusive: parseBooleanInput(
      "block_on_inconclusive",
      inputs.block_on_inconclusive ??
        // gate settings that could not be read from a reviewed state are the defaults, which
        // are looser than the repo's own: block unless the workflow said otherwise.
        (unreadableGateConfigReason(cwd, gatedBase) ? "true" : fileConfig.block_on_inconclusive),
    ),
    // opt in to the external gitleaks engine on top of the built-in
    // secret scanner (best-effort; degrades to built-in only when absent).
    gitleaks: parseBooleanInput("gitleaks", inputs.gitleaks),
    // monthly $ increase at/above which a fix is escalated to a
    // human (needs-human). undefined disables cost escalation.
    costIncreaseBlockUsd: parseCostIncreaseBlock(inputs.cost_increase_block_usd),
    // operator-approved modules a fix/generation
    // should prefer; raw string, structured by `parseModuleCatalogue` in the
    // `list_modules` tool.
    moduleCatalogue: inputs.module_catalogue ?? fileConfig.module_catalogue,
    // opt in to scaffolding a Go Terratest smoke test + a native
    // `*.tftest.hcl` (both plan the module directly) when generating a reusable
    // module; also widens the push allow-list so the test files can be written.
    terratest: parseBooleanInput("terratest", inputs.terratest),
    // opt in to evidence-backed module README generation on the refactor
    // flow (terraform_module_docs); also widens the push allow-list to the
    // DOCS_ALLOWED_PATHS carve-out (module READMEs + docs/arkwarden only).
    docs: parseBooleanInput("docs", inputs.docs),
    // opt in to HashiCorp's terraform-mcp-server as a second MCP server
    // for the agent (live Terraform Registry knowledge: current module versions
    // and provider argument shapes). Requires docker on the runner; degrades
    // green with a note when absent. See utils/terraformMcp.ts.
    terraformMcp: parseBooleanInput("terraform_mcp", inputs.terraform_mcp),
    // opt in to the OpenTofu Registry MCP server (registry knowledge for an
    // OpenTofu repo) — the permissively-licensed sibling to terraform_mcp,
    // reached at OpenTofu's hosted endpoint (no docker, no credentials). See
    // utils/opentofuMcp.ts.
    opentofuMcp: parseBooleanInput("opentofu_mcp", inputs.opentofu_mcp),
    // language for user-facing prose the run authors (PR bodies, review text, run
    // summary, dashboard note). Folded into the engine-owned task by
    // withLanguageDirective above; also threaded to the fixed-scaffolding renderers
    // (buildDashboardBody) so section headers match. Input wins, then `.arkwarden.yml`.
    // "en" default → no behaviour change. Never governs the Terraform itself.
    language,
    // opt in to reusable proven-fix memory: capture the transformation of
    // each finding-type that goes ✗→✓, and offer it as a proven prior when the
    // same finding-type recurs (still re-scanning ✗→✓ per target, never
    // blind-applying). The fleet library rides the Cloud report/run-context;
    // a local `.arkwarden.fix-library.json` is also read when present.
    fixMemory: parseBooleanInput("fix_memory", inputs.fix_memory),
    // the unified tool-selection allow/deny list. Parsed once here into a
    // ToolDirective; resolveToolSelection(payload) combines it with the dedicated
    // booleans + the licence gate so every consumer agrees on which tools run.
    toolsEnabled: parseToolSelection(inputs.tools_enabled ?? fileConfig.tools_enabled),
    // per-scanner egress policy (supply-chain 0.2). Deliberately INPUT-ONLY,
    // never `.arkwarden.yml`: a security posture must belong to the workflow
    // that dispatches the run, not to a file the scanned ref can edit.
    // unset is the default allow-list, not "open"
    toolsNetwork: parseToolsNetwork(inputs.tools_network),
    // hosts the agent's native web fetch may reach: the defaults plus the workflow's
    // extras. INPUT-ONLY for the same reason as `tools_network`.
    webFetchHosts: resolveWebFetch(inputs.web_fetch_allow),
    // where the sandboxed shell may connect (SEC-06): the default allow-list plus
    // the repo's `shell_network_allow`, or `shell_network: open` to lift it. From
    // `.arkwarden.yml` only, and from the BASE ref on a PR run (a gate key in
    // baseRefConfig.ts), so a PR cannot widen its own run's egress. Like `shell`
    // itself it is never read from the Cloud run-context. The two hosts the defaults
    // withhold (github.com, pypi.org) come back only from the INPUT-ONLY
    // `shell_network_restore`, never from the file.
    shellNetwork: resolveShellNetworkSetting(
      fileConfig.shell_network_allow,
      fileConfig.shell_network,
      inputs.shell_network_restore,
    ),
    // scoped credential to FETCH private cross-repo `git::` modules at
    // terraform init/plan (e.g. from a private GitHub organisation). Injected per-subprocess via
    // GIT_CONFIG_* by resolveModuleFetchEnv; never the action's own git. The
    // action input wins; a Cloud-managed credential (from the run-context, set in
    // the dashboard Refactor dialog) is the fallback when no input was supplied.
    moduleFetchToken: inputs.module_fetch_token ?? managedCredentials?.moduleFetchToken,
    // private-key counterpart for `git::ssh://…` / deploy-key module sources;
    // written 0600 into the run tmpdir and exposed via a scoped GIT_SSH_COMMAND
    // (resolveModuleFetchEnv), never the home dir or a committed path.
    moduleFetchSshKey: inputs.module_fetch_ssh_key,
    // scoped bearer token to fetch a private Terraform REGISTRY module (the
    // refactor b.4 shape) at terraform init/plan. Re-admitted per-subprocess as
    // `TF_TOKEN_<host>` by resolveRegistryTokenEnv (utils/registryAuth.ts); never
    // persisted. `registryHost` names the host(s) it authorises (default: HCP).
    // Action input wins; the Cloud-managed credential is the fallback.
    registryToken: inputs.registry_token ?? managedCredentials?.registryToken,
    registryHost: inputs.registry_host,
    // which module-source variant a Refactor (or combined Remediate+Refactor) run
    // is pinned to (auto | same-repo | org-repo | author | third-party). Folded
    // into the engine-owned task by withRefactorSource above; also read by the
    // Refactor mode for the b.4 consent gate. undefined → auto. Action-input/
    // trusted-dispatch only (not the untrusted repo file).
    refactorSource,
    // opt in to refactoring `examples/` roots, which Refactor leaves alone by default
    refactorExamples: parseBooleanInput("refactor_examples", inputs.refactor_examples),
    // a `@arkwarden fix …` command parsed from the triggering comment
    // body (the raw prompt), scoping the run to a specific concern/severity/file.
    // null when the prompt isn't a recognised command.
    remediationCommand,
    // explicit base-branch override; when unset the effective base is resolved
    // at PR time (run-start branch → repo default) — see resolveBaseBranch.
    baseBranch: importHandoff
      ? importHandoffBase(importHandoff, parseBaseBranch(inputs.base_branch))
      : parseBaseBranch(inputs.base_branch),
    // the validated Import hand-off, or undefined. main verifies it against GitHub before any
    // work; the PR tools link the import PR from the stacked PR.
    importHandoff,
    // resource addresses the operator allows the remediation to destroy/replace
    // — consumed by the destroy-block guardrail (mcp/guardrails.ts). Unset means
    // no destructive change to a stateful resource is permitted.
    allowReplace: parseAllowReplace(inputs.allow_replace),
    // provider/module names whose constraint may cross a major — consumed by
    // the major-bump guardrail (mcp/guardrails.ts). Unset means no constraint
    // may cross a major without a human. Same comma/glob syntax as
    // allow_replace, so one mental model covers both escape hatches.
    allowMajorUpgrade: parseAllowReplace(inputs.allow_major_upgrade),
    // which registry releases a version lookup may offer: the HashiCorp breach hold and the
    // minimum release age (mcp/terraform/releaseHold.ts). Action inputs only.
    releasePolicy: parseReleasePolicy(
      inputs.hashicorp_release_hold,
      inputs.minimum_release_age_days,
    ),
    // org-specific review policy + FP precedents from the workflow file
    // (owner-controlled, same trust surface as repo settings). merged into the
    // Review mode instructions in main() via mergeReviewModeInstructions.
    reviewInstructions: inputs.review_instructions,
    fpFilteringInstructions: inputs.fp_filtering_instructions,
    // org-specific remediation/refactor policy — the same composable pattern,
    // for the pinned Terraform-write modes: appended under a fixed heading via
    // mergeRemediationModeInstructions in main(); NEVER replaces the vetted
    // standard and does not reopen the free-form-prompt path.
    remediationInstructions: inputs.remediation_instructions,
    refactorInstructions: inputs.refactor_instructions,
    // ArkWarden Cloud org token — read by finalizeSuccessRun to report this run
    // to Cloud (utils/cloudReport.ts). Already masked above.
    cloudApiToken: inputs.api_token,
  };
}

export type ResolvedPayload = ReturnType<typeof resolvePayload>;

/**
 * A run started by the customer's own workflow step rather than dispatched by the
 * Cloud with an event. A native `pull_request` run is both: bound to its PR, and
 * still a step whose outputs the next step reads.
 */
export function isStandaloneRun(payload: Pick<ResolvedPayload, "event" | "pullRequest">): boolean {
  return payload.event.trigger === "unknown" || payload.pullRequest !== undefined;
}

/**
 * Parse and validate the optional `output_schema` action input. Returns the
 * parsed object when present, or `undefined` when absent. Throws on invalid
 * JSON or non-object payloads — these are workflow-author errors that should
 * surface immediately, not silently degrade to "no schema".
 */
export function resolveOutputSchema(): Record<string, unknown> | undefined {
  const raw = core.getInput("output_schema");
  if (!raw) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`invalid output_schema: not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid output_schema: must be a JSON object`);
  }
  log.info("» structured output schema provided — output will be required");
  return parsed as Record<string, unknown>;
}
