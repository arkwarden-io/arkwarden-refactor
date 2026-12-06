/**
 * `name-invalid` and `name-off-convention`: the cloud name a resource is given
 * (its `name` argument), checked against the vendor's rules and the team's
 * convention. Azure, Google Cloud and AWS; the data is `@arkwarden/nomenclature`,
 * read from Microsoft's naming pages, Google's API reference and AWS's API
 * models. The argument that holds the cloud name is the entry's
 * `name_attribute` (`name`, or `project_id`, `account_id`, `role_id` for
 * some Google types, `bucket` or `function_name` for some AWS types). An AWS
 * type named only by its `Name` tag (`tags.Name`, as for `aws_instance`)
 * has no rules and no argument to read, so it is not checked.
 *
 * OFF UNLESS THE REPOSITORY HAS A `naming:` BLOCK ([[namingPolicy]]).
 *
 * ONLY LITERAL NAMES. A name built from variables or `format()` is a value this
 * scan cannot know, so it is skipped, never guessed. The plan knows it; this
 * rule reads source.
 *
 * WHY THE TWO RULES ARE BANDED DIFFERENTLY.
 *
 *   - `name-invalid` is `verified`: the vendor publishes the length and character
 *     rule, and the cloud refuses a name that breaks it, so the apply fails. Nothing
 *     about the fix is a judgement, and because the cloud never accepted the name, no
 *     resource exists under it: changing it cannot replace anything.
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
  parseBlocks,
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
import { neutralizeCapped } from "#app/mcp/untrustedContent";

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
function cloudOf(type: string): Cloud | null {
  if (type.startsWith("azurerm_")) return AZURE;
  if (type.startsWith("google_")) return GOOGLE;
  if (type.startsWith("aws_")) return AWS;
  return null;
}

/** The literal string a right-hand side holds, or null when it is not one. */
function literal(value: string | null): string | null {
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
function boundedEntry(entry: ResourceEntry, name: string): ResourceEntry {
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
function conventionProblem(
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
function quotedReasons(violations: readonly { message: string }[], name: string): string {
  const short = name.length > 64 ? `${name.slice(0, 64)}…` : name;
  return neutralizeCapped(
    violations.map((v) => v.message.split(`"${name}"`).join(`"${short}"`)).join(" "),
  );
}

function invalidHint(cloud: Cloud, entry: ResourceEntry): string {
  const rules = entry.rules!;
  const unique =
    rules.scope === "global"
      ? ` The name is global: it must also be unique across all of ${cloud.name}.`
      : "";
  return (
    `Choose a name that meets ${cloud.vendor}'s rule for ${entry.vendor_type ?? "this resource type"}: ` +
    `${cloud.ruleText(rules)}${unique} ${cloud.name} refuses the current ` +
    "name, so no resource exists under it and changing it replaces nothing."
  );
}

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
      const nameEntry = entries.find((e) => e.kind === "attr" && e.name === entry.name_attribute);
      const name = literal(nameEntry?.value ?? null);
      if (nameEntry === undefined || name === null) continue;
      const line = block.bodyLine + nameEntry.bodyLine - 1;
      const at = `\`${type}.${label}\``;

      const violations = checkName(boundedEntry(entry, name), name);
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
            remediation_hint: invalidHint(cloud, entry),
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
          evidence: `The name "${neutralizeCapped(name, MAX_CONVENTION_NAME)}" of ${at} ${problem}.`,
          remediation_hint: offConventionHint(cloud),
        }),
      );
    }
  }
  return concerns;
}
