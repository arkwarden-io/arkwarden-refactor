/**
 * `name-invalid` and `name-off-convention` for a name a variable builds, read from
 * the plan the workflow supplied ([[suppliedPlan]]).
 *
 * [[cloudNames]] judges only LITERAL names: a name built from `var.env` or
 * `format()` is a value source cannot give. A `terraform show -json` plan can. This
 * scan reads it and applies the same checks to the planned name, so the same two
 * rules cover the names source cannot.
 *
 *   - Only a resource the plan CREATES (a create, or the create half of a
 *     replacement): a name that is not being set is not judged, and an in-place
 *     update cannot rename anything. A replacement whose existing resource already
 *     holds the same name is skipped too: it exists under that name (one that predates
 *     the vendor's rule, say), and the name is not what replaces it.
 *   - Only a type the nomenclature data covers, whose name argument in source is NOT
 *     a literal. A literal name is [[cloudNames]]'s, so no name is reported twice.
 *   - A value the plan marks unknown (`after_unknown`), or that a redacted plan hides
 *     behind a marker, is skipped: it is not a name. So is one it marks sensitive
 *     (`after_sensitive`): an unredacted plan still holds it, and it is never quoted.
 *   - The finding sits at the name argument of the resource BLOCK the address maps
 *     to, through its module calls and with the `count` / `for_each` key dropped. An
 *     address that maps to no block, or to more than one (the same address in two
 *     root modules), is never guessed: it is reported as a coverage gap instead of
 *     placed at a file that may be the wrong one.
 *
 * ONE FINDING PER NAME ARGUMENT. A `for_each` that plans ten buckets from one block
 * has one name argument to fix; the finding names the first instance and counts the
 * rest.
 *
 * WHAT THE RE-SCAN CAN SHOW. The plan is the one the workflow produced before any
 * edit, and the re-scan reads that same plan. So a finding clears only when the name
 * argument really changed: a fix that writes the name as a literal moves the block out
 * of this scan and into [[cloudNames]], which judges it; a fix that changes what feeds
 * the name is shown only by a plan made after it. An edit to anything else does NOT
 * clear it: another argument of the block changing leaves the finding where it was, and a
 * renamed label (the plan no longer maps to one block) is reported as a gap,
 * `plan-names-unplaced`, which makes the re-scan unable to call the finding fixed.
 */

import { checkName } from "@arkwarden/nomenclature/check";
import type { ResourceEntry } from "@arkwarden/nomenclature/types";
import {
  boundedEntry,
  cloudOf,
  conventionProblem,
  invalidHint,
  literal,
  quotedReasons,
} from "#app/mcp/terraform/cloudNames";
import {
  indexTfModuleCalls,
  indexTfResources,
  locateResource,
  type TfModuleCall,
  type TfResourceEntry,
} from "#app/mcp/terraform/cspm";
import { type HclBlock, parseBlocks, topLevelEntries } from "#app/mcp/terraform/hcl";
import { hasConvention, isExempt, type NamingPolicy } from "#app/mcp/terraform/namingPolicy";
import {
  BAND_SEVERITY,
  NAME_INVALID,
  NAME_OFF_CONVENTION,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import type { PlanFile, PlanResourceChange } from "#app/mcp/terraform/plan";
import { REDACTED, REDACTED_CHANGED } from "#app/mcp/terraform/planRedact";
import { count } from "#app/mcp/terraform/prose";
import { stripIndices } from "#app/mcp/terraform/refactor/addresses";
import { PLAN_NAMES_UNPLACED_CHECK } from "#app/mcp/terraform/scanCoverage";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern, type CoverageGap } from "#app/mcp/terraform/types";
import { codeSpan as code, neutralizeCapped } from "#app/mcp/untrustedContent";

/** The longest name or address quoted in a finding: both come from a plan built from the reviewed pull request. */
const MAX_QUOTED = 128;
/** How many other instances a finding lists by address. */
const MAX_LISTED = 3;

/** Text from the plan, quoted so it cannot break out of the finding's markdown, add a link or mention anyone. */
const quoted = (s: string): string => `"${neutralizeCapped(s, MAX_QUOTED)}"`;

/** The planned value of the cloud name, or null when the plan does not state one. */
function plannedName(rc: PlanResourceChange, attribute: string): string | null {
  const value = rc.after?.[attribute];
  if (typeof value !== "string" || value === "") return null;
  if (value === REDACTED || value === REDACTED_CHANGED) return null;
  // an unredacted plan still holds a value Terraform marks sensitive (a name from a sensitive variable): never quoted
  if (isMarked(rc.afterSensitive, attribute)) return null;
  if (isMarked(rc.afterUnknown, attribute)) return null;
  return value;
}

/** True when a plan's `after_unknown` / `after_sensitive` mirror marks `attribute` (or, as `true`, everything). */
function isMarked(mirror: unknown, attribute: string): boolean {
  if (mirror === true) return true;
  return (
    typeof mirror === "object" &&
    mirror !== null &&
    (mirror as Record<string, unknown>)[attribute] === true
  );
}

/** The name argument a plan entry maps to: where to report. */
interface Site {
  file: string;
  /** line of the name argument */
  line: number;
}

