import { parse as parseYaml } from "yaml";
import type { ExternalFixProof } from "#app/mcp/terraform/findingFix";
import { blockAddress, parseBlocks } from "#app/mcp/terraform/hcl";
import { declaredAddresses } from "#app/mcp/terraform/scanDelta";
import { collectNativeSkips } from "#app/mcp/terraform/suppressions";
import { CANONICAL_CLASSES } from "#app/mcp/terraform/taxonomy";
import {
  type Concern,
  canonicalTrivyRule,
  concernKeyOf,
  type ScannerSkips,
} from "#app/mcp/terraform/types";
import { type SkipFileRead, siteOf } from "#app/mcp/terraform/verifySites";

/**
 * What proves a fix to an ingested cloud finding, after the fix.
 *
 * A cloud finding is never in a re-scan, so on its own it reads as resolved the
 * moment it is asked about. What can be checked is the static rule the Prowler
 * crosswalk names for its check: it must have fired on THE RESOURCE the fix
 * edits before the fix, and not fire on it now. Anything short of that is not a
 * proof, and the verifier says which kind of short it is:
 *
 * - the rule fires on that resource now                  — `still_firing`
 * - it fired there before and a skip comment on the
 *   resource, an ignore file or a Checkov config now
 *   silences it, or the scanner itself reports it
 *   skipped on that resource                              — `suppressed`
 * - it fired there before, and the resource is gone from
 *   the file or the rule now fires somewhere it did not   — `not_placed`
 * - it never fired on that resource (or there was no
 *   pre-fix scan that placed it)                          — `not_flagged_before`, `no_baseline`
 * - the scanner behind it did not run                    — `unverifiable`
 * - no static rule reads the setting at all               — plan-only: the plan is the proof
 *
 * Rules are matched on (scanner, rule, file) as the rest of the verifier does,
 * and then on the resource the scanner reports them on, so a fix to one bucket
 * cannot clear a finding on another bucket in the same file, and a rule still
 * firing where the fix did not touch cannot make it look unfixed either.
 */

export type StaticRuleStatus =
  /** fired on the resource before the fix, and does not now */
  | "cleared"
  /** fires on the resource now (or on something in the file that cannot be placed) */
  | "still_firing"
  /** fired on the resource before, and a skip comment, ignore file or config now silences the
   *  scanner, or the scanner reports the rule skipped on the resource */
  | "suppressed"
  /** the rule is quiet, but the resource is no longer declared in the file, or the rule now
   *  fires on a resource it did not fire on before: its silence says nothing about this one */
  | "not_placed"
  /** the rule is quiet and a skip file that could name it, or the scanner's own report of what
   *  its skips silenced, could not be read: it may be a skip */
  | "skip_unreadable"
  /** did not fire on the resource before either, so its passing shows nothing */
  | "not_flagged_before"
  /** no pre-fix scan placed the rule on a resource, so there is no "before" */
  | "no_baseline"
  /** the scanner that reads it did not run */
  | "unverifiable";

export interface StaticProof {
  concern_id: string;
  file: string;
  address: string | null;
  rules: { rule: string; status: StaticRuleStatus }[];
  verdict: "cleared" | "still_firing" | "suppressed" | "unverifiable" | "unproven";
}

/** A fix whose proof is the plan alone: no static rule reads what it changes. */
export interface PlanOnlyProof {
  concern_id: string;
  reason: string;
}

export interface ExternalProofs {
  static: StaticProof[];
  planOnly: PlanOnlyProof[];
}

const PLAN_ONLY_REASON =
  "no Checkov or Trivy rule reads this setting on this resource, so the plan is the only proof";

/** trivy rule id (either spelling) -> its canonical class, from the cross-scanner taxonomy */
const TRIVY_CLASS: ReadonlyMap<string, string> = new Map(
  CANONICAL_CLASSES.flatMap((c) =>
    c.rules.filter((r) => !/^ckv/i.test(r)).map((r) => [canonicalTrivyRule(r), c.id] as const),
  ),
);

