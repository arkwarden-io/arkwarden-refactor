/**
 * The two rules that read pipeline and dependency-bot files rather than Terraform:
 * `ci-init-upgrade` and `auto-merged-provider-updates`.
 *
 * Both are about the same gap as the lock-file rules ([[providerLockFiles]]): a way for a new
 * provider release to reach `plan` or the default branch with no human having looked at it. After
 * the 5 December 2026 HashiCorp breach (see [[supplyChainIncident]]) a new release can be correctly
 * signed and hostile, so "installs automatically" stops being a convenience.
 *
 * BAND `review-required`, NOT `verified`. That `init -upgrade` or an auto-merge rule exists is a
 * fact; whether it is acceptable is not. A weekly job that runs `-upgrade` and opens a pull request
 * is the sanctioned way to take updates, and a bot that merges a patch after a week of waiting is a
 * defensible policy. So each rule names the mitigation it accepts (a minimum release age of seven
 * days, the same figure Refactor applies to its own proposals) and stays quiet when it is present.
 *
 * LOW FALSE POSITIVES BY CONSTRUCTION. Commented-out lines are skipped. Renovate rules scoped to
 * another manager or datasource are not terraform's. A Dependabot auto-merge workflow is only
 * reported when Dependabot is configured for Terraform, and a workflow that scopes itself by
 * ecosystem is not judged at all — what it merges is then unknowable from here.
 *
 * Pure over the file texts it is handed; reading them is [[supplyChainInputs]]'s job.
 */

import { parse as parseYaml } from "yaml";
import {
  AUTO_MERGED_PROVIDER_UPDATES,
  BAND_SEVERITY,
  CI_INIT_UPGRADE,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import { INCIDENT_NOTE } from "#app/mcp/terraform/supplyChainIncident";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

/** a non-HCL file: repo-relative posix path and its text. */
export interface TextFile {
  path: string;
  text: string;
}

/** the wait, in days, that clears an auto-merge finding. Matches Refactor's own default. */
export const SAFE_RELEASE_AGE_DAYS = 7;

// --- ci-init-upgrade -------------------------------------------------------

/** continuation lines joined into one logical line, at most. Real pipelines use a handful. */
const MAX_CONTINUATIONS = 64;
/** longest logical line examined, in characters; the rest of a longer one is not looked at. */
const MAX_LOGICAL_LINE = 8 * 1024;

/**
 * A shell line's text with `\`-continued lines joined, each tagged with the line it starts on.
 *
 * BOUNDED, because a pipeline file is attacker-writable input to this scan: whether a raw line ends
 * in a backslash is decided once per line (never by re-testing the text joined so far), at most
 * {@link MAX_CONTINUATIONS} lines are joined, and a logical line is cut at {@link MAX_LOGICAL_LINE}.
 * The work is linear in the size of the file.
 */
function logicalLines(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  const raw = text.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const start = i + 1;
    const parts: string[] = [];
    let length = 0;
    let joined = 0;
    for (;;) {
      const current = raw[i] ?? "";
      const continued = current.trimEnd().endsWith("\\");
      const piece = continued ? current.trimEnd().slice(0, -1) : current;
      if (length < MAX_LOGICAL_LINE) {
        parts.push(piece.slice(0, MAX_LOGICAL_LINE - length));
        length += piece.length;
      }
      if (!continued || i + 1 >= raw.length || ++joined >= MAX_CONTINUATIONS) break;
      i++;
    }
    out.push({ line: start, text: parts.join(" ") });
  }
  return out;
}

/** drop a ` # comment` tail; a whole-line comment becomes empty. */
function withoutComment(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#") || trimmed.startsWith("//")) return "";
  for (let i = 1; i < line.length; i++) {
    if (line[i] === "#" && (line[i - 1] === " " || line[i - 1] === "\t")) return line.slice(0, i);
  }
  return line;
}