/**
 * Where the name a plan gives a resource sits in source.
 *
 *   - `site`: the name argument of the one block the address maps to, and it is built from
 *     something other than a literal.
 *   - `elsewhere`: the block is found but is not this scan's: the provider defaults the name
 *     (no argument), or the argument is a literal, which [[cloudNames]] judges. A plan made
 *     before a fix wrote the name as a literal lands here, which is how that fix clears it.
 *   - `unplaced`: no single block can be named, so nothing can be reported: the address maps to
 *     no block (a renamed or removed label, a module outside the repository), to several (the
 *     same address in two root modules), or the block is one of several of the same type and
 *     label that the plan contradicts.
 */
type Placement = { kind: "site"; site: Site } | { kind: "elsewhere" } | { kind: "unplaced" };

const UNPLACED: Placement = { kind: "unplaced" };
const ELSEWHERE: Placement = { kind: "elsewhere" };

/**
 * Maps plan addresses to the resource blocks of the tree. Built once per scan, and
 * only when some planned name is worth reporting. A placement is the same for every
 * instance of one block, so it is worked out once per address without its keys.
 */
function siteFinder(
  files: readonly SourceFile[],
): (rc: PlanResourceChange, attribute: string) => Placement {
  const sources = files.map((f) => ({ file: f.path, hcl: f.hcl }));
  const index: TfResourceEntry[] = indexTfResources(sources);
  const modules: TfModuleCall[] = indexTfModuleCalls(sources);
  const hcl = new Map(files.map((f) => [f.path, f.hcl]));
  const blocks = new Map<string, HclBlock[]>();
  const blocksOf = (file: string): HclBlock[] => {
    let found = blocks.get(file);
    if (found === undefined) {
      found = parseBlocks(hcl.get(file) ?? "", ["resource"]);
      blocks.set(file, found);
    }
    return found;
  };
  // how many blocks of the tree share each `type.label`: more than one means the plan's root
  // module could be any of them
  const copies = new Map<string, number>();
  for (const e of index) copies.set(e.address, (copies.get(e.address) ?? 0) + 1);
  const placed = new Map<string, Placement>();

  const place = (rc: PlanResourceChange, attribute: string): Placement => {
    // Every directory is a candidate root (the plan does not say which one it is of): the
    // repository root first, then any other, and only exactly one block is a match.
    const found = locateResource(rc.address, ".", index, modules);
    if (found.kind !== "found") return UNPLACED;
    const { file, name } = found.entry;
    const block = blocksOf(file).find((b) => b.labels[0] === rc.type && b.labels[1] === name);
    if (!block) return UNPLACED;
    const entries = topLevelEntries(block.body);
    const nameEntry = entries.find((e) => e.kind === "attr" && e.name === attribute);
    if (nameEntry === undefined || literal(nameEntry.value) !== null) return ELSEWHERE;
    // A plan can be stale: an argument edited after it was made is no reason to drop the
    // finding, or the fix loop would count it as fixed when the name never changed. Where
    // this is the only block of its type and label there is no other place the plan could
    // be about, so it stands. Where others exist (the same resource in another root module),
    // the plan is about the one it agrees with on every literal argument; if this is not
    // that one, nothing can be said, and no file is guessed.
    if ((copies.get(found.entry.address) ?? 0) > 1) {
      for (const e of entries) {
        if (e.kind !== "attr") continue;
        const written = literal(e.value);
        const planned = rc.after?.[e.name];
        if (written !== null && typeof planned === "string" && planned !== written) return UNPLACED;
      }
    }
    return { kind: "site", site: { file, line: block.bodyLine + nameEntry.bodyLine - 1 } };
  };

  return (rc, attribute) => {
    const key = `${stripIndices(rc.address)}\0${attribute}`;
    let found = placed.get(key);
    if (found === undefined) {
      found = place(rc, attribute);
      placed.set(key, found);
    }
    return found;
  };
}

/** The instances of one name argument that break one rule: the first is quoted, a few are listed, the rest counted. */
interface Group {
  first: string;
  /** the first few other instances, by address */
  listed: string[];
  /** every other instance, so a repeated address is counted once */
  others: Set<string>;
  /** the finding, given the listed instances and how many others there are */
  concern: (listed: readonly string[], count: number) => Concern;
}

/**
 * Scan a plan for the names the source scan could not read. Pure. Returns nothing
 * without a policy or a plan, so the rules cost nothing on a repository that has
 * not opted in or supplied one.
 */
