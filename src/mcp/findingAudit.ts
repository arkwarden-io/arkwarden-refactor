/**
 * The pre-post audit for a review finding: coherence rules that must hold for
 * it to be posted at all, and a severity computed from the reviewer's stated
 * inputs rather than taken from its prose.
 *
 * Adapted from the review and calibration stages of Google's Mantis toolkit
 * (Apache-2.0), with two deliberate departures:
 *
 *   - The arithmetic runs HERE, in code. The reviewer supplies impact,
 *     likelihood, exposure and a verdict per cap rule; it never supplies the
 *     severity. A model asked to score its own finding inflates it, and one
 *     asked to apply a rubric it is also scoring gets the arithmetic wrong.
 *   - The caps are written for infrastructure code. Mantis force-lowers any
 *     finding that was not reproduced and caps statically-confirmed ones below
 *     critical; applied to Terraform, where nearly every finding is static, that
 *     would rate a public database the same as a missing tag.
 *
 * What carries over unchanged is the discipline: every rule is recorded as
 * applies / does not apply / unknown; UNKNOWN never applies a cap, it marks the
 * calibration incomplete; a cap can lower a score and never raise it; and a
 * finding that fails a coherence rule is withheld and listed, never silently
 * deleted.
 */
import { type } from "arktype";
import { parseBlocks } from "#app/mcp/terraform/hcl";
import { resourceAddressAt } from "#app/mcp/terraform/suppressions";
import type { Severity } from "#app/mcp/terraform/types";
import { neutralizeMarkup } from "#app/mcp/untrustedContent";

/** Rules a finding must not FAIL to be posted. */
const COHERENCE_RULES = {
  cited_code_exists:
    "the file, lines and resource the finding cites exist at the reviewed commit (checked by the tool; a wrong citation fails it)",
  exposure_path:
    "a security finding names HOW an actor reaches the resource — public ingress, a cross-account trust, an exported output — in `exposure_path`; not_applicable for non-security findings",
  not_mitigated_elsewhere:
    "no sibling resource, module default, provider default or call-site override already satisfies the control",
  config_reachable:
    "the configuration is actually instantiated — not `count = 0`, an empty `for_each`, a data source, or code nothing calls",
} as const;
export type CoherenceRule = keyof typeof COHERENCE_RULES;

type CapEffect = "force_low" | "cap_medium" | "cap_high";

/** Severity caps for infrastructure findings. An `applies` verdict lowers the
 *  computed severity to at most the cap; it never raises it. */
const CALIBRATION_CAPS = {
  hygiene_only: {
    effect: "force_low",
    meaning:
      "tags, naming, formatting, descriptions or version-pin style — no security, data or availability consequence on its own",
  },
  non_production_scope: {
    effect: "force_low",
    meaning:
      "examples, test fixtures or sandbox-only configuration that never deploys to a real environment",
  },
  defense_in_depth_only: {
    effect: "cap_medium",
    meaning:
      "another control already blocks the path (e.g. no encryption at rest on a bucket that is private and holds no sensitive data) — fixing it hardens, it does not close an opening",
  },
  requires_existing_admin: {
    effect: "cap_medium",
    meaning:
      "exploiting it needs privileges that already grant the same access (account admin, IAM write) — the attacker gains nothing they did not already have",
  },
  single_resource_blast: {
    effect: "cap_medium",
    meaning: "the worst case is confined to one resource that holds nothing sensitive",
  },
  non_default_input: {
    effect: "cap_high",
    meaning: "insecure only when a caller passes a non-default variable or module input",
  },
  requires_user_action: {
    effect: "cap_high",
    meaning: "exploitation needs someone to act first — assume a role, run a pipeline, open a link",
  },
} as const satisfies Record<string, { effect: CapEffect; meaning: string }>;
export type CapRule = keyof typeof CALIBRATION_CAPS;

/** How reachable the affected resource is; scales the hazard. */
const EXPOSURE_MULTIPLIER = {
  internet: 1.0,
  internal: 0.8,
  privileged: 0.5,
  none: 0.2,
} as const;

const RuleOutcome = type("'pass' | 'fail' | 'unknown' | 'not_applicable'");
const CapOutcome = type("'applies' | 'does_not_apply' | 'unknown'");
const Score = type("1 <= number.integer <= 5");

