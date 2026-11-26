import type { ExternalFixProof } from "#app/mcp/terraform/findingFix";
import { blockAddress, parseBlocks } from "#app/mcp/terraform/hcl";
import { collectNativeSkips } from "#app/mcp/terraform/suppressions";
import { type Concern, canonicalTrivyRule, concernKeyOf } from "#app/mcp/terraform/types";
import { siteOf } from "#app/mcp/terraform/verifySites";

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
 *   resource now silences it                              — `suppressed`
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
  /** fired on the resource before, and a skip comment on it now silences the scanner */
  | "suppressed"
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

/** A skip directive's rule against a crosswalk rule, in each scanner's spelling. */
function sameRule(skip: string, rule: string): boolean {
  const [skipTool = "", ...skipRest] = skip.split(":");
  const [ruleTool = "", ...ruleRest] = rule.split(":");
  if (skipTool.toLowerCase() !== ruleTool.toLowerCase()) return false;
  const a = skipRest.join(":");
  const b = ruleRest.join(":");
  if (a === "*") return true;
  return ruleTool.toLowerCase() === "trivy"
    ? canonicalTrivyRule(a) === canonicalTrivyRule(b)
    : a.toLowerCase() === b.toLowerCase();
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
  read: (file: string) => string | null;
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
          status = text !== null && skippedOn(text, file, address, rule) ? "suppressed" : "cleared";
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
            : has("cleared")
              ? "cleared"
              : "unproven",
    });
  }
  return out;
}
