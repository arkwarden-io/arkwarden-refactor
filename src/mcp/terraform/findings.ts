import { type } from "arktype";
import { TOOL_NAME } from "#app/brand";
import { ruleDocUrl } from "#app/mcp/terraform/decisions";
import {
  findReintroduced,
  lineageResolver,
  type ReintroducedFinding,
} from "#app/mcp/terraform/lineage";
import { NATIVE_SOURCE, nativeRuleOf } from "#app/mcp/terraform/nativeRules";
import { toRepoRelative } from "#app/mcp/terraform/paths";
import { parseScannerJson } from "#app/mcp/terraform/scannerJson";
import { compareText } from "#app/mcp/terraform/text";
import {
  type Concern,
  concernId,
  cvssScoreForSeverity,
  isTerraformFile,
  lowerSeverity,
  type Severity,
  severityFromCvss,
} from "#app/mcp/terraform/types";
import { redactSecrets } from "#app/utils/redact";

// --- reviewer findings (read_findings) ------------------------------------

/**
 * The subset of a terraform-reviewer (Assessor) `findings.json` finding that
 * ArkWarden consumes. The reviewer's contract is a deliberate SUPERSET of the
 * Concern model (same content-id formula, same severity enum) — see
 * ../terraform-reviewer/schemas/findings.schema.json. Extra fields
 * (lens/standard/control_id/confidence/state) are ignored except `state`.
 */
const ReviewerFinding = type({
  "category?": "string",
  "source?": "string",
  "rule_id?": "string",
  // verified (deterministic) | evidence (confirm manually) | human_only (out of scope).
  "state?": "string",
  "severity?": "string",
  "evidence?": "string",
  "location?": { "file?": "string", "line?": "number | null" },
  "remediation_hint?": "string | null",
});

const ReviewerFindingsReport = type({
  "schema_version?": "string",
  "findings?": ReviewerFinding.array().or("null"),
});

/**
 * Map a reviewer `source` to a Concern source. The scanners ArkWarden also runs
 * (checkov / tflint / trivy / terraform-fmt / terraform-validate) keep their
 * name, so re-running them reproduces the identical content id — those concerns
 * are ✗→✓ verifiable. Everything else (tfsec — whose rule ids differ from
 * trivy's — plus infracost, llm, …) collapses to `reviewer`: the original tool
 * stays visible in `rule_id`, but ArkWarden can't reproduce the id, so
 * `terraform_verify_remediation` will honestly report it unresolved.
 *
 * NB: trivy ✗→✓ verifiability assumes the reviewer's trivy `rule_id` equals
 * ArkWarden's (both `trivy:<AVDID>`). That holds today (the reviewer's SARIF
 * `ruleId` is the AVD id); if a future Trivy diverges SARIF ruleId from the
 * JSON AVDID, trivy-source findings would stop matching on re-scan.
 */
function mapReviewerSource(source: string | undefined): Concern["source"] {
  switch (source) {
    case "checkov":
    case "tflint":
    case "trivy":
    case "terraform-fmt":
    case "terraform-validate":
    // our own native pack: re-running a scan reproduces the identical id, so a
    // findings.json that carries it back to us stays ✗→✓ verifiable.
    case NATIVE_SOURCE:
      return source;
    default:
      return "reviewer";
  }
}

function mapReviewerCategory(category: string | undefined): Concern["category"] {
  switch (category) {
    case "security":
      return "security";
    case "style":
      return "style";
    case "cost":
      return "cost";
    default:
      return "correctness";
  }
}

/**
 * Map a reviewer `findings.json` body into Concern[]. Drops `human_only`
 * findings (out of scope — not auto-remediable). Paths are normalized to
 * repo-relative POSIX (same as the scanners) so ids and grouping stay portable.
 */