const coherenceShape = Object.fromEntries(
  Object.keys(COHERENCE_RULES).map((rule) => [`${rule}?`, RuleOutcome]),
) as Record<`${CoherenceRule}?`, typeof RuleOutcome>;
const capsShape = Object.fromEntries(
  Object.keys(CALIBRATION_CAPS).map((rule) => [`${rule}?`, CapOutcome]),
) as Record<`${CapRule}?`, typeof CapOutcome>;

export const FindingAudit = type({
  "resource_address?": type.string.describe(
    "the resource the finding is about, as `type.name` (`aws_s3_bucket.logs`), `data.type.name` or `module.name`. The tool checks it is declared in the commented file and, when the commented line sits inside a resource or data block, that it is that block; a finding failing either check is withheld.",
  ),
  "coherence?": type(coherenceShape).describe(
    `pass / fail / unknown / not_applicable per rule — a FAIL withholds the finding. ${Object.entries(
      COHERENCE_RULES,
    )
      .map(([rule, meaning]) => `\`${rule}\`: ${meaning}`)
      .join("; ")}. An omitted rule counts as unknown.`,
  ),
  "exposure_path?": type.string.describe(
    "one sentence: how an actor reaches the affected resource. Required for `exposure_path: pass`.",
  ),
  impact: Score.describe(
    "1-5: what the worst realistic outcome is worth to an attacker OVER what they could already do (marginal capability). 1 = no new capability (hygiene, defense in depth); 5 = full data or control-plane access.",
  ),
  likelihood: Score.describe(
    "1-5: how likely exploitation is as the configuration stands. 1 = needs an unlikely precondition; 5 = trivially exploitable by default.",
  ),
  exposure: type("'internet' | 'internal' | 'privileged' | 'none'").describe(
    "who can reach the resource: internet (anyone), internal (inside the network or account), privileged (only already-privileged principals), none (unreachable).",
  ),
  "caps?": type(capsShape).describe(
    `applies / does_not_apply / unknown per cap rule; an applying cap LOWERS the computed severity and can never raise it. ${Object.entries(
      CALIBRATION_CAPS,
    )
      .map(([rule, cap]) => `\`${rule}\` (${cap.effect.replace("_", " ")}): ${cap.meaning}`)
      .join("; ")}. An omitted rule counts as unknown and marks the calibration incomplete.`,
  ),
});
export type FindingAudit = typeof FindingAudit.infer;

export type AuditOutcome =
  | { verdict: "withhold"; reasons: string[] }
  | {
      verdict: "post";
      severity: Severity;
      /** (impact + likelihood) × exposure multiplier, capped at 10 */
      hazard: number;
      /** the cap rules that applied and changed nothing or lowered the score */
      capsApplied: CapRule[];
      /** cap rules left unknown or omitted — the severity may be too high */
      unknownCaps: CapRule[];
      /** coherence rules left unknown or omitted */
      unknownCoherence: CoherenceRule[];
    };

const SEVERITY_ORDER: readonly Severity[] = ["low", "medium", "high", "critical"];

function lower(a: Severity, b: Severity): Severity {
  return SEVERITY_ORDER.indexOf(a) <= SEVERITY_ORDER.indexOf(b) ? a : b;
}

/** Hazard bands, as in the Mantis rubric: 8+ critical, 6+ high, 3+ medium. */
function bandFor(hazard: number): Severity {
  if (hazard >= 8) return "critical";
  if (hazard >= 6) return "high";
  if (hazard >= 3) return "medium";
  return "low";
}

const CAP_CEILING: Record<CapEffect, Severity> = {
  force_low: "low",
  cap_medium: "medium",
  cap_high: "high",
};

/** The addresses declared in an HCL file: `type.name`, `data.type.name`, `module.name`. */
export function declaredAddresses(content: string): Set<string> {
  const out = new Set<string>();
  for (const block of parseBlocks(content, ["resource", "data", "module"])) {
    const [first, second] = block.labels;
    if (block.keyword === "module" && first) out.add(`module.${first}`);
    else if (first && second) {
      out.add(block.keyword === "data" ? `data.${first}.${second}` : `${first}.${second}`);
    }
  }
  return out;
}

export interface CitedCode {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  /** the commented file at the reviewed commit; null when it does not exist */
  content: string | null;
}

/**
 * The tool's own check of `cited_code_exists`. Only the RIGHT side is checked:
 * a LEFT-side comment is about code the PR removed, which is not on disk.
 * Returns the failure reason, or null when the citation holds or cannot be
 * checked (in which case the reviewer's own verdict stands).
 */
function citationFailure(audit: FindingAudit, cited: CitedCode): string | null {
  if (cited.side === "LEFT") return null;
  const path = codeSpan(cited.path);
  if (cited.content === null) return `${path} does not exist at the reviewed commit`;
  // a trailing newline is a line terminator, not an extra citable line.
  const lines = cited.content.split("\n").length - (cited.content.endsWith("\n") ? 1 : 0);
  if (cited.line > lines) {
    return `${path} has ${lines} lines; the finding cites line ${cited.line}`;
  }
  const address = audit.resource_address?.trim();
  // `.tf` / `.tofu` only: a `.tfvars` file assigns values and declares no blocks,
  // so every address would read as undeclared there.
  if (address && /\.(tf|tofu)$/i.test(cited.path)) {
    // an instance address (`aws_s3_bucket.logs[0]`, `module.x["a"]`) names a
    // block the file declares without its index
    const declared = address.replace(/(\[[^\]]*\])+$/, "");
    if (!declaredAddresses(cited.content).has(declared)) {
      return `cites ${codeSpan(address)}, which is not declared in ${path}`;
    }
    // a comment on a line inside ANOTHER resource is about that resource, not
    // the one it names. A line in no resource/data block (a module call, a
    // variable) cannot be checked this way and stands.
    const enclosing = resourceAddressAt(cited.content, cited.line);
    if (enclosing !== null && enclosing !== declared) {
      return `cites ${codeSpan(address)}, but line ${cited.line} of ${path} is inside ${codeSpan(enclosing)}`;
    }
  }
  return null;
}

/** Longest agent-supplied path or address quoted into a withheld reason. */
const MAX_QUOTED_CHARS = 200;

/**
 * An agent-supplied string as an inline code span in the review body. Neutralised
 * and truncated: a backtick would close the span, and a newline or an HTML tag
 * (`</details>`) would break out of the collapsed block the reasons are listed in.
 */
function codeSpan(text: string): string {
  const safe = neutralizeMarkup(text);
  return `\`${safe.length > MAX_QUOTED_CHARS ? `${safe.slice(0, MAX_QUOTED_CHARS)}…` : safe}\``;
}

