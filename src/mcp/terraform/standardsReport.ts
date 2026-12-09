/**
 * RPT — the standards report (G11).
 *
 * The first artefact a user sees on a handed-over estate, and a different
 * question from [[assess]]: that one is a SECURITY posture scorecard driven by
 * scanner severity, this one asks what conventions the repository actually
 * follows, where it departs from them, and what is already conforming.
 *
 * A rendering over the frozen native rule set — it invents no rule. Everything
 * it reports either comes from `NATIVE_RULES`, is an OBSERVATION counted off the
 * tree, or is the one thing the Terraform CLI adjudicates for itself: whether
 * the tree is `terraform fmt` clean. That last row is not a native rule (there
 * is nothing for the pack to re-implement) but it owes a reader the same three
 * answers every rule owes, so it travels through the same lists rather than a
 * parallel field of its own.
 *
 * THE ONE DISCIPLINE THIS FILE EXISTS TO ENFORCE: **no invented conventions.**
 * A convention is something the repository demonstrably does, so a dimension
 * with nothing to observe reports `not-applicable` and never `followed`. A repo
 * with no module calls has no module-pinning convention — saying "100% pinned"
 * about zero modules is a claim with no evidence behind it, and it is the same
 * class of dishonesty as `unmapped_attributes: []` on a module nobody read.
 * `not-applicable` is this file's `null`.
 *
 * THE SAME DISCIPLINE, ONE LEVEL DOWN: a rule that did not RUN is never
 * reported as conforming. Two of the eighteen read the installed provider schema
 * (`SCHEMA_BACKED_RULES`) and go blind together when it is unavailable — no
 * `terraform init`, or no terraform at all, which is the ordinary case on a
 * plain CI runner. Listing them under "already conforming" would turn "we never
 * looked" into "we looked and it was fine", which is the single most misleading
 * thing a handover report could say. They are reported as `inconclusive`, with
 * the scanner's own reason. The formatting row goes through exactly the same
 * gate: no `terraform`/`tofu` on the runner, or the fmt scanner gated off by
 * `tools_enabled`, and the row is `inconclusive` — never a silent pass.
 *
 * AND WHY VIOLATIONS AND CONVENTIONS ARE SEPARATE LISTS. Six of the eighteen
 * native rules are `category: "style"` and deliberately cite no compliance
 * control — see [[nativeRules]]. Rendering a missing `description` beside a
 * missing `required_version` under one "violations" heading would present a
 * convention as a gate. They are counted apart, and the summary says so.
 */