export function parseReviewerFindings(json: string, cwd = ""): Concern[] {
  const parsed = parseScannerJson(ReviewerFindingsReport, json, "reviewer findings");
  const out: Concern[] = [];
  for (const f of parsed.findings ?? []) {
    if (f.state === "human_only") continue;
    const file = toRepoRelative(f.location?.file, cwd);
    // Skip findings that don't point at a Terraform file — they aren't per-file
    // remediable. In particular the reviewer's infracost/cost findings are keyed
    // to a project *directory* (not a `.tf`), so they land here; cost is surfaced
    // during remediation by `infracost_diff` (E1), not by editing a directory.
    if (!isTerraformFile(file)) continue;
    const line = f.location?.line ?? null;
    const source = mapReviewerSource(f.source);
    const ruleId = f.rule_id || "finding";
    // ArkWarden's own parsers store `rule_id` namespaced (`${source}:${rule}`)
    // but hash only the bare rule into the content id. Strip a matching
    // `${source}:` prefix so a checkov/tflint/trivy/fmt finding from the reviewer
    // reproduces the SAME id ArkWarden's own scan would — keeping it ✗→✓
    // verifiable. `reviewer`-source findings keep the full rule_id in the hash
    // (they aren't reproducible anyway). Both namespaced and bare inputs work.
    const bareRule =
      source !== "reviewer" && ruleId.startsWith(`${source}:`)
        ? ruleId.slice(source.length + 1)
        : ruleId;
    out.push({
      id: concernId(source, bareRule, file, line),
      source,
      rule_id: ruleId,
      severity: lowerSeverity(f.severity),
      category: mapReviewerCategory(f.category),
      evidence: f.evidence || ruleId,
      location: { file, line },
      remediation_hint: f.remediation_hint ?? null,
    });
  }
  return out;
}

// --- SARIF ingestion (read_findings) --------------------------------------

const SarifLocation = type({
  "physicalLocation?": {
    "artifactLocation?": { "uri?": "string" },
    "region?": { "startLine?": "number" },
  },
});
const SarifSuppression = type({
  kind: "'inSource' | 'external'",
  "justification?": "string",
});
const SarifResult = type({
  "ruleId?": "string",
  "level?": "string",
  "message?": { "text?": "string" },
  "locations?": SarifLocation.array(),
  "properties?": {
    "security-severity?": "string",
    "reintroduced?": { resolved_at: "string" },
  },
  "suppressions?": SarifSuppression.array(),
  "partialFingerprints?": { "[string]": "string" },
});
const SarifRule = type({
  "id?": "string",
  "helpUri?": "string",
  "shortDescription?": { "text?": "string" },
});
const SarifRun = type({
  "tool?": { "driver?": { "name?": "string", "rules?": SarifRule.array() } },
  "results?": SarifResult.array(),
});
const SarifReport = type({
  "version?": "string",
  "$schema?": "string",
  "runs?": SarifRun.array(),
});
// the same shapes serve the emit side (buildSarifReport) as plain types.
type SarifReport = typeof SarifReport.infer;
type SarifRule = typeof SarifRule.infer;
type SarifResult = typeof SarifResult.infer;

/** true when a parsed JSON object looks like a SARIF report (the standard
 * scanner-output format) rather than a terraform-reviewer findings.json. */
export function isSarif(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const o = parsed as Record<string, unknown>;
  const schema = typeof o.$schema === "string" ? o.$schema.toLowerCase() : "";
  return Array.isArray(o.runs) && (schema.includes("sarif") || typeof o.version === "string");
}

/** map a SARIF driver name to a Concern source (so a re-run reproduces the id
 * for the scanners ArkWarden also runs; everything else → `reviewer`). */
function mapSarifDriver(name: string | undefined): Concern["source"] {
  switch ((name ?? "").toLowerCase()) {
    case "trivy":
      return "trivy";
    case "checkov":
      return "checkov";
    case "tflint":
      return "tflint";
    // a SARIF report we emitted ourselves — the driver name IS the native source,
    // so it round-trips as native rather than collapsing to `reviewer`.
    case NATIVE_SOURCE:
      return NATIVE_SOURCE;
    default:
      return "reviewer";
  }
}

/** SARIF `level` → severity (a `security-severity` property refines it). */
function sarifSeverity(level: string | undefined, securitySeverity: string | undefined): Severity {
  const score = securitySeverity ? Number.parseFloat(securitySeverity) : Number.NaN;
  if (Number.isFinite(score) && score > 0) return severityFromCvss(score);
  switch ((level ?? "").toLowerCase()) {
    case "error":
      return "high";
    case "warning":
      return "medium";
    case "note":
      return "low";
    default:
      return "info";
  }
}