/** Evaluate one audited finding. Pure. */
export function evaluateFindingAudit(audit: FindingAudit, cited: CitedCode): AuditOutcome {
  const coherence: Partial<Record<CoherenceRule, string>> = { ...audit.coherence };
  const reasons: string[] = [];

  const citation = citationFailure(audit, cited);
  if (citation) {
    coherence.cited_code_exists = "fail";
    reasons.push(citation);
  }
  // a pass without the sentence it vouches for is not a pass.
  if (coherence.exposure_path === "pass" && !audit.exposure_path?.trim()) {
    coherence.exposure_path = "unknown";
  }
  for (const rule of Object.keys(COHERENCE_RULES) as CoherenceRule[]) {
    if (coherence[rule] === "fail" && !(rule === "cited_code_exists" && citation)) {
      reasons.push(`fails \`${rule}\`: ${COHERENCE_RULES[rule]}`);
    }
  }
  if (reasons.length > 0) return { verdict: "withhold", reasons };

  const hazard =
    Math.round(
      Math.min(10, (audit.impact + audit.likelihood) * EXPOSURE_MULTIPLIER[audit.exposure]) * 10,
    ) / 10;
  let severity = bandFor(hazard);
  // critical is reserved for what anyone can reach; the band alone would let an
  // internal-only finding with a high score through.
  if (severity === "critical" && audit.exposure !== "internet") severity = "high";

  const capsApplied: CapRule[] = [];
  const unknownCaps: CapRule[] = [];
  for (const rule of Object.keys(CALIBRATION_CAPS) as CapRule[]) {
    const outcome = audit.caps?.[rule];
    if (outcome === "applies") {
      capsApplied.push(rule);
      severity = lower(severity, CAP_CEILING[CALIBRATION_CAPS[rule].effect]);
    } else if (outcome !== "does_not_apply") {
      unknownCaps.push(rule);
    }
  }
  const unknownCoherence = (Object.keys(COHERENCE_RULES) as CoherenceRule[]).filter(
    (rule) => coherence[rule] === undefined || coherence[rule] === "unknown",
  );
  return { verdict: "post", severity, hazard, capsApplied, unknownCaps, unknownCoherence };
}

/** The three-level review marker for a severity (see the review rubric). */
function severityMarker(severity: Severity): "🚨" | "⚠️" | "ℹ️" {
  if (severity === "critical" || severity === "high") return "🚨";
  if (severity === "medium") return "⚠️";
  return "ℹ️";
}