const IAC_BINARIES: ReadonlySet<string> = new Set(["terraform", "tofu", "terragrunt"]);
const UPGRADE_FLAG = /^--?upgrade(?:=true)?$/;
const TF_ARGS_ENV = /^TF_CLI_ARGS(?:_init)?[:=]/;

const bare = (token: string): string => token.replace(/^["'`(]+|["'`);,]+$/g, "");

/**
 * Whether one shell line runs `<terraform|tofu|terragrunt> init … -upgrade` or sets
 * `TF_CLI_ARGS[_init]` to include it. Token-based, with no backtracking: the line is cut at
 * `| & ;`, each piece into whitespace-separated words.
 */
function runsInitUpgrade(code: string): boolean {
  for (const piece of code.split(/[|&;]/)) {
    const tokens = piece
      .split(/\s+/)
      .map(bare)
      .filter((t) => t !== "");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i] ?? "";
      if (TF_ARGS_ENV.test(token)) {
        // the value may start in this token (`TF_CLI_ARGS_init="-upgrade`) or follow it
        const rest = [token.replace(/^[^:=]*[:=]/, ""), ...tokens.slice(i + 1)];
        if (rest.some((t) => UPGRADE_FLAG.test(bare(t)))) return true;
        continue;
      }
      if (!IAC_BINARIES.has(token.split("/").pop() ?? "")) continue;
      let j = i + 1;
      while (j < tokens.length && (tokens[j] ?? "").startsWith("-")) j++; // `-chdir=dir`
      if (tokens[j] !== "init") continue;
      if (tokens.slice(j + 1).some((t) => UPGRADE_FLAG.test(t))) return true;
    }
  }
  return false;
}

export function scanCiInitUpgrade(ciFiles: readonly TextFile[]): Concern[] {
  const concerns: Concern[] = [];
  for (const file of ciFiles) {
    for (const { line, text } of logicalLines(file.text)) {
      const code = withoutComment(text);
      if (!runsInitUpgrade(code)) continue;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: CI_INIT_UPGRADE,
          file: file.path,
          line,
          severity: BAND_SEVERITY["review-required"],
          category: "security",
          evidence:
            `\`${file.path}\` runs \`init -upgrade\` (line ${line}), which ignores the lock file and ` +
            "installs the newest provider release each constraint admits, on every run, with no " +
            "commit and no review",
          remediation_hint:
            "Run plain `init` in the jobs that plan and apply, with `-lockfile=readonly` so a checksum " +
            "the lock file lacks fails the job. Take provider updates in a separate, scheduled job " +
            "that runs `init -upgrade` with no cloud credentials and opens a pull request carrying " +
            `the new lock file for a person to review. ${INCIDENT_NOTE}`,
        }),
      );
    }
  }
  return concerns;
}

// --- auto-merged-provider-updates ------------------------------------------

const MERGE_COMMAND =
  /\bgh\s+pr\s+merge\b|\benable-auto-merge\b|\bauto-?merge\b|\bmerge\s+--auto\b/i;
/** a workflow that limits what it merges by ecosystem or dependency: what that is cannot be judged here. */
const SCOPED_BY_ECOSYSTEM = /outputs\.(?:package-ecosystem|dependency-names|dependency-type)\b/;

function isDependabotConfig(path: string): boolean {
  return /(?:^|\/)dependabot\.ya?ml$/.test(path);
}

function terraformEntries(text: string): { cooldownDays: number }[] | null {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  const updates = (doc as { updates?: unknown } | null)?.updates;
  if (!Array.isArray(updates)) return null;
  const out: { cooldownDays: number }[] = [];
  for (const u of updates) {
    if (typeof u !== "object" || u === null) continue;
    const entry = u as Record<string, unknown>;
    const eco = entry["package-ecosystem"];
    if (eco !== "terraform" && eco !== "opentofu") continue;
    const cooldown = entry.cooldown;
    const days: number[] = [];
    if (typeof cooldown === "object" && cooldown !== null) {
      for (const [key, value] of Object.entries(cooldown)) {
        if (/-days$/.test(key) && typeof value === "number") days.push(value);
      }
    }
    // every kind of update must wait: the smallest declared wait is the one that applies, and a
    // cooldown that names no days waits for none
    out.push({ cooldownDays: days.length > 0 ? Math.min(...days) : 0 });
  }
  return out;
}

