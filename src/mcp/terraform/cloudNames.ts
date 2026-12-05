/**
 * `name-invalid` and `name-off-convention`: the cloud name a resource is given
 * (its `name` argument), checked against the vendor's rules and the team's
 * convention. Azure only for now; the data is `@arkwarden/nomenclature`, read
 * from Microsoft's own pages.
 *
 * OFF UNLESS THE REPOSITORY HAS A `naming:` BLOCK ([[namingPolicy]]).
 *
 * ONLY LITERAL NAMES. A name built from variables or `format()` is a value this
 * scan cannot know, so it is skipped, never guessed. The plan knows it; this
 * rule reads source.
 *
 * WHY THE TWO RULES ARE BANDED DIFFERENTLY.
 *
 *   - `name-invalid` is `verified`: Microsoft publishes the length and character
 *     rule, and Azure refuses a name that breaks it, so the apply fails. Nothing
 *     about the fix is a judgement, and because Azure never accepted the name, no
 *     resource exists under it: changing it cannot replace anything.
 *   - `name-off-convention` is `advisory`: a convention is a team's choice, and
 *     renaming an existing resource to meet it usually destroys and recreates
 *     it. The finding says what the name should look like; it is a fix only for a
 *     resource the plan shows as new.
 */

import { azureResource } from "@arkwarden/nomenclature/azure";
import { abbreviationFor, checkName } from "@arkwarden/nomenclature/check";
import type { ResourceEntry } from "@arkwarden/nomenclature/types";
import {
  type HclEntry,
  isStringLiteral,
  parseBlocks,
  stripTrailingComment,
  topLevelEntries,
} from "#app/mcp/terraform/hcl";
import { hasConvention, isExempt, type NamingPolicy } from "#app/mcp/terraform/namingPolicy";
import {
  BAND_SEVERITY,
  NAME_INVALID,
  NAME_OFF_CONVENTION,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

type Args = Record<string, unknown>;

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

/**
 * What the convention expects of this name, or null when it holds or this
 * scan cannot say (no abbreviation for the type, so `{abbr}` has nothing to match).
 */
export function conventionProblem(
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
    const location =
      typeof args.location === "string" ? args.location.toLowerCase().replace(/\s+/g, "") : null;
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
  if (policy.preset === "azure-caf") {
    if (abbr === null) return null;
    const lower = name.toLowerCase();
    if (lower.split(/[-_.]+/).includes(abbr)) return null;
    if (!SEPARATORS.test(name) && lower.startsWith(abbr)) return null;
    return (
      `does not contain \`${abbr}\`, Microsoft's abbreviation for ` +
      `${entry.vendor_type ?? "this resource type"} (Cloud Adoption Framework)`
    );
  }
  return null;
}

function invalidHint(entry: ResourceEntry): string {
  const rules = entry.rules!;
  const unique =
    rules.scope === "global"
      ? " The name is global: it must also be unique across all of Azure."
      : "";
  return (
    `Choose a name that meets Microsoft's rule for ${entry.vendor_type ?? "this resource type"}: ` +
    `length ${rules.length_text}; ${rules.allowed_characters}.${unique} Azure refuses the current ` +
    "name, so no resource exists under it and changing it replaces nothing."
  );
}

const OFF_CONVENTION_HINT =
  "Rename it only while the plan shows the resource as new: changing the name of an existing " +
  "Azure resource usually destroys and recreates it, so a plan that shows a replacement must " +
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
      const entry = azureResource(type);
      if (entry === undefined || isExempt(policy, `${type}.${label}`)) continue;
      const entries = topLevelEntries(block.body);
      const nameEntry = entries.find((e) => e.kind === "attr" && e.name === entry.name_attribute);
      const name = literal(nameEntry?.value ?? null);
      if (nameEntry === undefined || name === null) continue;
      const line = block.bodyLine + nameEntry.bodyLine - 1;
      const at = `\`${type}.${label}\``;

      const violations = checkName(entry, name);
      if (violations !== null && violations.length > 0) {
        concerns.push(
          buildConcern({
            source: NATIVE_SOURCE,
            rule: NAME_INVALID,
            file: file.path,
            line,
            severity: BAND_SEVERITY.verified,
            category: "correctness",
            evidence: `The name of ${at} breaks Microsoft's naming rule, so Azure refuses it: ${violations
              .map((v) => v.message)
              .join(" ")}`,
            remediation_hint: invalidHint(entry),
          }),
        );
      }

      if (!convention) continue;
      const problem = conventionProblem(entry, name, argsOf(entries), policy);
      if (problem === null) continue;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: NAME_OFF_CONVENTION,
          file: file.path,
          line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence: `The name "${name}" of ${at} ${problem}.`,
          remediation_hint: OFF_CONVENTION_HINT,
        }),
      );
    }
  }
  return concerns;
}