/**
 * A trivy or tfsec skip against a trivy rule. Trivy reports `AVD-AWS-0088`, a skip may
 * say `AWS-0088` or the long id `aws-s3-enable-bucket-encryption`: the long ids and the AVD
 * ids of one misconfiguration share a class in the taxonomy, and a skip naming any of them
 * counts. A class holds several ids of one setting, so this errs towards "suppressed".
 */
function trivyIdMatches(skip: string, rule: string): boolean {
  const a = canonicalTrivyRule(skip);
  const b = canonicalTrivyRule(rule);
  if (a === "*" || a === b) return true;
  const cls = TRIVY_CLASS.get(a);
  return cls !== undefined && cls === TRIVY_CLASS.get(b);
}

/** tfsec's skips are honoured by trivy, which absorbed it */
function scannerOf(tool: string): string {
  const lower = tool.toLowerCase();
  return lower === "tfsec" ? "trivy" : lower;
}

/** A skip directive's rule against a crosswalk rule, in each scanner's spelling. */
function sameRule(skip: string, rule: string): boolean {
  const [skipTool = "", ...skipRest] = skip.split(":");
  const [ruleTool = "", ...ruleRest] = rule.split(":");
  const tool = scannerOf(ruleTool);
  if (scannerOf(skipTool) !== tool) return false;
  const a = skipRest.join(":");
  const b = ruleRest.join(":");
  if (a === "*") return true;
  return tool === "trivy" ? trivyIdMatches(a, b) : a.toLowerCase() === b.toLowerCase();
}

/**
 * A skip comment for `rule` on the resource, or on the line above it (where
 * `#trivy:ignore` and `#tfsec:ignore` go). Read from the file as it is now: a
 * skip that was already there would have kept the rule from firing before.
 */
function skippedOn(text: string, file: string, address: string, rule: string): boolean {
  const block = parseBlocks(text, ["resource", "data"]).find((b) => blockAddress(b) === address);
  if (!block) return false;
  return collectNativeSkips(text, file).some(
    (s) => sameRule(s.rule, rule) && s.line >= block.line - 1 && s.line <= block.endLine,
  );
}

const TRIVY_IGNORE_FILES = [".trivyignore", ".trivyignore.yaml", ".trivyignore.yml"];
const CHECKOV_CONFIG_FILES = [".checkov.yaml", ".checkov.yml"];

/** the directories from the repo root down to the file's own, as scanners look from each root */
function dirsAbove(file: string): string[] {
  const parts = file.split("/").slice(0, -1);
  return ["", ...parts.map((_, i) => parts.slice(0, i + 1).join("/"))];
}

type FileSkip = "suppressed" | "unreadable" | null;

/** Whether a trivy ignore file lists the rule: plain lines, or `misconfigurations[].id` in YAML. */
function trivyIgnoreNames(text: string, name: string, bare: string): FileSkip {
  if (!/\.ya?ml$/.test(name)) {
    const ids = text
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*$/, "").trim().split(/\s+/)[0] ?? "")
      .filter(Boolean);
    return ids.some((id) => trivyIdMatches(id, bare)) ? "suppressed" : null;
  }
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return "unreadable";
  }
  if (doc === null || doc === undefined) return null;
  if (typeof doc !== "object") return "unreadable";
  const entries = (doc as { misconfigurations?: unknown }).misconfigurations;
  if (!Array.isArray(entries)) return null;
  return entries.some(
    (e) =>
      typeof (e as { id?: unknown })?.id === "string" &&
      trivyIdMatches((e as { id: string }).id, bare),
  )
    ? "suppressed"
    : null;
}

/** whether a config value is set to anything at all (fail closed: any value but an empty one) */
function isSet(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim() !== "";
  return !Array.isArray(value) || value.length > 0;
}

/**
 * Whether a Checkov config can silence the rule: its `skip-check` lists it (a trailing `*` is a
 * prefix), or it names a `skip-path` or a `baseline`, which hide whatever they cover from the
 * report without saying which rules. Those two are read as a skip for every rule: the config is
 * all there is to go on, and a silence it may explain proves nothing.
 */
