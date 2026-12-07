/**
 * `name-invalid` and `name-off-convention`: the cloud name a resource is given
 * (its `name` argument), checked against the vendor's rules and the team's
 * convention. Azure, Google Cloud and AWS; the data is `@arkwarden/nomenclature`,
 * read from Microsoft's naming pages, Google's API reference and AWS's API
 * models. The argument that holds the cloud name is the entry's
 * `name_attribute` (`name`, or `project_id`, `account_id`, `role_id` for
 * some Google types, `bucket` or `function_name` for some AWS types). An AWS
 * type named only by its `Name` tag (`tags.Name`, as for `aws_instance`)
 * has no rules, so `name-invalid` never applies to it; its `Name` key, read
 * from a literal `tags = { ... }` map, is checked against a team `pattern`
 * that has no `{abbr}` (AWS publishes no abbreviations).
 *
 * OFF UNLESS THE REPOSITORY HAS A `naming:` BLOCK ([[namingPolicy]]).
 *
 * ONLY LITERAL NAMES. A name built from variables or `format()` is a value this
 * scan cannot know, so it is skipped, never guessed. The plan knows it; this
 * rule reads source, and [[planCloudNames]] reads a supplied plan.
 *
 * WHY THE TWO RULES ARE BANDED DIFFERENTLY.
 *
 *   - `name-invalid` is `verified`: the vendor publishes the length and character
 *     rule, and the cloud refuses a name that breaks it when the resource is created,
 *     so that apply fails. What the fix is is no judgement: a name that meets the rule.
 *     Whether it is free depends on whether the resource exists. Source cannot say, and
 *     a name that predates the rule (a legacy S3 bucket) was accepted then, so renaming
 *     it replaces the resource: the hint says so, and the plan pass, which knows the
 *     resource is being created, skips one whose existing name it keeps. The band stays:
 *     the claim is that the cloud refuses the name, which holds either way.
 *   - `name-off-convention` is `advisory`: a convention is a team's choice, and
 *     renaming an existing resource to meet it usually destroys and recreates
 *     it. The finding says what the name should look like; it is a fix only for a
 *     resource the plan shows as new.
 */