export function scanPlanCloudNames(
  files: readonly SourceFile[],
  policy: NamingPolicy | null,
  plan: PlanFile | null,
): PlanNameScan {
  if (policy === null || plan === null) return { concerns: [], gaps: [] };
  const convention = hasConvention(policy);
  let find: ReturnType<typeof siteFinder> | undefined;
  const groups = new Map<string, Group>();
  // addresses (no instance key) the plan gives a bad name that no single block could be named for
  const unplaced = new Set<string>();

  /** Record that `address` breaks `rule` at `site`; the first to do so builds the finding. */
  const add = (rule: string, site: Site, address: string, concern: Group["concern"]): void => {
    const key = `${rule}\0${site.file}\0${site.line}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { first: address, listed: [], others: new Set(), concern });
    } else if (group.first !== address && !group.others.has(address)) {
      group.others.add(address);
      if (group.listed.length < MAX_LISTED) group.listed.push(address);
    }
  };

  for (const rc of plan.resourceChanges) {
    if (rc.mode !== "managed" || !rc.actions.includes("create") || rc.after === null) continue;
    const cloud = cloudOf(rc.type);
    const entry: ResourceEntry | undefined = cloud?.lookup(rc.type);
    if (cloud === null || entry === undefined) continue;
    if (
      isExempt(policy, `${rc.type}.${rc.name}`) ||
      isExempt(policy, rc.address) ||
      isExempt(policy, stripIndices(rc.address))
    ) {
      continue;
    }
    const name = plannedName(rc, entry.name_attribute);
    if (name === null) continue;
    // A replacement that keeps the name its resource already has is not caused by the name:
    // the resource exists under it (a name that predates the vendor's rule), so a rename here
    // would replace something that is not being replaced for it.
    if (rc.before?.[entry.name_attribute] === name) continue;

    const violations = checkName(boundedEntry(entry, name), name);
    const invalid = violations !== null && violations.length > 0 ? violations : null;
    const problem = convention ? conventionProblem(cloud, entry, name, rc.after, policy) : null;
    if (invalid === null && problem === null) continue;

    find ??= siteFinder(files);
    const placement = find(rc, entry.name_attribute);
    if (placement.kind === "unplaced") unplaced.add(stripIndices(rc.address));
    if (placement.kind !== "site") continue;
    const { site } = placement;
    const at = code(rc.address);

    if (invalid !== null) {
      // the vendor's messages quote the name, which is plan text: shortened, one line, made inert
      const reason = quotedReasons(invalid, name);
      add(NAME_INVALID, site, rc.address, (listed, count) =>
        buildConcern({
          source: NATIVE_SOURCE,
          rule: NAME_INVALID,
          file: site.file,
          line: site.line,
          severity: BAND_SEVERITY.verified,
          category: "correctness",
          evidence:
            `The supplied plan creates ${at} with the name ${quoted(name)}, which breaks ` +
            `${cloud.vendor}'s naming rule, so ${cloud.name} refuses it: ${reason}` +
            othersNote(listed, count),
          remediation_hint:
            `${invalidHint(cloud, entry, "new")} The name is built from other values, so change what feeds ` +
            "it or write it as a literal; this finding is read from the supplied plan, which a " +
            "literal name that meets the rule clears, and any other change clears only in a new plan.",
        }),
      );
    }
    if (problem !== null) {
      add(NAME_OFF_CONVENTION, site, rc.address, (listed, count) =>
        buildConcern({
          source: NATIVE_SOURCE,
          rule: NAME_OFF_CONVENTION,
          file: site.file,
          line: site.line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence:
            `The supplied plan creates ${at} with the name ${quoted(name)}, which ${problem}.` +
            othersNote(listed, count),
          remediation_hint:
            `The plan shows ${at} as new, so a new name replaces nothing that exists yet: change ` +
            "what feeds the name, or write it as a literal. Where the plan shows a replacement of a " +
            `resource that exists, check that nothing relies on its current name; for a ${cloud.name} ` +
            "resource you keep as it is, add its address to `naming.exempt` in .arkwarden.yml.",
        }),
      );
    }
  }
  return {
    concerns: [...groups.values()].map((g) => g.concern(g.listed, g.others.size)),
    gaps: unplaced.size > 0 ? [unplacedGap(unplaced)] : [],
  };
}

/** What a plan scan found, and what it could not place. */
export interface PlanNameScan {
  concerns: Concern[];
  gaps: CoverageGap[];
}

/**
 * The gap for names the plan gives that break a rule but map to no single block. Silence there
 * would be read as clean, and a finding placed before an edit that stopped the plan mapping
 * would read as fixed; as a gap, the re-scan reports the source as unable to vouch for it.
 */
function unplacedGap(addresses: ReadonlySet<string>): CoverageGap {
  const listed = [...addresses]
    .slice(0, MAX_LISTED)
    .map((a) => code(a))
    .join(", ");
  const more = addresses.size > MAX_LISTED ? ` and ${addresses.size - MAX_LISTED} more` : "";
  return {
    check: PLAN_NAMES_UNPLACED_CHECK,
    reason:
      `the supplied plan gives ${count(addresses.size, "resource")} a name that breaks a naming rule, ` +
      `but it could not be placed in source (${listed}${more}): no single resource block matches the ` +
      "address, so nothing was reported or cleared for it",
  };
}

/** The sentence saying how many other instances of the same name argument break the same rule. */
function othersNote(listed: readonly string[], count: number): string {
  if (count === 0) return "";
  const names = listed.map((a) => code(a)).join(", ");
  const more = count > listed.length ? ` and ${count - listed.length} more` : "";
  return ` ${count} other instance${count === 1 ? "" : "s"} of the same name argument break it too: ${names}${more}.`;
}