function checkovConfigNames(text: string, bare: string): FileSkip {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return "unreadable";
  }
  if (doc === null || doc === undefined) return null;
  if (typeof doc !== "object") return "unreadable";
  const config = doc as Record<string, unknown>;
  if (isSet(config["skip-path"]) || isSet(config.baseline)) return "suppressed";
  const raw = config["skip-check"];
  const ids = (Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [])
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().toLowerCase());
  const want = bare.toLowerCase();
  return ids.some((id) => (id.endsWith("*") ? want.startsWith(id.slice(0, -1)) : id === want))
    ? "suppressed"
    : null;
}

/**
 * A skip for the rule kept outside the Terraform: a `.trivyignore` or
 * `.trivyignore.yaml`, or a `.checkov.yaml` / `.checkov.yml` `skip-check`, at the repo root
 * or in any directory above the file. Whether the scanner honoured it on this run is not
 * asked: an ignore file that names the rule is a reason its silence proves nothing.
 */
function skippedInFiles(
  read: (file: string) => SkipFileRead,
  file: string,
  rule: string,
): FileSkip {
  const [tool = "", ...rest] = rule.split(":");
  const bare = rest.join(":");
  const names =
    scannerOf(tool) === "trivy"
      ? TRIVY_IGNORE_FILES
      : scannerOf(tool) === "checkov"
        ? CHECKOV_CONFIG_FILES
        : [];
  let result: FileSkip = null;
  for (const dir of dirsAbove(file)) {
    for (const name of names) {
      const got = read(dir === "" ? name : `${dir}/${name}`);
      if (got.kind === "absent") continue;
      if (got.kind === "unreadable") {
        // there, and not safe to read: it may name the rule
        result = "unreadable";
        continue;
      }
      const found =
        scannerOf(tool) === "trivy"
          ? trivyIgnoreNames(got.text, name, bare)
          : checkovConfigNames(got.text, bare);
      if (found === "suppressed") return "suppressed";
      if (found === "unreadable") result = "unreadable";
    }
  }
  return result;
}

/** Whether the scanner's own skip run reports the rule failing on the resource. */
function failingInSkipRun(
  skips: ScannerSkips | undefined,
  key: string,
  address: string,
  read: (file: string) => string | null,
): boolean {
  if (skips === undefined || !skips.read) return false;
  return skips.failing.some((c) => {
    if (concernKeyOf(c) !== key) return false;
    const site = siteOf(c, read);
    return site === null || site === address;
  });
}

/**
 * Whether the scanner itself reports the rule silenced on the resource: `suppressed` when it
 * names the rule on that resource (or where it cannot be told which resource), `unread` when it
 * was asked and could not say, null when it said there is none or was not asked.
 */
function skippedAtRuntime(
  skips: ScannerSkips | undefined,
  key: string,
  address: string,
  read: (file: string) => string | null,
): "suppressed" | "unread" | null {
  if (skips === undefined) return null;
  if (!skips.read) return "unread";
  const silenced = skips.suppressed.some((c) => {
    if (concernKeyOf(c) !== key) return false;
    const site = siteOf(c, read);
    return site === null || site === address;
  });
  return silenced ? "suppressed" : null;
}