/**
 * Parse a SARIF 2.1.0 report (the standard scanner-output format Trivy /
 * Checkov / tflint all emit) into Concern[]. The driver name picks the source so
 * a finding from a scanner ArkWarden re-runs reproduces the SAME content id
 * (✗→✓ verifiable); other tools collapse to `reviewer`. Rule docs come from the
 * matching `tool.driver.rules[].helpUri`. Non-Terraform files are dropped.
 */
export function parseSarifFindings(json: string, cwd = ""): Concern[] {
  let report: SarifReport;
  try {
    report = parseScannerJson(SarifReport, json, "SARIF");
  } catch {
    return [];
  }
  const out: Concern[] = [];
  for (const run of report.runs ?? []) {
    const source = mapSarifDriver(run.tool?.driver?.name);
    const ruleDocs = new Map<string, string>();
    for (const rule of run.tool?.driver?.rules ?? []) {
      if (rule.id && rule.helpUri) ruleDocs.set(rule.id, rule.helpUri);
    }
    for (const result of run.results ?? []) {
      const loc = result.locations?.[0]?.physicalLocation;
      const file = toRepoRelative(loc?.artifactLocation?.uri, cwd);
      if (!isTerraformFile(file)) continue;
      const start = loc?.region?.startLine;
      const line = typeof start === "number" && start > 0 ? start : null;
      const rawRule = result.ruleId || "finding";
      // strip a `${source}:` prefix if a tool already namespaced it, so the
      // content id matches ArkWarden's own scan of the same rule.
      const bareRule =
        source !== "reviewer" && rawRule.startsWith(`${source}:`)
          ? rawRule.slice(source.length + 1)
          : rawRule;
      const ruleId = source === "reviewer" ? rawRule : `${source}:${bareRule}`;
      out.push({
        id: concernId(source, bareRule, file, line),
        source,
        rule_id: ruleId,
        severity: sarifSeverity(result.level, result.properties?.["security-severity"]),
        // a native rule declares its own category (the governance rules are
        // `correctness`, not security) — keep it on the round-trip.
        category: source === "tflint" ? "style" : (nativeRuleOf(ruleId)?.category ?? "security"),
        evidence: result.message?.text || ruleId,
        location: { file, line },
        remediation_hint: ruleDocs.get(rawRule) ?? null,
      });
    }
  }
  return out;
}

/** dispatch a findings file to the right parser: SARIF (standard scanner
 * output) or a terraform-reviewer findings.json. */
export function parseFindingsFile(json: string, cwd = ""): Concern[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || "{}");
  } catch {
    return [];
  }
  return isSarif(parsed) ? parseSarifFindings(json, cwd) : parseReviewerFindings(json, cwd);
}

// --- SARIF emit (GitHub code-scanning) ------------------------------------

/** Concern severity → SARIF `level`. SARIF has only error/warning/note, so
 * critical+high collapse to `error`, medium → `warning`, low+info → `note`. The
 * finer grade survives in the `security-severity` property below. */
function severityToSarifLevel(s: Severity): "error" | "warning" | "note" {
  switch (s) {
    case "critical":
    case "high":
      return "error";
    case "medium":
      return "warning";
    default:
      return "note";
  }
}

/** Concern severity → the numeric `security-severity` GitHub reads to colour the
 * alert (0–10 CVSS-like scale). */
function securitySeverityScore(s: Severity): string {
  return cvssScoreForSeverity(s).toFixed(1);
}

/**
 * Each concern's lineage fingerprint, made unique within the report. The lineage
 * key names rule, file and enclosing resource, so two hits of one rule inside
 * one resource (two `ingress` blocks) share it — and code scanning reads results
 * with equal fingerprints as ONE alert. A repeat therefore gets an occurrence
 * suffix in line order, `key:2`, `key:3`, as GitHub's own `primaryLocationLineHash`
 * does. The first occurrence keeps the bare key, so an existing alert keeps its
 * identity; an ordinal moves only when a hit is added or removed ahead of
 * another in the same resource, never on a plain line shift.
 */