function dependabotFindings(updater: readonly TextFile[], ci: readonly TextFile[]): Concern[] {
  const configs = updater.filter((f) => isDependabotConfig(f.path));
  const covered = configs.flatMap((c) =>
    (terraformEntries(c.text) ?? []).map((e) => ({ path: c.path, ...e })),
  );
  if (covered.length === 0) return [];
  // a seven-day cooldown on every terraform entry already waits out a hostile release
  if (covered.every((e) => e.cooldownDays >= SAFE_RELEASE_AGE_DAYS)) return [];
  const config = covered[0]?.path ?? ".github/dependabot.yml";

  const concerns: Concern[] = [];
  for (const file of ci) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file.path)) continue;
    const lines = logicalLines(file.text).map((l) => ({
      line: l.line,
      text: withoutComment(l.text),
    }));
    const code = lines.map((l) => l.text).join("\n");
    if (!/dependabot/i.test(code) || SCOPED_BY_ECOSYSTEM.test(code)) continue;
    const merge = lines.find((l) => MERGE_COMMAND.test(l.text));
    if (!merge) continue;
    concerns.push(
      buildConcern({
        source: NATIVE_SOURCE,
        rule: AUTO_MERGED_PROVIDER_UPDATES,
        file: file.path,
        line: merge.line,
        severity: BAND_SEVERITY["review-required"],
        category: "security",
        evidence:
          `\`${file.path}\` merges Dependabot pull requests automatically (line ${merge.line}) while ` +
          `\`${config}\` has the terraform ecosystem enabled with no cooldown of ${SAFE_RELEASE_AGE_DAYS} ` +
          "days or more, so a new provider release can reach the default branch as soon as its checks pass",
        remediation_hint:
          `Add \`cooldown: { default-days: ${SAFE_RELEASE_AGE_DAYS} }\` to the terraform entry in ` +
          `\`${config}\`, and keep provider updates out of the auto-merge path: scope the workflow to ` +
          "`steps.<id>.outputs.package-ecosystem` values other than terraform, or require a person to " +
          `approve the pull request. ${INCIDENT_NOTE}`,
      }),
    );
  }
  return concerns;
}

/** Renovate config: strict JSON first, then JSON5 with comments and trailing commas removed. */
function parseLooseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // fall through to the lenient reading
  }
  let out = "";
  let inString: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      out += ch === "'" ? '"' : ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  try {
    return JSON.parse(
      out.replace(/,(\s*[}\]])/g, "$1").replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":'),
    );
  } catch {
    return null;
  }
}

const RENOVATE_PATHS = /^(?:\.github\/|\.gitlab\/)?(?:renovate\.json5?|\.renovaterc(?:\.json5?)?)$/;

const TERRAFORM_MANAGER = /^(?:terraform|terragrunt|tflint-plugin|opentofu)/;

function asStrings(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null;
}

/** minimumReleaseAge / stabilityDays as days, or 0 when absent or unreadable. */
function ageDays(rule: Record<string, unknown>): number | null {
  if (typeof rule.stabilityDays === "number") return rule.stabilityDays;
  const age = rule.minimumReleaseAge;
  if (age === undefined) return null;
  if (typeof age === "number") return age;
  const m =
    typeof age === "string"
      ? /^\s*(\d+(?:\.\d+)?)\s*(minute|hour|day|week|month|year)s?\s*$/i.exec(age)
      : null;
  if (!m) return 0;
  const n = Number(m[1]);
  const perDay: Record<string, number> = {
    minute: 1 / 1440,
    hour: 1 / 24,
    day: 1,
    week: 7,
    month: 30,
    year: 365,
  };
  return n * (perDay[(m[2] ?? "").toLowerCase()] ?? 0);
}