export function externalProofs(params: {
  concernIds: readonly string[];
  proofs: ReadonlyMap<string, ExternalFixProof> | undefined;
  /** every finding the re-scan reports */
  current: readonly Concern[];
  /** scanners that did not look, by source */
  blind: ReadonlyMap<string, string>;
  /** the keys of the pre-fix scan(s), or null when none ran */
  baselineKeys: ReadonlySet<string> | null;
  /** per key, the resources the rule fired on in the first scan of the run */
  firstSites: ReadonlyMap<string, ReadonlySet<string | null>>;
  /**
   * What each scanner that was asked says its skips silenced, by source (Checkov's
   * `skipped_checks`). A rule it names on the resource is `suppressed` however the skip was
   * written, which the static reading of comments and config files is a second layer to. A
   * scanner that was asked and could not say leaves its rules `skip_unreadable`; one that was
   * not asked (Trivy offers no such report for `trivy config`) leaves only the static layer.
   */
  skips?: ReadonlyMap<string, ScannerSkips> | undefined;
  read: (file: string) => string | null;
  /** the scanner skip files, which tell a missing file from one that cannot be read safely */
  readSkipFile: (file: string) => SkipFileRead;
}): ExternalProofs {
  const out: ExternalProofs = { static: [], planOnly: [] };
  // where each rule fires now, by key — placed once, however many concerns ask
  let firing: Map<string, (string | null)[]> | null = null;
  const firingNow = (key: string): (string | null)[] => {
    if (firing === null) {
      firing = new Map();
      for (const c of params.current) {
        const k = concernKeyOf(c);
        const list = firing.get(k) ?? [];
        list.push(siteOf(c, params.read));
        firing.set(k, list);
      }
    }
    return firing.get(key) ?? [];
  };

  for (const id of params.concernIds) {
    const proof = params.proofs?.get(id);
    if (!proof) continue;
    if (proof.kind !== "plan_and_static_rule" || proof.file === null) {
      out.planOnly.push({ concern_id: id, reason: PLAN_ONLY_REASON });
      continue;
    }
    const { file, address } = proof;
    const rules = proof.rules.map((rule) => {
      const source = rule.slice(0, Math.max(rule.indexOf(":"), 0)) as Concern["source"];
      const key = concernKeyOf({ source, rule_id: rule, location: { file, line: null } });
      let status: StaticRuleStatus;
      if (params.blind.has(source)) {
        status = "unverifiable";
      } else if (address === null) {
        status = "no_baseline";
      } else if (firingNow(key).some((site) => site === null || site === address)) {
        // a finding the scanner reports outside any resource block cannot be told
        // from this one, so it counts against the fix
        status = "still_firing";
      } else if (failingInSkipRun(params.skips?.get(source), key, address, params.read)) {
        // the skip run's `--check` overrides what the config leaves out of the plain run, and
        // it says the rule fails here: the plain run's silence was the config's
        status = "still_firing";
      } else if (params.baselineKeys === null) {
        status = "no_baseline";
      } else if (!params.baselineKeys.has(key)) {
        status = "not_flagged_before";
      } else {
        const before = params.firstSites.get(key);
        if (before === undefined) status = "no_baseline";
        else if (!before.has(address)) status = "not_flagged_before";
        else {
          const text = params.read(file);
          // the same gate resolvedAtSite holds a resolution to: the resource is still
          // declared, and wherever the rule fires now it already fired before the fix
          const declared = new Set(declaredAddresses(text ?? ""));
          const sites = firingNow(key);
          const runtimeSkip = skippedAtRuntime(
            params.skips?.get(source),
            key,
            address,
            params.read,
          );
          if (!declared.has(address) || sites.some((site) => site === null || !before.has(site))) {
            status = "not_placed";
          } else if (
            runtimeSkip === "suppressed" ||
            (text !== null && skippedOn(text, file, address, rule))
          ) {
            status = "suppressed";
          } else {
            const skip = skippedInFiles(params.readSkipFile, file, rule);
            status =
              skip === "suppressed"
                ? "suppressed"
                : skip === "unreadable" || runtimeSkip === "unread"
                  ? "skip_unreadable"
                  : "cleared";
          }
        }
      }
      return { rule, status };
    });
    const has = (s: StaticRuleStatus) => rules.some((r) => r.status === s);
    out.static.push({
      concern_id: id,
      file,
      address,
      rules,
      verdict: has("still_firing")
        ? "still_firing"
        : has("unverifiable")
          ? "unverifiable"
          : has("suppressed")
            ? "suppressed"
            : has("not_placed") || has("skip_unreadable")
              ? "unproven"
              : has("cleared")
                ? "cleared"
                : "unproven",
    });
  }
  return out;
}