import { awsResource } from "@arkwarden/nomenclature/aws";
import { azureResource } from "@arkwarden/nomenclature/azure";
import { abbreviationFor, checkName } from "@arkwarden/nomenclature/check";
import { googleResource } from "@arkwarden/nomenclature/google";
import type { NameRules, ResourceEntry } from "@arkwarden/nomenclature/types";
import {
  type HclEntry,
  isStringLiteral,
  matchBraceBody,
  parseBlocks,
  skipNonCode,
  stripTrailingComment,
  topLevelEntries,
} from "#app/mcp/terraform/hcl";
import {
  hasConvention,
  isExempt,
  type NamingPolicy,
  type NamingPreset,
} from "#app/mcp/terraform/namingPolicy";
import {
  BAND_SEVERITY,
  NAME_INVALID,
  NAME_OFF_CONVENTION,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { codeSpan, neutralizeCapped } from "#app/mcp/untrustedContent";

type Args = Record<string, unknown>;

/** What the scan needs to know about the cloud a resource type belongs to. */
interface Cloud {
  lookup: (type: string) => ResourceEntry | undefined;
  /** who publishes the rules and abbreviations */
  vendor: string;
  /** the cloud that refuses a bad name */
  name: string;
  /** the preset that asks for this vendor's abbreviations, and where they come from; null when it publishes none */
  preset: NamingPreset | null;
  framework: string;
  /** the vendor's rule in one line, for the remediation hint */
  ruleText: (rules: NameRules) => string;
}

const sentence = (s: string): string => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

/** A length and a character rule stated in whole sentences, often the same ones: say each once. */
function statedRule(length: string, chars: string): string {
  if (length === "" || chars.includes(length)) return sentence(chars);
  if (length.includes(chars)) return sentence(length);
  return `${sentence(length)} ${sentence(chars)}`;
}

const AZURE: Cloud = {
  lookup: azureResource,
  vendor: "Microsoft",
  name: "Azure",
  preset: "azure-caf",
  framework: "Cloud Adoption Framework",
  // Microsoft states the length as a range ("3-24") beside a phrase for the characters.
  ruleText: (rules) => sentence(`length ${rules.length_text}; ${rules.allowed_characters}`),
};

const GOOGLE: Cloud = {
  lookup: googleResource,
  vendor: "Google",
  name: "Google Cloud",
  preset: "google-blueprint",
  framework: "enterprise foundations blueprint",
  ruleText: ({ length_text: length, allowed_characters: chars }) => statedRule(length, chars),
};

const AWS: Cloud = {
  lookup: awsResource,
  vendor: "AWS",
  name: "AWS",
  preset: null,
  framework: "",
  // The models give a bare range ("1-64", "up to 256"); a curated entry quotes AWS's sentences.
  ruleText: ({ length_text: length, allowed_characters: chars }) =>
    /^(?:\d+-\d+|at least \d+|up to \d+)$/.test(length)
      ? `Length ${length}.${chars === "" ? "" : ` ${sentence(chars)}`}`
      : statedRule(length, chars),
};

/** The cloud a Terraform resource type belongs to, or null for one the scan does not cover. */
export function cloudOf(type: string): Cloud | null {
  if (type.startsWith("azurerm_")) return AZURE;
  if (type.startsWith("google_")) return GOOGLE;
  if (type.startsWith("aws_")) return AWS;
  return null;
}

/** The literal string a right-hand side holds, or null when it is not one. */
export function literal(value: string | null): string | null {
  if (value === null || !isStringLiteral(value)) return null;
  const v = stripTrailingComment(value);
  // An escape or a template directive means the text is not the name as written.
  if (v.includes("\\") || v.includes("%{")) return null;
  return v.slice(1, -1);
}

/** Literal arguments and nested blocks, enough to choose an abbreviation variant (`kind = "OpenAI"`). */
function argsOf(entries: readonly HclEntry[], depth = 0): Args {
  const args: Args = {};
  for (const e of entries) {
    if (e.kind === "attr") {
      const v = literal(e.value);
      if (v !== null) args[e.name] = v;
    } else if (e.kind === "block" && e.value !== null && depth < 2) {
      const list = (args[e.name] as Args[] | undefined) ?? [];
      list.push(argsOf(topLevelEntries(e.value), depth + 1));
      args[e.name] = list;
    }
  }
  return args;
}

/** The `name_attribute` of an AWS type named only by its `Name` tag. */
const NAME_TAG = "tags.Name";
/** `Name = ` or `"Name" = ` at the start of one map item, then the raw value. */
const NAME_KEY = /^(\s*)(?:"Name"|Name)[ \t]*=(?!=)([\s\S]*)$/;

/** The items of a `{ ... }` map body, split on top-level commas and newlines, with their offsets. */
function mapItems(text: string): { text: string; at: number }[] {
  const items: { text: string; at: number }[] = [];
  let depth = 0;
  let from = 0;
  const cut = (to: number, next: number): void => {
    items.push({ text: text.slice(from, to), at: from });
    from = next;
  };
  for (let i = 0; i < text.length; i++) {
    const span = skipNonCode(text, i);
    if (span) {
      // A line comment ends the item before it; a string or heredoc is part of the item.
      if (text[i] === "#" || (text[i] === "/" && text[i + 1] === "/")) cut(i, span.end + 1);
      i = span.end;
      continue;
    }
    const ch = text[i];
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (depth === 0 && (ch === "," || ch === "\n")) cut(i, i + 1);
  }
  cut(text.length, text.length);
  return items;
}

/** The literal value of the argument that holds the cloud name, and its line relative to the body. */
function cloudName(
  entries: readonly HclEntry[],
  attribute: string,
): { name: string; bodyLine: number } | null {
  const e = entries.find((x) => x.kind === "attr" && x.name === attribute);
  const name = literal(e?.value ?? null);
  return e === undefined || name === null ? null : { name, bodyLine: e.bodyLine };
}

/**
 * The literal `Name` key of a literal `tags = { ... }` map: its text, and its
 * 1-based line relative to the block body. Null for a tags value that is not a
 * map written out (`merge()`, a local, a variable), a `Name` that is not a
 * literal string, or a `Name` given twice: it is skipped, never guessed.
 */
function nameTag(entries: readonly HclEntry[]): { name: string; bodyLine: number } | null {
  const tags = entries.find((e) => e.kind === "attr" && e.name === "tags");
  const value = tags?.value ?? null;
  if (tags === undefined || value === null || !tags.complete || !value.startsWith("{")) return null;
  const map = matchBraceBody(value, 0);
  if (map === null || map.end !== value.length - 1) return null;
  const found = mapItems(map.text).flatMap((item) => {
    const m = NAME_KEY.exec(item.text);
    return m ? [{ at: item.at + 1 + m[1]!.length, value: literal(m[2]!.trim()) }] : [];
  });
  const [one, ...more] = found;
  if (one === undefined || more.length > 0 || one.value === null) return null;
  const before = value.slice(0, one.at);
  return { name: one.value, bodyLine: tags.bodyLine + before.split("\n").length - 1 };
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SEPARATORS = /[-_.]/;
/** A free-text slot, bounded so adjacent slots cannot backtrack without limit. */
const WORD = "[a-z0-9]{1,64}";
/** The longest name the convention check reads: it is matched against text from the reviewed pull request, and a longer name is already beyond what a team convention describes. */
const MAX_CONVENTION_NAME = 128;
/** The longest name a vendor's pattern is ever run against, whatever maximum its rule states. */
const MAX_PATTERN_NAME = 1024;

/**
 * The entry to check a name against. A name already longer than the rule allows
 * (or than any cloud name) is reported for its length alone: the pattern, from a
 * vendor's model, never runs on unbounded text from the reviewed pull request.
 */
export function boundedEntry(entry: ResourceEntry, name: string): ResourceEntry {
  const rules = entry.rules;
  if (!rules || rules.pattern === null) return entry;
  if ([...name].length <= Math.min(rules.max_length ?? MAX_PATTERN_NAME, MAX_PATTERN_NAME))
    return entry;
  return { ...entry, rules: { ...rules, pattern: null } };
}

/**
 * What the convention expects of this name, or null when it holds or this
 * scan cannot say (no abbreviation for the type, so `{abbr}` has nothing to match).
 */
export function conventionProblem(
  cloud: Cloud,
  entry: ResourceEntry,
  name: string,
  args: Args,
  policy: NamingPolicy,
): string | null {
  // The name is attacker-controlled text; skip rather than risk a slow match.
  if (name.length > MAX_CONVENTION_NAME) return null;
  const abbr = abbreviationFor(entry, args);
  if (policy.pattern !== null) {
    if (policy.pattern.includes("{abbr}") && abbr === null) return null;
    // Azure resources carry `location`; Google and AWS resources `location` or `region`.
    const where = typeof args.location === "string" ? args.location : args.region;
    const location = typeof where === "string" ? where.toLowerCase().replace(/\s+/g, "") : null;
    const regionCode =
      location !== null && Object.hasOwn(policy.regions, location)
        ? policy.regions[location]
        : undefined;
    const codes = Object.values(policy.regions);
    const slot: Record<string, string> = {
      abbr: escapeRegExp(abbr ?? ""),
      workload: WORD,
      env: policy.env.length > 0 ? `(?:${policy.env.map(escapeRegExp).join("|")})` : WORD,
      region:
        regionCode !== undefined
          ? escapeRegExp(regionCode)
          : codes.length > 0
            ? `(?:${codes.map(escapeRegExp).join("|")})`
            : WORD,
      instance: "[0-9]{1,8}",
    };
    const build = (dropSeparators: boolean): RegExp =>
      new RegExp(
        `^${policy
          .pattern!.split(/(\{[a-z]+\})/)
          .map((part) => {
            const m = /^\{([a-z]+)\}$/.exec(part);
            if (m) return slot[m[1]!] ?? "";
            return escapeRegExp(dropSeparators ? part.replace(/[-_.]/g, "") : part);
          })
          .join("")}$`,
        "i",
      );
    // Where the vendor allows no separators (a storage account), the pattern
    // is met by its words run together.
    if (build(false).test(name) || (!SEPARATORS.test(name) && build(true).test(name))) {
      return null;
    }
    const shown = policy.pattern
      .replace("{abbr}", abbr ?? "{abbr}")
      .replace("{region}", regionCode ?? "{region}");
    const envs = policy.env.length > 0 ? `; {env} is one of ${policy.env.join(", ")}` : "";
    return `does not follow the convention \`${shown}\`${envs}`;
  }
  if (cloud.preset !== null && policy.presets.includes(cloud.preset)) {
    if (abbr === null) return null;
    const lower = name.toLowerCase();
    if (lower.split(/[-_.]+/).includes(abbr)) return null;
    if (!SEPARATORS.test(name) && lower.startsWith(abbr)) return null;
    return (
      `does not contain \`${abbr}\`, ${cloud.vendor}'s abbreviation for ` +
      `${entry.vendor_type ?? "this resource type"} (${cloud.framework})`
    );
  }
  return null;
}

/** The vendor messages, which quote the name: shortened there first so the reason survives the cap, then made inert. */
export function quotedReasons(violations: readonly { message: string }[], name: string): string {
  const short = name.length > 64 ? `${name.slice(0, 64)}…` : name;
  return neutralizeCapped(
    violations.map((v) => v.message.split(`"${name}"`).join(`"${short}"`)).join(" "),
  );
}

/**
 * What to do about a name the cloud refuses. Whether anything exists under it is
 * what the caller knows: a plan that creates the resource says nothing does; source
 * cannot say, and a name that predates the vendor's rule (a legacy S3 bucket) was
 * accepted when the resource was made, so renaming it replaces it.
 */
export function invalidHint(
  cloud: Cloud,
  entry: ResourceEntry,
  existence: "new" | "unknown",
): string {
  const rules = entry.rules!;
  const unique =
    rules.scope === "global"
      ? ` The name is global: it must also be unique across all of ${cloud.name}.`
      : "";
  const consequence =
    existence === "new"
      ? `${cloud.name} refuses the name when it creates the resource, and the plan creates it, so ` +
        "nothing exists under the name and changing it replaces nothing."
      : `${cloud.name} refuses the name when it creates a resource. If this resource already ` +
        `exists under this name, ${cloud.name} accepted it under older rules and renaming it replaces ` +
        "it (destroy, then create): check the plan before you rename, or add its address to " +
        "`naming.exempt` in .arkwarden.yml. For a resource not yet created, nothing exists under the " +
        "name and changing it replaces nothing.";
  return (
    `Choose a name that meets ${cloud.vendor}'s rule for ${entry.vendor_type ?? "this resource type"}: ` +
    `${cloud.ruleText(rules)}${unique} ${consequence}`
  );
}

const nameTagHint =
  "A Name tag usually updates in place, with no replacement, but whatever finds the resource by that " +
  "name (a data source, a script, a dashboard) must change with it. For a resource the team keeps as " +
  "it is, add its address to `naming.exempt` in .arkwarden.yml, or keep the finding as a record.";

const offConventionHint = (cloud: Cloud): string =>
  "Rename it only while the plan shows the resource as new: changing the name of an existing " +
  `${cloud.name} resource usually destroys and recreates it, so a plan that shows a replacement must ` +
  "not go ahead. For a resource that already exists, add its address to `naming.exempt` in " +
  ".arkwarden.yml, or keep the finding as a record.";

/**
 * Scan an already-read tree. Pure. Returns nothing without a policy, so the
 * rules cost nothing on the repositories that have not opted in.
 */
export function scanCloudNames(
  files: readonly SourceFile[],
  policy: NamingPolicy | null,
): Concern[] {
  if (policy === null) return [];
  const convention = hasConvention(policy);
  const concerns: Concern[] = [];
  for (const file of files) {
    for (const block of parseBlocks(file.hcl, ["resource"])) {
      const [type = "", label = ""] = block.labels;
      const cloud = cloudOf(type);
      const entry = cloud?.lookup(type);
      if (cloud === null || entry === undefined || isExempt(policy, `${type}.${label}`)) continue;
      const entries = topLevelEntries(block.body);
      const byTag = entry.name_attribute === NAME_TAG;
      // A Name tag has no vendor rule, and AWS gives no abbreviation for `{abbr}` to fill.
      if (byTag && (policy.pattern === null || policy.pattern.includes("{abbr}"))) continue;
      const found = byTag ? nameTag(entries) : cloudName(entries, entry.name_attribute);
      if (found === null) continue;
      const { name } = found;
      const line = block.bodyLine + found.bodyLine - 1;
      const at = codeSpan(`${type}.${label}`);

      const violations = byTag ? null : checkName(boundedEntry(entry, name), name);
      if (violations !== null && violations.length > 0) {
        concerns.push(
          buildConcern({
            source: NATIVE_SOURCE,
            rule: NAME_INVALID,
            file: file.path,
            line,
            severity: BAND_SEVERITY.verified,
            category: "correctness",
            evidence: `The name of ${at} breaks ${cloud.vendor}'s naming rule, so ${cloud.name} refuses it: ${quotedReasons(violations, name)}`,
            remediation_hint: invalidHint(cloud, entry, "unknown"),
          }),
        );
      }

      if (!convention) continue;
      const problem = conventionProblem(cloud, entry, name, argsOf(entries), policy);
      if (problem === null) continue;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: NAME_OFF_CONVENTION,
          file: file.path,
          line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence: `The ${byTag ? "Name tag" : "name"} "${neutralizeCapped(name, MAX_CONVENTION_NAME)}" of ${at} ${problem}.`,
          remediation_hint: byTag ? nameTagHint : offConventionHint(cloud),
        }),
      );
    }
  }
  return concerns;
}
