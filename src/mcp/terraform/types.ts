import { createHash } from "node:crypto";
import { posix } from "node:path";
import { type } from "arktype";
import { toolSkip } from "#app/mcp/shared";
import type { IacLanguage } from "#app/mcp/terraform/iacLanguages";
import type { EgressIsolation } from "#app/mcp/terraform/scannerNetns";
import { SEVERITIES, type Severity } from "#app/mcp/terraform/severities";

/**
 * A degrade-green skip result carrying the structured envelope
 * (`ok: false` + machine `code` + human `detail`) PLUS the legacy alias the tool
 * returned before it converged on the envelope — `ran`/`found` and
 * `skipped_reason`/`reason` — so existing prompt + test contracts keep working.
 * Additive, never breaking. `extra` folds in any tool-specific fields (e.g.
 * read_findings' empty `concerns`/`groups`).
 */
export function skipResult(
  code: string,
  detail: string,
  opts: {
    key?: "ran" | "found";
    reasonKey?: "skipped_reason" | "reason";
    extra?: Record<string, any>;
  } = {},
): Record<string, any> {
  const key = opts.key ?? "ran";
  const reasonKey = opts.reasonKey ?? "skipped_reason";
  return {
    ...toolSkip(code, detail),
    [key]: false,
    [reasonKey]: detail,
    ...(opts.extra ?? {}),
  };
}

/**
 * Internal "concern" model — the Remediator's ground truth for "what is not
 * best practice". Produced by `terraform_scan` from the fork's own deterministic
 * Terraform check tools (fmt / validate / tflint / trivy / checkov).
 *
 * This is a deliberate SUBSET of the reviewer's `findings.schema.json` v1.0
 * (../terraform-reviewer/schemas/findings.schema.json). The reviewer's findings
 * add `lens` / `standard` / `control_id` / `state` on top. Keeping the shape a
 * subset means a future reviewer integration (read_findings) can emit the same
 * Concern[] with no change to the modes or the rest of the tools — only the
 * SOURCE of concerns swaps.
 */
export interface Concern {
  /** stable content id: sha1(source|rule_id|file|line). idempotency key for branch/PR naming. */
  id: string;
  /** producing tool. `infraweaver` is the NATIVE rule pack ([[nativeRules]]) — the
   * findings no upstream scanner can produce, re-derived on every scan so they stay
   * ✗→✓ verifiable. `reviewer` marks a concern loaded from a terraform-reviewer
   * findings.json whose original tool isn't one Infraweaver re-runs (tfsec / infracost
   * / llm) — its provenance lives in `rule_id`. */
  source:
    | "terraform-fmt"
    | "terraform-validate"
    | "tflint"
    | "trivy"
    | "checkov"
    | "infraweaver"
    | "betterleaks"
    | "reviewer";
  /** original namespaced rule, e.g. "trivy:AVD-AWS-0088" */
  rule_id: string;
  severity: Severity;
  category: "security" | "style" | "correctness" | "cost";
  /** the scanner message — what is wrong */
  evidence: string;
  location: { file: string; line: number | null };
  /** the IaC language the flagged file is written in (from the scanner's own
   * classification — trivy `Type` / checkov `check_type`). Absent on the
   * Terraform-only scanners (fmt/validate/tflint) and reviewer-loaded concerns;
   * scope filtering falls back to a path classification then terraform.
   * NOT part of the content `id` — purely descriptive, additive. */
  language?: IacLanguage;
  /** the offending source line(s) the scanner flagged (trivy cause lines /
   *  checkov code block), so a reader sees the exact code, not just file:line.
   *  Absent when the scanner doesn't attach source context. */
  code_snippet?: string | null;
  remediation_hint: string | null;
  suppression?: ConcernSuppression;
  /** 2c taxonomy: the canonical resource+misconfig class this rule maps to (e.g.
   *  "aws-s3-encryption"), set when cross-scanner normalisation recognises it. */
  canonical_class?: string;
  /** 2c taxonomy: the scanner(s) that flagged this canonical issue, after a
   *  cross-scanner merge (e.g. ["checkov", "trivy"]). */
  flagged_by?: string[];
}