const LEADING_MARKER = /^(\s*)(🚨|⚠️|⚠|ℹ️|ℹ)️?\s*/u;

/** The severity marker a comment body opens with, if any. */
export function leadingMarker(body: string): string | null {
  return LEADING_MARKER.exec(body)?.[2] ?? null;
}

/** Replace the body's leading severity marker with `marker`, or prefix it. */
export function withMarker(body: string, marker: string): string {
  const match = LEADING_MARKER.exec(body);
  if (match) return `${match[1]}${marker} ${body.slice(match[0].length)}`;
  return body ? `${marker} ${body}` : marker;
}

interface AuditableComment {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  body?: string;
  audit?: FindingAudit;
}

export interface WithheldFinding {
  path: string;
  line: number;
  reasons: string[];
}

interface CalibratedFinding {
  path: string;
  line: number;
  severity: Severity;
  hazard: number;
  /** the marker the reviewer wrote, when it differs from the computed one */
  claimed?: string;
  caps_applied: CapRule[];
  /** rules the reviewer left unknown — the severity may be too high */
  incomplete: string[];
}

export interface FindingAuditReport {
  withheld: WithheldFinding[];
  calibrated: CalibratedFinding[];
}

/**
 * Audit every comment that carries an `audit`: withhold the incoherent ones,
 * and put the computed severity marker at the front of the rest. Comments
 * without one pass through unchanged — the caller decides whether that is
 * acceptable (see `claimsBlockingSeverity`).
 */
export function auditComments<T extends AuditableComment>(
  comments: T[],
  read: (path: string) => string | null,
): { comments: T[]; report: FindingAuditReport } {
  const report: FindingAuditReport = { withheld: [], calibrated: [] };
  const kept: T[] = [];
  // several findings usually cite the same file — read each one once.
  const files = new Map<string, string | null>();
  const readOnce = (path: string): string | null => {
    if (!files.has(path)) files.set(path, read(path));
    return files.get(path) ?? null;
  };
  for (const comment of comments) {
    if (!comment.audit) {
      kept.push(comment);
      continue;
    }
    const side = comment.side ?? "RIGHT";
    const outcome = evaluateFindingAudit(comment.audit, {
      path: comment.path,
      line: comment.line,
      side,
      content: side === "RIGHT" ? readOnce(comment.path) : null,
    });
    if (outcome.verdict === "withhold") {
      report.withheld.push({ path: comment.path, line: comment.line, reasons: outcome.reasons });
      continue;
    }
    const marker = severityMarker(outcome.severity);
    const claimed = leadingMarker(comment.body ?? "");
    report.calibrated.push({
      path: comment.path,
      line: comment.line,
      severity: outcome.severity,
      hazard: outcome.hazard,
      ...(claimed && claimed.replace("️", "") !== marker.replace("️", "") ? { claimed } : {}),
      caps_applied: outcome.capsApplied,
      incomplete: [...outcome.unknownCoherence, ...outcome.unknownCaps],
    });
    kept.push({ ...comment, body: withMarker(comment.body ?? "", marker) });
  }
  return { comments: kept, report };
}

/** The report for the tool result; undefined when nothing was audited. */
export function auditReportOrUndefined(report: FindingAuditReport): FindingAuditReport | undefined {
  return report.withheld.length > 0 || report.calibrated.length > 0 ? report : undefined;
}

// same rationale as the duplicate-comments note: keep the body clear of
// GitHub's ~65KB limit so a pathological run cannot fail the whole submission.
const MAX_WITHHELD_FINDING_LINES = 50;

/** The collapsed audit-trail block appended to the review body. */
export function formatWithheldFindingsNote(withheld: WithheldFinding[]): string {
  const lines = withheld
    .slice(0, MAX_WITHHELD_FINDING_LINES)
    .map((w) => `- ${codeSpan(`${w.path}:${w.line}`)} — ${w.reasons.join("; ")}`);
  const remainder = withheld.length - lines.length;
  if (remainder > 0) lines.push(`- …and ${remainder} more not shown`);
  return (
    `\n\n<details>\n<summary>Withheld by the pre-post audit (${withheld.length})</summary>\n\n` +
    `${lines.join("\n")}\n\n</details>`
  );
}

/** True when a body claims a finding the verification pass must cover. */
export function claimsBlockingSeverity(body: string | undefined): boolean {
  const marker = leadingMarker(body ?? "");
  return marker === "🚨" || marker === "⚠️" || marker === "⚠";
}