/** whether a packageRule's matchers admit a Terraform provider update. */
function ruleMatchesTerraformProvider(rule: Record<string, unknown>): boolean {
  const managers = asStrings(rule.matchManagers);
  if (managers) return managers.some((m) => TERRAFORM_MANAGER.test(m));
  const datasources = asStrings(rule.matchDatasources);
  if (datasources) return datasources.includes("terraform-provider");
  const categories = asStrings(rule.matchCategories);
  if (categories) return categories.includes("terraform");
  const names = [
    ...(asStrings(rule.matchPackageNames) ?? []),
    ...(asStrings(rule.matchDepNames) ?? []),
    ...(asStrings(rule.matchPackagePatterns) ?? []),
    ...(asStrings(rule.matchPackagePrefixes) ?? []),
  ];
  if (names.length > 0) {
    return names.some((n) => /hashicorp|terraform|^\*$|^\/\.\*\/$/i.test(n));
  }
  const files = asStrings(rule.matchFileNames);
  if (files) return files.some((p) => /\.tf\b|terraform/i.test(p));
  // matchers that name a different kind of dependency never reach a provider
  if (rule.matchDepTypes !== undefined || rule.matchLanguages !== undefined) return false;
  return true;
}

function renovateAutomerges(cfg: unknown): boolean {
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) return false;
  const config = cfg as Record<string, unknown>;
  const managers = asStrings(config.enabledManagers);
  if (managers && !managers.some((m) => TERRAFORM_MANAGER.test(m))) return false;
  const presets = asStrings(config.extends) ?? [];
  let automerge =
    config.automerge === true || presets.some((p) => /^:automerge(?:All|Minor|Patch)$/.test(p));
  let age = ageDays(config) ?? 0;
  const rules = Array.isArray(config.packageRules) ? config.packageRules : [];
  for (const raw of rules) {
    if (typeof raw !== "object" || raw === null) continue;
    const rule = raw as Record<string, unknown>;
    if (rule.enabled === false || !ruleMatchesTerraformProvider(rule)) continue;
    if (typeof rule.automerge === "boolean") automerge = rule.automerge;
    const ruleAge = ageDays(rule);
    if (ruleAge !== null) age = ruleAge;
  }
  return automerge && age < SAFE_RELEASE_AGE_DAYS;
}

function renovateFindings(updater: readonly TextFile[]): Concern[] {
  const concerns: Concern[] = [];
  for (const file of updater) {
    if (!RENOVATE_PATHS.test(file.path)) continue;
    if (!renovateAutomerges(parseLooseJson(file.text))) continue;
    const at = /automerge/i.exec(file.text);
    const line = at ? file.text.slice(0, at.index).split("\n").length : 1;
    concerns.push(
      buildConcern({
        source: NATIVE_SOURCE,
        rule: AUTO_MERGED_PROVIDER_UPDATES,
        file: file.path,
        line,
        severity: BAND_SEVERITY["review-required"],
        category: "security",
        evidence:
          `Renovate in \`${file.path}\` merges Terraform provider updates automatically ` +
          `(\`automerge\`, line ${line}) with no minimum release age of ${SAFE_RELEASE_AGE_DAYS} days or ` +
          "more, so a new provider release can reach the default branch as soon as its checks pass",
        remediation_hint:
          `Set \`minimumReleaseAge: "${SAFE_RELEASE_AGE_DAYS} days"\` on the rule, or exclude provider ` +
          'updates from auto-merge — `{ "matchDatasources": ["terraform-provider"], "automerge": false }` ' +
          `— so a person reviews each one. ${INCIDENT_NOTE}`,
      }),
    );
  }
  return concerns;
}

export function scanAutoMergedProviderUpdates(input: {
  updater: readonly TextFile[];
  ci: readonly TextFile[];
}): Concern[] {
  return [...dependabotFindings(input.updater, input.ci), ...renovateFindings(input.updater)];
}