export interface ConcernSuppression {
  source: "inline" | "policy";
  reason: string;
  expires: string | null;
}

/** the severity levels, from `severities.ts`: they are named here as they always were. */
export { SEVERITIES, type Severity };

/** the tool-parameter schema of a severity; `.describe(...)` it for the parameter at hand. */
export const SEVERITY_SCHEMA = type.enumerated(...SEVERITIES);

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

const SEVERITY_CVSS_SCORE: Record<Severity, number> = {
  critical: 9.5,
  high: 8.0,
  medium: 5.0,
  low: 2.0,
  info: 0.0,
};

const CVSS_SEVERITY_BANDS: ReadonlyArray<{
  min: number;
  severity: Severity;
}> = [
  { min: 9.0, severity: "critical" },
  { min: 7.0, severity: "high" },
  { min: 4.0, severity: "medium" },
  { min: 0.1, severity: "low" },
];

export function severityFromCvss(score: number): Severity {
  for (const band of CVSS_SEVERITY_BANDS) {
    if (score >= band.min) return band.severity;
  }
  return "info";
}

export function cvssScoreForSeverity(severity: Severity): number {
  return SEVERITY_CVSS_SCORE[severity];
}

export function concernId(
  source: string,
  ruleId: string,
  file: string,
  line: number | null,
): string {
  return createHash("sha1")
    .update(`${source}|${ruleId}|${file}|${line ?? ""}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * The single constructor every scanner parser uses to turn a raw finding into a
 * `Concern`. It owns the one coupling that must never drift: the content `id`
 * (`sha1(source|rule|file|line)`) and the namespaced `rule_id` (`source:rule`)
 * are BOTH derived from the same bare `rule` here, so a parser can't accidentally
 * hash one rule string while labelling the concern with another — which would
 * silently break `remediate/<id>` branch naming and the ✗→✓ re-scan match.
 *
 * The per-scanner bits that genuinely differ (severity map, category, evidence
 * text, remediation hint, whether a source snippet is attached) stay explicit at
 * the call site — they're not uniform enough to hide behind a config object
 * without obscuring each parser. `code_snippet` is only set when provided, so
 * fmt/validate/tflint concerns keep their exact prior shape (no `code_snippet`
 * key) and trivy/checkov keep theirs (`code_snippet` before `remediation_hint`).
 */
export function buildConcern(input: {
  source: Concern["source"];
  /** the BARE rule (e.g. `unformatted`, `AVD-AWS-0088`), NOT `source:rule`. */
  rule: string;
  file: string;
  line: number | null;
  severity: Severity;
  category: Concern["category"];
  evidence: string;
  remediation_hint: string | null;
  code_snippet?: string | null;
  /** the scanner-reported IaC language (trivy `Type` / checkov `check_type`);
   * omit for the Terraform-only scanners — descriptive only, never hashed. */
  language?: IacLanguage | null;
}): Concern {
  const { source, rule, file, line, severity, category, evidence, remediation_hint } = input;
  const base = {
    id: concernId(source, rule, file, line),
    source,
    rule_id: `${source}:${rule}`,
    severity,
    category,
    evidence,
    location: { file, line },
    ...(input.language ? { language: input.language } : {}),
  };
  return input.code_snippet !== undefined
    ? { ...base, code_snippet: input.code_snippet, remediation_hint }
    : { ...base, remediation_hint };
}

/**
 * A LINE-INDEPENDENT identity for a concern — which rule fires in which file,
 * ignoring the exact line. Two instances of the same rule in the same file at
 * different lines share a key.
 *
 * The full content `id` keys on the line so it's unique per instance (right for
 * SARIF alerts + branch naming), but that makes it UNSTABLE under a fix: almost
 * every fix adds or removes lines, shifting every concern below it to a new line
 * → a new id. If ✗→✓ verification compared raw ids, a shifted-but-unfixed concern
 * would look RESOLVED (old id gone) and simultaneously look like a REGRESSION
 * (new id appeared) — a false attestation either way. `terraform_verify_remediation`
 * compares on this key instead, so a line shift can't fabricate a resolution or a
 * regression. Derived identically to `id` minus the line (same bare-rule
 * normalization) so keys match across the original scan and the re-scan.
 */
/** Strip a rule id's own `<source>:` namespace prefix, if present — the
 *  normalization shared by `concernKeyOf` (per-file key) and the fix-memory
 *  finding-TYPE key (`source|bareRule`, file-independent). One helper so the two
 *  can never disagree on what "the same rule" means. */
export function bareRuleOf(source: string, ruleId: string): string {
  const prefix = `${source}:`;
  return ruleId.startsWith(prefix) ? ruleId.slice(prefix.length) : ruleId;
}

export function concernKeyOf(c: Pick<Concern, "source" | "rule_id" | "location">): string {
  return createHash("sha1")
    .update(`${c.source}|${bareRuleOf(c.source, c.rule_id)}|${c.location.file}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * One reason a scanner that ran still did not see everything.
 *
 * `check` identifies the gap (`<source>:<what>`) so a consumer can tell one
 * cause from another without parsing prose — the standards report maps the
 * provider-schema gap onto the exact rules it blinds. `reason` is the
 * human-facing sentence.
 */
export interface CoverageGap {
  check: string;
  reason: string;
}

/**
 * What a scanner says it did not report because a skip silenced it: Checkov's
 * `results.skipped_checks`, read only when a run asks for them (a proof of a cloud finding's
 * fix needs them; `--quiet` drops them from every other run). `read: false` says the run
 * asked and could not read them, which a proof treats as a skip it cannot rule out.
 */
export type ScannerSkips =
  | {
      read: true;
      suppressed: Concern[];
      /** what the same run reports failing: `--check` overrides the config the plain run obeys */
      failing: Concern[];
    }
  | { read: false; reason: string };

export type ScannerOutcome = {
  source: Concern["source"];
  ran: boolean;
  skipped_reason?: string;
  /**
   * Set with `ran: false` when the run turned this scanner off (`tools_enabled`,
   * a licence gate): a configuration choice. A scanner that was on but did not
   * run (not installed, timed out, unparseable output) leaves it unset, and that
   * is a coverage gap (`scanCoverage.ts`), never a clean result.
   */
  disabled?: boolean;
  concerns: Concern[];
  /** The findings a skip silenced, when the run asked for them (see {@link ScannerSkips}). */
  skips?: ScannerSkips;
  /**
   * For `terraform validate` only: count of roots where terraform RAN but its
   * `-json` output could not be parsed (a real CLI-level failure, not a missing
   * binary). Lets the validate tool report `passed` as fail-closed instead of
   * silently treating an un-validated root as clean. Undefined/0 elsewhere.
   */
  unvalidated?: number;
  /**
   * A scanner that RAN but whose coverage was incomplete — a named check inside
   * it could not execute, or it was not shown the whole workspace. Distinct from
   * `ran: false` (nothing ran) and from an empty `concerns` (everything ran and
   * found nothing), which is exactly the distinction that stops a partially-blind
   * scan reading as a clean one. Folded into the verification summary's
   * INCONCLUSIVE list, never dropped.
   *
   * A LIST, because the causes are independent and can hold at once: the native
   * pack can be blind to its two schema-backed rules AND have been handed a
   * truncated tree, and a reader told only about the first would draw exactly the
   * wrong conclusion about the second. The emitted `scanners_partial` was already
   * an array, so this shape is what consumers were being given all along.
   */
  partial?: readonly CoverageGap[];
  /**
   * Set when this scanner executed under egress denial (the `tools_network` input).
   * `"kernel"` only when every execution of its binary this process ran inside
   * a fresh network namespace (see scannerNetns.ts); otherwise `"partial"`: the
   * env-level proxy contract, which a malicious binary can ignore. The run
   * summary and the evidence bundle record it so an assessor can see WHICH
   * findings were produced under bounded egress; absence means the tool ran
   * with open egress.
   */
  egress_isolation?: EgressIsolation;
};

export function skipped(source: Concern["source"], reason: string): ScannerOutcome {
  return { source, ran: false, skipped_reason: reason, concerns: [] };
}

/**
 * A bare trivy check id in one comparable, lowercased form. Trivy ≥0.7x reports
 * `AWS-0088` where earlier releases — and every waiver, doc link and taxonomy
 * row written against them — say `AVD-AWS-0088`; both name the same check. Any
 * other id (`ckv_aws_19`, `aws-s3-enable-bucket-encryption`) is only lowercased.
 */
export function canonicalTrivyRule(bare: string): string {
  const lower = bare.trim().toLowerCase();
  return /^[a-z]+-\d+$/.test(lower) ? `avd-${lower}` : lower;
}

/**
 * Re-base a concern produced by a per-root command (its file is relative to the
 * root dir) onto the scan `cwd` by prefixing the root's `relDir`, and recompute
 * the content id so it stays consistent with the cwd-relative scanners (✗→✓).
 * A no-op when `relDir` is "" (the root IS cwd).
 */
export function rebaseConcern(c: Concern, relDir: string): Concern {
  if (!relDir) return c;
  // normalized: checkov run over one root reports its modules as `../../modules/x`
  const file = posix.normalize(`${relDir}/${c.location.file}`);
  const prefix = `${c.source}:`;
  const bareRule = c.rule_id.startsWith(prefix) ? c.rule_id.slice(prefix.length) : c.rule_id;
  return {
    ...c,
    location: { ...c.location, file },
    id: concernId(c.source, bareRule, file, c.location.line),
  };
}

/**
 * True when a path is a Terraform-dialect source file Infraweaver may remediate.
 *
 * `.tofu` counts (2026-08-24, #13h(a)). It was excluded before, which meant the
 * OpenTofu half of a `cross-dialect-syntax` conflict — a rule that fires only
 * when BOTH binaries are excluded, so both halves are real — was dropped by
 * `buildConcernResult` and never reached the fix loop. The agent was told the
 * tree "also contains syntax the other binary cannot parse" and then shown only
 * the `.tf` side of it.
 *
 * This list and `DEFAULT_ALLOWED_PATHS` (guardrails.ts) must agree: admitting a
 * concern the push guard would then refuse to let us edit is the worse failure
 * of the two — it burns fix attempts on a file that can never be written. The
 * rationale for widening both is recorded on `DEFAULT_ALLOWED_PATHS`.
 */
export function isTerraformFile(file: string): boolean {
  const f = file.toLowerCase();
  return f.endsWith(".tf") || f.endsWith(".tfvars") || f.endsWith(".tofu");
}

/**
 * The FIX-LOOP filter: Remediate is Terraform-first. A concern in a
 * non-`.tf`/`.tfvars` file can never be remediated (the `allowed_paths` push
 * guardrail blocks the edit, and the `✗→✓` proof machinery is Terraform-specific).
 * The single chokepoint that enforces this is `buildConcernResult`
 * (concernResult.ts), through which EVERY fixer-feeding surface routes —
 * `terraform_scan`, `read_findings`, `detect_plan_drift` and
 * `ingest_external_findings` — so a non-Terraform concern can never reach grouping,
 * a PR branch, or the verifier no matter which tool produced it.
 * The READ-ONLY surfaces (Assess / SARIF / evidence) deliberately do NOT use this
 * filter: they scope by detected IaC language instead (`inLanguageScope`), which is
 * how multi-language Assess widens breadth without ever faking a fix proof for a
 * format the machinery can't verify.
 */
export function isTerraformConcern(c: Concern): boolean {
  return isTerraformFile(c.location.file);
}

/**
 * The Terraform a pull-request review covers: configuration in either syntax,
 * variables and the lock file. Wider than `isTerraformFile` because a review
 * writes nothing — a JSON-syntax misconfiguration is still the PR's to answer
 * for, and its gate must see it.
 */
export function isReviewedTerraformFile(path: string): boolean {
  const f = path.toLowerCase();
  return (
    isTerraformFile(f) ||
    f.endsWith(".tf.json") ||
    f.endsWith(".tfvars.json") ||
    f === ".terraform.lock.hcl" ||
    f.endsWith("/.terraform.lock.hcl")
  );
}

export function dedupe(concerns: Concern[]): Concern[] {
  const seen = new Set<string>();
  const out: Concern[] = [];
  for (const c of concerns) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  return out;
}

export function sortConcerns(concerns: Concern[]): Concern[] {
  return [...concerns].sort((a, b) => {
    const sev = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sev !== 0) return sev;
    return a.id.localeCompare(b.id);
  });
}

export function lowerSeverity(s: string | undefined): Severity {
  const v = (s ?? "").toLowerCase();
  return (SEVERITIES as readonly string[]).includes(v) ? (v as Severity) : "medium";
}

/**
 * A scoped unit of work = all concerns in one file. Different scanners flag the
 * same underlying defect under different rule ids (trivy ∩ checkov overlap
 * heavily on e.g. S3 buckets), so per-concern PRs would spam many PRs for one
 * bad file. Remediate acts on ONE group per PR (branch `remediate/<group.id>`),
 * fixing every concern in the file together and proving them all cleared (✗→✓).
 */
export interface ConcernGroup {
  /** stable id — the remediation branch/PR key (`remediate/<id>`). Derived from
   * the file (by-file grouping) or the rule (by-rule grouping). */
  id: string;
  /** the branch its fix is pushed to: `remediate/<id>`, plus `--<base>` when the
   * PR targets a branch other than the repository default — or the head of the
   * remediation PR already open for this group into the same base. */
  branch?: string;
  /** the group's primary file (by-file) or a human label like "3 files"
   * (by-rule); `files` carries the full list for by-rule groups. */
  file: string;
  /** every file the group spans. one entry for a by-file group; the
   * full set for a by-rule group (the agent must fix the rule in all of them). */
  files?: string[];
  /** how the group was formed — `file` (default) or `rule`. */
  grouping?: "file" | "rule";
  /** highest severity among the group's concerns. */
  severity: Severity;
  concern_count: number;
  /** distinct rule ids in the group, for the PR body. */
  rule_ids: string[];
  /** the concern ids the re-scan must confirm are gone to call this ✓. */
  concern_ids: string[];
  /** `auto` (open a normal PR) or `needs-human` (escalate). attached by
   * the scan tool from the group's concerns, not by `groupConcerns` (which has
   * no autonomy threshold). undefined until the scan tool annotates it. */
  autonomy?: Autonomy;
  /** why the group was escalated (empty/absent for `auto`). */
  autonomy_reasons?: string[];
  /** where the group sits among groups of the same severity (see coverage.ts).
   * undefined when the producing tool supplied no ordering signals. */
  priority?: PriorityBand;
}

/** Tie-break bands for groups of equal severity, earliest first: a finding the
 *  team already fixed that came back, new in a changed file, new, in a changed
 *  file, and already-accepted debt — which stays eligible, just last. */
export const PRIORITY_BANDS = ["reintroduced", "changed-new", "new", "changed", "known"] as const;
export type PriorityBand = (typeof PRIORITY_BANDS)[number];

export type Autonomy = "auto" | "needs-human";

export type BlastTier = "low" | "medium" | "high";

/**
 * What the keys-free equivalence COMPUTATION can conclude about a refactor.
 *
 * The third value is the whole point. A boolean has only "yes" and "no", so a
 * refactor we could not attribute deterministically came back `false` — which
 * reads as "we established this is NOT equivalent". That is a different, and
 * stronger, claim than "we could not establish it either way", and asserting it
 * inside a signed evidence bundle is exactly the dishonesty the proof chain
 * exists to avoid.
 *
 *   - `proven`       — every static invariant held: same resource set, identical
 *                      argument names, every relocation covered by a `moved {}`.
 *   - `declined`     — a violation was POSITIVELY established. We know it is not
 *                      behaviour-preserving.
 *   - `unverifiable` — the evidence does not settle it. Ambiguous relocations,
 *                      addresses in multi-instantiated or nested modules, a plan
 *                      whose create/delete pairing is not unique.
 *
 * `declined` and `unverifiable` both FAIL the gate — fail-closed is unchanged,
 * and only `proven` may proceed. They differ in what the run is allowed to SAY,
 * not in what it is allowed to do.
 */
export type EquivalenceVerdict = "proven" | "declined" | "unverifiable";