function occurrenceFingerprints(concerns: Concern[], lineageOf: (c: Concern) => string): string[] {
  const keys = concerns.map(lineageOf);
  const groups = new Map<string, number[]>();
  keys.forEach((key, i) => {
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  const out = [...keys];
  for (const [key, indices] of groups) {
    if (indices.length < 2) continue;
    const ordered = indices.sort((a, b) => {
      const ca = concerns[a] as Concern;
      const cb = concerns[b] as Concern;
      return (
        (ca.location.line ?? 0) - (cb.location.line ?? 0) ||
        // pinned to "en", not code-unit order like the rest of the scanner: the order numbers
        // fingerprints alerts and baselines already hold, so changing it would renumber them
        ca.id.localeCompare(cb.id, "en") ||
        a - b
      );
    });
    ordered.forEach((index, n) => {
      if (n > 0) out[index] = `${key}:${n + 1}`;
    });
  }
  return out;
}

function reintroducedProperty(hit: ReintroducedFinding | undefined): {
  reintroduced?: { resolved_at: string };
} {
  return hit ? { reintroduced: { resolved_at: hit.resolved_at } } : {};
}

/**
 * Emit a set of concerns as a SARIF 2.1.0 report for GitHub code-scanning (the
 * inverse of `parseSarifFindings` — close the loop so an ArkWarden scan can
 * populate the repo's Security tab via `github/codeql-action/upload-sarif`). One
 * `run` with the `arkwarden` driver, a deduped `rules` array (each rule's
 * `helpUri` from `ruleDocUrl`), and one `result` per concern carrying its
 * `level`, `security-severity`, message, and `file:line`. Deterministic (rules
 * sorted, fingerprints derived from content) so re-emitting an unchanged scan
 * yields a byte-identical report.
 *
 * Each result carries a lineage fingerprint (see `lineage.ts`): the finding's
 * rule, file and enclosing resource, with no line in it. GitHub computes its own
 * line hash on upload; this one lets any consumer follow ONE finding across
 * edits without mistaking two resources in one file for the same alert — and,
 * via an occurrence ordinal (`occurrenceFingerprints`), two hits of one rule
 * inside one resource. `lineageOf` must read the tree the concerns were scanned
 * from — without it the key degrades to per-file. `resolved` is the baseline's
 * resolved ledger; a result it matches is marked `reintroduced`.
 */
export function buildSarifReport(
  concerns: Concern[],
  opts: {
    lineageOf?: (c: Concern) => string;
    resolved?: ReadonlyMap<string, string>;
  } = {},
): SarifReport {
  const lineageOf = opts.lineageOf ?? lineageResolver();
  const reintroduced = new Map(
    findReintroduced(concerns, opts.resolved ?? new Map()).map((r) => [r.concern_id, r]),
  );
  // deduped rule metadata, keyed by the namespaced rule_id (the SARIF ruleId).
  const rulesById = new Map<string, SarifRule>();
  for (const c of concerns) {
    if (rulesById.has(c.rule_id)) continue;
    const helpUri = ruleDocUrl(c);
    rulesById.set(c.rule_id, {
      id: c.rule_id,
      ...(helpUri ? { helpUri } : {}),
      // LLM02: evidence is repo-derived and can carry a secret — redact before it
      // reaches SARIF (uploaded to GitHub Code Scanning, a durable artifact).
      shortDescription: { text: redactSecrets(c.evidence).slice(0, 200) },
    });
  }
  const rules = [...rulesById.values()].sort((a, b) => compareText(a.id ?? "", b.id ?? ""));
  const fingerprints = occurrenceFingerprints(concerns, lineageOf);
  const results: SarifResult[] = concerns.map((c, i) => ({
    ruleId: c.rule_id,
    level: severityToSarifLevel(c.severity),
    message: { text: redactSecrets(c.evidence) },
    properties: {
      "security-severity": securitySeverityScore(c.severity),
      ...reintroducedProperty(reintroduced.get(c.id)),
    },
    partialFingerprints: { [`${TOOL_NAME}/lineage/v1`]: fingerprints[i] as string },
    ...(c.suppression
      ? {
          suppressions: [
            {
              kind:
                c.suppression.source === "inline" ? ("inSource" as const) : ("external" as const),
              justification: redactSecrets(c.suppression.reason),
            },
          ],
        }
      : {}),
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: c.location.file },
          ...(c.location.line ? { region: { startLine: c.location.line } } : {}),
        },
      },
    ],
  }));
  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [{ tool: { driver: { name: TOOL_NAME, rules } }, results }],
  };
}