import { parseModuleInterfaceSites } from "#app/mcp/modules";
import { classifyRootDirs, groupFilesByDir } from "#app/mcp/roots";
import type { IdentifierStyle } from "#app/mcp/terraform/identifierStyle";
import { hasConvention, type NamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { PROVIDER_SCHEMA_GAP } from "#app/mcp/terraform/nativeRuleScanners";
import {
  AUTO_MERGED_PROVIDER_UPDATES,
  CI_INIT_UPGRADE,
  COMMITTED_STATE_FILE,
  IDENTIFIER_STYLE,
  MISSING_PROVIDER_LOCK_FILE,
  NAME_INVALID,
  NAME_OFF_CONVENTION,
  NATIVE_RULES,
  NATIVE_SOURCE,
  type NativeBand,
  type NativeRule,
  nativeRuleOf,
  OPT_IN_RULES,
  PROVIDER_VERSION_RANGE,
  SCHEMA_BACKED_RULES,
} from "#app/mcp/terraform/nativeRules";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import type { PlanFile } from "#app/mcp/terraform/plan";
import { count, verb } from "#app/mcp/terraform/prose";
import { collectModuleProvenance } from "#app/mcp/terraform/refactor/provenance";
import { PLAN_NAMES_UNPLACED_CHECK } from "#app/mcp/terraform/scanCoverage";
import { parseRequiredProviders, scanFmt } from "#app/mcp/terraform/scanners";
import {
  describeTruncation,
  readTfTree,
  type SourceFile,
  type TreeTruncation,
} from "#app/mcp/terraform/tree";
import type { Concern, ScannerOutcome } from "#app/mcp/terraform/types";
import { spansMajors } from "#app/mcp/terraform/versionGuard";
import { pushInto } from "#app/utils/collect";
import { tableCell } from "#app/utils/markdownTable";

/**
 * How consistently the repository follows one convention.
 *
 * `not-applicable` is the load-bearing value: it means there was nothing to
 * observe, which is NOT the same as "followed". Every other verdict is a count
 * of real instances.
 */
type ConventionVerdict = "followed" | "mixed" | "not-followed" | "not-applicable";

export interface ConventionObservation {
  /** stable id, for a UI to key on. */
  id: string;
  title: string;
  verdict: ConventionVerdict;
  /** instances that follow the convention. */
  adopted: number;
  /** instances observed at all. Zero ⇒ `not-applicable`, always. */
  total: number;
  /** what was counted, in the report's own words. */
  evidence: string;
}

/**
 * The fraction above which a convention counts as the repository's, and below
 * which it is not one at all.
 *
 * A convention is a majority practice, not a unanimous one — a single unpinned
 * module in a repo of forty does not mean the estate has no pinning convention,
 * it means one call departs from it. `mixed` is the honest middle and is
 * deliberately wide: it is the verdict that says "there is no settled practice
 * here", which is the most useful thing a handover report can tell someone.
 */
const FOLLOWED_AT = 0.9;
const NOT_FOLLOWED_BELOW = 0.1;

function verdictFor(adopted: number, total: number): ConventionVerdict {
  if (total === 0) return "not-applicable";
  const ratio = adopted / total;
  if (ratio >= FOLLOWED_AT) return "followed";
  if (ratio <= NOT_FOLLOWED_BELOW) return "not-followed";
  return "mixed";
}

function observe(
  id: string,
  title: string,
  adopted: number,
  total: number,
  evidence: (adopted: number, total: number) => string,
): ConventionObservation {
  return {
    id,
    title,
    verdict: verdictFor(adopted, total),
    adopted,
    total,
    evidence:
      total === 0 ? "nothing of this kind is declared in the repository" : evidence(adopted, total),
  };
}

/**
 * Count the conventions the repository demonstrably follows. Pure.
 *
 * Every dimension here is one the native pack can already see, because a report
 * that observed something no rule can act on would be telling a reader about a
 * problem the product cannot help with.
 */
export function observeConventions(files: SourceFile[]): ConventionObservation[] {
  const byDir = groupFilesByDir(files);
  const { roots } = classifyRootDirs(byDir);

  // --- external module calls: pinned to one revision? ---
  const provenance = collectModuleProvenance(files);
  const pinned = provenance.filter((p) => p.pinned).length;

  // --- provider requirements: confined to one major? ---
  let providerTotal = 0;
  let providerPinned = 0;
  for (const { hcl } of files) {
    for (const req of parseRequiredProviders(hcl)) {
      providerTotal++;
      if (req.version !== null && !spansMajors(req.version)) providerPinned++;
    }
  }

  // --- roots: is a CLI version constrained? ---
  const REQUIRED_VERSION = /(?:^|\n)\s*required_version\s*=/;
  let rootTotal = 0;
  let rootConstrained = 0;
  for (const [dir, dirFiles] of byDir) {
    if (!roots.has(dir)) continue;
    rootTotal++;
    if (REQUIRED_VERSION.test(dirFiles.map((f) => f.hcl).join("\n"))) rootConstrained++;
  }

  // --- module interfaces: typed, and described? ---
  let varTotal = 0;
  let varTyped = 0;
  let varDescribed = 0;
  let outTotal = 0;
  let outDescribed = 0;
  // module variables only, for the documentation dimension — counted in the
  // SAME pass. Deriving it separately meant parsing every interface in the tree
  // a second time to reach a number the first pass already had in hand.
  let moduleVarTotal = 0;
  for (const [dir, dirFiles] of byDir) {
    const isModule = !roots.has(dir);
    for (const { hcl } of dirFiles) {
      const { variables, outputs } = parseModuleInterfaceSites(hcl);
      for (const v of variables) {
        varTotal++;
        if (v.type !== null) varTyped++;
        // A description is only a convention where somebody reads it, which is
        // the same scoping `undocumented-variable` uses. Counting a root's
        // variables here would report a convention the repo has no reason to
        // hold.
        if (isModule) {
          moduleVarTotal++;
          if (v.description !== null) varDescribed++;
        }
      }
      if (!isModule) continue;
      for (const o of outputs) {
        outTotal++;
        if (o.description !== null) outDescribed++;
      }
    }
  }

  return [
    observe(
      "module-pinning",
      "External module calls are pinned to one revision",
      pinned,
      provenance.length,
      (a, t) =>
        `${a} of ${count(t, "external module call")} ${verb(t, "pins", "pin")} a tag, a commit or an exact version`,
    ),
    observe(
      "provider-pinning",
      "Provider requirements are confined to one major",
      providerPinned,
      providerTotal,
      (a, t) =>
        `${a} of ${count(t, "provider requirement")} cannot cross a major on the next \`init\``,
    ),
    observe(
      "root-version-constraint",
      "Root modules constrain the Terraform CLI version",
      rootConstrained,
      rootTotal,
      (a, t) =>
        `${a} of ${count(t, "root module")} ${verb(t, "declares", "declare")} \`required_version\``,
    ),
    observe(
      "typed-variables",
      "Variables declare a type",
      varTyped,
      varTotal,
      (a, t) =>
        `${a} of ${count(t, "variable")} ${verb(t, "declares", "declare")} an explicit \`type\``,
    ),
    observe(
      "documented-variables",
      "Module variables carry a description",
      varDescribed,
      moduleVarTotal,
      (a, t) =>
        `${a} of ${count(t, "module variable")} ${verb(t, "carries", "carry")} a \`description\``,
    ),
    observe(
      "documented-outputs",
      "Module outputs carry a description",
      outDescribed,
      outTotal,
      (a, t) =>
        `${a} of ${count(t, "module output")} ${verb(t, "carries", "carry")} a \`description\``,
    ),
  ];
}

/** One rule's findings, collapsed to a row. */
interface RuleRollup {
  rule: string;
  title: string;
  band: NativeBand;
  count: number;
  /** where to start reading — the first finding, in file order. */
  first: { file: string; line: number | null };
}

export interface StandardsReport {
  /** what the repository demonstrably does. Never invented — see the module note. */
  conventions: ConventionObservation[];
  /** departures from a rule that states a DEFECT: a missing constraint, a
   *  deprecated argument. These are the ones a gate may reasonably act on. */
  violations: RuleRollup[];
  /** departures from a rule that states a CONVENTION (`category: "style"`).
   *  Counted apart because these six rules cite no compliance control by
   *  design, and rendering them beside a violation would present a preference
   *  as a gate. */
  convention_departures: RuleRollup[];
  /** rules that COULD have fired here, DID run, and found nothing. Only rules
   *  whose subject exists in this tree — see [[conformingRules]]. Plus the
   *  formatting row when `terraform fmt -check` ran clean. */
  conforming: { rule: string; title: string }[];
  /** rules whose subject exists but which could not run, with the scanner's own
   *  reason. Kept out of `conforming` deliberately: "we never looked" reported
   *  as "we looked and it was fine" is the most misleading thing this report
   *  could say. */
  inconclusive: { rule: string; title: string; reason: string }[];
  /** present ONLY when the workspace walk was bounded before it finished, in
   *  which case every count below is a floor over an unknown total. Absent on
   *  the ordinary path, so its presence is the signal. */
  coverage_gap?: string;
  summary: {
    violations: number;
    convention_departures: number;
    /** rules that ran and found nothing, out of the rules that could have
     *  produced a finding here. */
    conforming: number;
    /** rules that could not run — excluded from `conforming`, never silent. */
    inconclusive: number;
    applicable_rules: number;
    /** how many `.tf` files the report actually read. Paired with `complete`,
     *  this is what lets a reader size the gap rather than guess at it. */
    files_scanned: number;
    /** false when the walk was truncated — the estate is larger than what was
     *  read, and every number here describes only the part that was. */
    complete: boolean;
    /** true when nothing at all was reported IN WHAT WAS SCANNED. Read with
     *  `complete`: clean-and-incomplete is not a clean estate. */
    clean: boolean;
  };
}

/**
 * Which native rules this tree could possibly have produced a finding from.
 *
 * "Conforming" has to mean "this rule looked and found nothing", not "this rule
 * did not apply". Reporting the S3-split rule as conforming on a repo with no
 * S3 buckets is the same invented claim the convention half is careful to avoid,
 * one level down.
 *
 * Applicability is decided by the SUBJECT existing, which is the coarsest test
 * that cannot over-claim: a rule about `aws_s3_bucket` is applicable when the
 * tree declares one. Rules whose subject is the tree itself (a root's version
 * constraints, its interface) are applicable whenever that thing exists.
 */
export function conformingRules(
  files: SourceFile[],
  found: ReadonlySet<string>,
  blind: ReadonlySet<string> = new Set(),
  /** the applicable set, when the caller has already computed it. Deriving it
   *  joins every file in the tree into one string, so the report — which needs
   *  the same set for `inconclusive` and for its summary count — computes it
   *  once and passes it here rather than paying for it twice. */
  applicableSet?: ReadonlySet<string>,
): { rule: string; title: string }[] {
  const applicable = applicableSet ?? applicableRules(files, new Set());
  return NATIVE_RULES.filter(
    (r) => applicable.has(r.id) && !found.has(r.id) && !blind.has(r.id),
  ).map((r) => ({ rule: r.id, title: r.title }));
}

/**
 * The subject each rule needs present before its silence means anything.
 *
 * Every entry is the CHEAPEST thing that must exist for the rule to have had
 * something to look at — never a re-implementation of the rule, which would be
 * a second detector to keep in step. Where the rule's subject is "any HCL block
 * at all" the entry says so explicitly rather than matching a bare quote
 * character: a quote inside a comment is not a reason to claim a rule ran
 * clean.
 *
 * A rule absent from this table is NEVER reported as conforming. That is the
 * safe default and it is deliberate: silence from a rule whose applicability
 * nobody has decided proves nothing, and adding a rule to `NATIVE_RULES`
 * without deciding this should under-claim, not over-claim.
 */
/** an `azurerm_`, `google_` or `aws_` resource: the cloud-name rules have something to judge. */
const CLOUD_RESOURCE = /(?:^|\n)\s*resource\s+"?(?:azurerm|google|aws)_/;
const ANY_BLOCK = /(?:^|\n)\s*(?:resource|module|data|variable|output|locals|provider)\s*[">{]/;

/**
 * A subject that is never present in the HCL, for a rule whose subject is a file that is not
 * HCL source: a pipeline, a bot's configuration, a lock file. This report is handed only the
 * `.tf` tree, so it cannot tell "ran and found nothing" from "had nothing to look at" for
 * them, and the safe default is to say nothing rather than call them conforming.
 */
const OUTSIDE_THE_TREE = /(?!)/;

const SUBJECT: Record<string, RegExp> = {
  "secret-persisted-to-state": /(?:^|\n)\s*resource\s+(?:"|[A-Za-z_])/,
  "imperative-action-trigger": /(?:^|\n)\s*resource\s+(?:"|[A-Za-z_])/,
  "dynamic-destroy-protection": /(?:^|\n)\s*lifecycle\s*\{/,
  "deprecated-state-locking": /(?:^|\n)\s*backend\s+"s3"/,
  "cross-dialect-syntax": ANY_BLOCK,
  "shadowed-configuration-file": ANY_BLOCK,
  // Its subject is the REPOSITORY, not a construct in the HCL — so the cheapest
  // thing that must exist is a Terraform tree at all. A directory with any block
  // in it is one a state file could have been committed beside, which makes this
  // rule's silence a real statement. Whether git could answer is handled one
  // level up by the blind set: a run that could not ask is never conforming.
  "committed-state-file": ANY_BLOCK,
  // any block may hold a credential argument, a map of them, or a variable default
  "hardcoded-secret-argument": ANY_BLOCK,
  "deprecated-s3-bucket-argument": /(?:^|\n)\s*resource\s+"?aws_s3_bucket(?:"|\s)/,
  "superseded-resource-type":
    /(?:^|\n)\s*(?:resource\s+"?(?:aws_launch_configuration|aws_elb)(?:"|\s)|data\s+"?template_file(?:"|\s))/,
  "missing-required-version": /(?:^|\n)\s*(?:resource|module|provider)\s+"/,
  "missing-required-providers": /(?:^|\n)\s*(?:resource|module|provider)\s+"/,
  "unpinned-provider-version": /required_providers/,
  "unpinned-required-version": /required_version/,
  // a tree with no `module` call has no module constraint to pin, so the rule
  // is not applicable rather than passing.
  "unpinned-module-version": /(?:^|\n)\s*module\s+(?:"|[A-Za-z_])/,
  // both read every string in the tree, so any block is subject enough.
  "legacy-interpolation": ANY_BLOCK,
  "legacy-block-assignment": ANY_BLOCK,
  "untyped-variable": /(?:^|\n)\s*variable\s+(?:"|[A-Za-z_])/,
  "undocumented-variable": /(?:^|\n)\s*variable\s+(?:"|[A-Za-z_])/,
  "undocumented-output": /(?:^|\n)\s*output\s+(?:"|[A-Za-z_])/,
  "repeated-literal": ANY_BLOCK,
  // the subject when the rule is on; off, it is not applicable at all (below).
  "identifier-style": /(?:^|\n)\s*(?:resource|data|module)\s+(?:"|[A-Za-z_])/,
  "name-invalid": CLOUD_RESOURCE,
  "name-off-convention": CLOUD_RESOURCE,
  // a range in `required_providers` is what gives the rule something to judge
  "provider-version-range": /required_providers/,
  // a root that uses a provider is one that should have a lock file beside it
  "missing-provider-lock-file": /(?:^|\n)\s*(?:provider\s+"|required_providers\s*\{)/,
  "single-platform-lock-file": OUTSIDE_THE_TREE,
  "ci-init-upgrade": OUTSIDE_THE_TREE,
  "auto-merged-provider-updates": OUTSIDE_THE_TREE,
  "lock-file-post-breach-release": OUTSIDE_THE_TREE,
  "lock-file-changed-after-breach": OUTSIDE_THE_TREE,
};

/** the rules whose applicability has been decided. Asserted total against
 *  `NATIVE_RULES` by `standardsReport.test.ts`, so a rule added later cannot
 *  quietly become one this report never speaks about. */
export const RULES_WITH_SUBJECT: ReadonlySet<string> = new Set(Object.keys(SUBJECT));

/** An opt-in rule the repository has not turned on looked at nothing, so it is
 *  never applicable: its silence must not be counted as conforming. */
function applicableRules(files: SourceFile[], optedIn: ReadonlySet<string>): Set<string> {
  const all = files.map((f) => f.hcl).join("\n");
  const out = new Set<string>();
  for (const rule of NATIVE_RULES) {
    if (OPT_IN_RULES.includes(rule.id) && !optedIn.has(rule.id)) continue;
    if (SUBJECT[rule.id]?.test(all)) out.add(rule.id);
  }
  return out;
}

/** collapse concerns to one row per rule, in a fixed order. */
function rollup(concerns: Concern[], want: (rule: NativeRule) => boolean): RuleRollup[] {
  const byRule = new Map<string, Concern[]>();
  for (const c of concerns) {
    const rule = nativeRuleOf(c.rule_id);
    // Not one of ours, or a rule this half does not render. A concern from
    // another scanner has no place in a report about OUR frozen rule set.
    if (!rule || !want(rule)) continue;
    pushInto(byRule, rule.id, c);
  }
  const out: RuleRollup[] = [];
  // Iterate NATIVE_RULES, not the map: the registry's order is fixed, so two
  // runs over one tree render the same rows in the same sequence.
  for (const rule of NATIVE_RULES) {
    const hits = byRule.get(rule.id);
    if (!hits || hits.length === 0) continue;
    const sorted = [...hits].sort(
      (a, b) =>
        a.location.file.localeCompare(b.location.file) ||
        (a.location.line ?? 0) - (b.location.line ?? 0),
    );
    out.push({
      rule: rule.id,
      title: rule.title,
      band: rule.band,
      count: hits.length,
      first: { file: sorted[0]!.location.file, line: sorted[0]!.location.line },
    });
  }
  return out;
}

/**
 * Build the report from an already-scanned tree. Pure — the caller supplies both
 * the source and the concerns, so the same inputs always render the same report
 * (the stability the test plan asks for is a property of this function, not of
 * a lucky scan).
 */
export interface StandardsReportInput {
  /**
   * Rules that could not run, and why. From the scan's `partial` coverage gaps.
   *
   * A LIST, because blindness has more than one cause and they are independent:
   * the schema-backed rules go dark together when no provider schema is
   * available, and `committed-state-file` goes dark on its own when git cannot
   * be asked. Folding them into one entry would print one cause against a rule
   * that was blinded by the other.
   */
  blind?: readonly { rules: readonly string[]; reason: string }[] | undefined;
  /**
   * Non-null when the workspace walk was bounded before it finished.
   *
   * This is the coarsest coverage gap there is and the only one that undermines
   * BOTH halves of the report at once: a convention counted off a fraction of
   * the estate is not the estate's convention, and a rule that found nothing in
   * files it was never shown has not found nothing. The report says so at the
   * top rather than quietly rendering a percentage of an unknown denominator.
   */
  truncated?: TreeTruncation;
  /**
   * The `terraform fmt -check` outcome, when the caller ran it. Shaped as the
   * scanner's own result so `standardsReport` can hand its outcome straight
   * over. `ran: false` — no `terraform`/`tofu` on the runner, or the scanner
   * gated off by `tools_enabled` — is reported `inconclusive` with the
   * scanner's reason, never as a clean format.
   *
   * Omitted ⇒ the report says nothing about formatting, because a caller that
   * never ran fmt has not established even that it could not run.
   */
  formatting?: Pick<ScannerOutcome, "ran" | "concerns" | "skipped_reason"> | undefined;
  /**
   * The opt-in rules (`OPT_IN_RULES`) the scan ran with. Any other opt-in rule
   * did not run, so it is left out of every list rather than called conforming.
   */
  optedIn?: readonly string[] | undefined;
}

/** the formatting row's id and title. The id is the `rule_id` the fmt scanner
 *  itself emits, so a reader can take it straight to `fix rule terraform-fmt`. */
const FORMATTING_RULE = "terraform-fmt:unformatted";
const FORMATTING_TITLE = "Files match `terraform fmt` canonical style";

export function buildStandardsReport(
  files: SourceFile[],
  concerns: Concern[],
  input: StandardsReportInput = {},
): StandardsReport {
  const violations = rollup(concerns, (r) => r.category !== "style");
  const departures = rollup(concerns, (r) => r.category === "style");
  const found = new Set([...violations, ...departures].map((r) => r.rule));
  const applicable = applicableRules(files, new Set(input.optedIn ?? []));
  const blindEntries = input.blind ?? [];
  const blindSet = new Set(blindEntries.flatMap((e) => [...e.rules]));
  const conforming = conformingRules(files, found, blindSet, applicable);
  // A blind rule is only worth reporting when its subject is here at all — a
  // missing provider schema does not make the S3-split rule "inconclusive" on a
  // repo with no S3 buckets, it makes it irrelevant.
  const inconclusive = NATIVE_RULES.filter(
    (r) => blindSet.has(r.id) && applicable.has(r.id) && !found.has(r.id),
  ).map((r) => ({
    rule: r.id,
    title: r.title,
    reason: blindEntries.find((e) => e.rules.includes(r.id))?.reason ?? "",
  }));

  // The formatting row, appended after the native rows so the schema-gap reason
  // stays the head of `inconclusive`. Its subject is a `.tf` file existing at
  // all: claiming a tree with nothing in it is formatted correctly is the same
  // empty claim `conformingRules` refuses to make.
  const fmt = input.formatting;
  const fmtApplicable = fmt !== undefined && files.length > 0;
  if (fmtApplicable) {
    if (!fmt.ran) {
      inconclusive.push({
        rule: FORMATTING_RULE,
        title: FORMATTING_TITLE,
        reason: fmt.skipped_reason ?? "`terraform fmt` did not run",
      });
    } else if (fmt.concerns.length > 0) {
      const sorted = [...fmt.concerns].sort((a, b) =>
        a.location.file.localeCompare(b.location.file),
      );
      departures.push({
        rule: FORMATTING_RULE,
        title: FORMATTING_TITLE,
        // the CLI itself is the authority on its own canonical style — there is
        // no interpretation left over for a human to make.
        band: "verified",
        count: fmt.concerns.length,
        first: { file: sorted[0]!.location.file, line: null },
      });
    } else {
      conforming.push({ rule: FORMATTING_RULE, title: FORMATTING_TITLE });
    }
  }

  const violationCount = violations.reduce((n, r) => n + r.count, 0);
  const departureCount = departures.reduce((n, r) => n + r.count, 0);
  return {
    conventions: observeConventions(files),
    violations,
    convention_departures: departures,
    conforming,
    inconclusive,
    ...(input.truncated ? { coverage_gap: describeTruncation(input.truncated) } : {}),
    summary: {
      violations: violationCount,
      convention_departures: departureCount,
      conforming: conforming.length,
      inconclusive: inconclusive.length,
      // the formatting row is one more thing that could have been reported
      // here, so it counts toward the denominator the four lists partition.
      applicable_rules: applicable.size + (fmtApplicable ? 1 : 0),
      files_scanned: files.length,
      // A truncated walk means every count above is a floor, not a total. The
      // flag travels in the summary so a consumer reading only the summary
      // cannot miss it.
      complete: input.truncated == null,
      // `clean` stays a statement about what was SCANNED. A partial tree with
      // no findings is honestly "nothing found in what we read", and pairing it
      // with `complete: false` says exactly that without overloading one word
      // to mean two things.
      clean: violationCount === 0 && departureCount === 0,
    },
  };
}

/**
 * Scan `cwd` with the native pack and build the report over it.
 *
 * Reads the tree itself rather than taking one: the conventions are counted off
 * the source and the findings come from a scan of `cwd`, so a caller passing a
 * file list from anywhere else would produce a report whose two halves describe
 * different trees. There is no legitimate reason to want that, so it is not
 * offered — `buildStandardsReport` is the pure seam for a caller that already
 * holds both.
 */
export async function standardsReport(
  cwd: string,
  /** the repository's opt-in settings, so a rule it turned on is reported and one it did not is left out. */
  opts: {
    identifierStyle?: IdentifierStyle | undefined;
    naming?: NamingPolicy | null | undefined;
    /** the plan the workflow supplied, so a name a variable builds is judged too. */
    plan?: PlanFile | undefined;
  } = {},
): Promise<StandardsReport> {
  const tree = readTfTree(cwd);
  // The scan re-derives its findings from the SAME tree this report counts its
  // conventions off, so it is handed the one already in memory. Reading it
  // twice was not a correctness problem — both reads see the same disk — it
  // just doubled the I/O of the report on exactly the large estates it is meant
  // for. `cwd` still drives the provider schema and the `.tofu` half.
  const outcome = scanNative(cwd, {
    tree,
    identifierStyle: opts.identifierStyle,
    naming: opts.naming,
    plan: opts.plan,
  });
  const gaps = outcome.partial ?? [];
  const schemaGap = gaps.find((g) => g.check === PROVIDER_SCHEMA_GAP);
  const stateGap = gaps.find((g) => g.check === `${NATIVE_SOURCE}:${COMMITTED_STATE_FILE}`);
  const planGap = gaps.find((g) => g.check === PLAN_NAMES_UNPLACED_CHECK);
  const lockGap = gaps.find((g) => g.check === `${NATIVE_SOURCE}:${MISSING_PROVIDER_LOCK_FILE}`);
  const ciGap = gaps.find((g) => g.check === `${NATIVE_SOURCE}:${CI_INIT_UPGRADE}`);
  const mergeGap = gaps.find((g) => g.check === `${NATIVE_SOURCE}:${AUTO_MERGED_PROVIDER_UPDATES}`);
  return buildStandardsReport(tree.files, outcome.concerns, {
    blind: [
      ...(schemaGap ? [{ rules: SCHEMA_BACKED_RULES, reason: schemaGap.reason }] : []),
      // Its own cause, its own entry: git being unavailable says nothing about
      // the provider schema, and vice versa.
      ...(stateGap ? [{ rules: [COMMITTED_STATE_FILE], reason: stateGap.reason }] : []),
      // a planned name that breaks a rule and maps to no block was judged and not reported: the
      // two cloud-name rules' silence is not conformance
      ...(planGap ? [{ rules: [NAME_INVALID, NAME_OFF_CONVENTION], reason: planGap.reason }] : []),
      // the lock-file walk was cut short, so a root's missing lock file may only be unseen
      ...(lockGap
        ? [{ rules: [MISSING_PROVIDER_LOCK_FILE, PROVIDER_VERSION_RANGE], reason: lockGap.reason }]
        : []),
      // a pipeline file was skipped or a line cut short: silence from these two is not a pass
      ...(ciGap ? [{ rules: [CI_INIT_UPGRADE], reason: ciGap.reason }] : []),
      ...(mergeGap ? [{ rules: [AUTO_MERGED_PROVIDER_UPDATES], reason: mergeGap.reason }] : []),
    ],
    // `terraform fmt -check` is the only scanner this report runs, because it is
    // the only convention here the CLI adjudicates rather than the native pack.
    // It degrades to `ran: false` (→ `inconclusive`) with no terraform or tofu
    // installed, which is the ordinary case on a plain CI runner.
    formatting: await scanFmt(cwd),
    // The tree the conventions were counted off is the same one the scan saw,
    // so if it was cut short BOTH halves of this report describe a fraction of
    // the estate. Saying so is the whole point of the file's discipline.
    truncated: tree.truncated,
    optedIn: [
      ...(opts.identifierStyle && opts.identifierStyle !== "off" ? [IDENTIFIER_STYLE] : []),
      ...(opts.naming ? [NAME_INVALID] : []),
      ...(opts.naming && hasConvention(opts.naming) ? [NAME_OFF_CONVENTION] : []),
    ],
  });
}

// --- rendering ----------------------------------------------------------------

const VERDICT_MARK: Record<ConventionVerdict, string> = {
  followed: "✅ followed",
  mixed: "◧ mixed",
  "not-followed": "❌ not followed",
  "not-applicable": "— not applicable",
};

const BAND_NOTE: Record<NativeBand, string> = {
  verified: "code-verified",
  "review-required": "needs a human decision",
  advisory: "advisory",
};

/**
 * The report as Markdown — the handover artefact.
 *
 * Deterministic: every list it walks is already in a fixed order, so the same
 * tree renders byte-identical output twice. That is asserted rather than
 * assumed.
 */
export function renderStandardsReportMarkdown(report: StandardsReport): string {
  const lines: string[] = ["## Terraform standards report", ""];

  const checked = report.summary.applicable_rules - report.summary.inconclusive;
  const caveat =
    report.summary.inconclusive > 0
      ? ` ${count(report.summary.inconclusive, "rule")} could not run — see **Not checked**.`
      : "";
  lines.push(
    report.summary.clean
      ? `> **Conforming.** No violation and no convention departure across ` +
          `${count(checked, "checked rule")}.${caveat}`
      : `> **${count(report.summary.violations, "violation")}** and ` +
          `**${count(report.summary.convention_departures, "convention departure")}** across ` +
          `${count(checked, "checked rule")}.${caveat}`,
  );
  lines.push("");

  lines.push("### Conventions detected", "");
  lines.push("| Convention | State | Observed |", "| --- | --- | --- |");
  for (const c of report.conventions) {
    lines.push(`| ${c.title} | ${VERDICT_MARK[c.verdict]} | ${tableCell(c.evidence)} |`);
  }
  lines.push("");
  lines.push(
    "*A convention is what this repository demonstrably does. A row marked " +
      "**not applicable** had nothing to observe — it is not a pass.*",
  );
  lines.push("");

  if (report.violations.length > 0) {
    lines.push("### Violations", "");
    lines.push("| Rule | Count | First | Claim |", "| --- | --- | --- | --- |");
    for (const v of report.violations) {
      lines.push(
        `| \`${v.rule}\` | ${v.count} | ${tableCell(`${v.first.file}${v.first.line ? `:${v.first.line}` : ""}`)} | ${BAND_NOTE[v.band]} |`,
      );
    }
    lines.push("");
  }

  if (report.convention_departures.length > 0) {
    lines.push("### Convention departures", "");
    lines.push("| Rule | Count | First |", "| --- | --- | --- |");
    for (const d of report.convention_departures) {
      lines.push(
        `| \`${d.rule}\` | ${d.count} | ${tableCell(`${d.first.file}${d.first.line ? `:${d.first.line}` : ""}`)} |`,
      );
    }
    lines.push("");
    lines.push(
      "*These are style rules. They cite no compliance control by design and " +
        "gate nothing — they describe house style, not a defect.*",
    );
    lines.push("");
  }

  if (report.inconclusive.length > 0) {
    lines.push("### Not checked", "");
    for (const c of report.inconclusive) lines.push(`- \`${c.rule}\` — ${c.title}`);
    lines.push("");
    // One line per DISTINCT reason. The schema-backed rules go blind together
    // for one reason, but the formatting row can be blind for another (fmt
    // gated off while the schema is fine), and printing only the first would
    // attribute one row's excuse to another's.
    for (const reason of [...new Set(report.inconclusive.map((c) => c.reason))]) {
      lines.push(`*${reason}.*`);
    }
    lines.push("");
    lines.push(
      "*These rules did not run. They are listed apart from **already " +
        "conforming** on purpose: nothing was checked, so nothing passed.*",
    );
    lines.push("");
  }

  if (report.conforming.length > 0) {
    lines.push("### Already conforming", "");
    for (const c of report.conforming) lines.push(`- \`${c.rule}\` — ${c.title}`);
    lines.push("");
    lines.push(
      "*Only rules whose subject exists in this repository are listed. A rule " +
        "with nothing to look at is not reported as conforming.*",
    );
    lines.push("");
  }

  return lines.join("\n");
}
