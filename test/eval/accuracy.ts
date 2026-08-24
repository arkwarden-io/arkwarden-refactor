/**
 * Detection ACCURACY against declared ground truth — the half a baseline diff
 * can never do.
 *
 * `harness.ts` answers "did this change move the findings?" by diffing against
 * a captured baseline. That is drift, and drift is measured against *what the
 * scanners said*, so a rule that has been wrong since the day it was captured
 * is baseline-clean forever. Precision and recall need a second, independent
 * input: a hand-authored statement of what is ACTUALLY wrong in the fixture
 * (`expected.json` beside it). This module scores one against the other.
 *
 * **The unit is the canonical class, not the rule id.** Ground truth says "this
 * bucket is unencrypted", not "trivy AVD-AWS-0088 fires" — otherwise the score
 * would measure which scanner happened to be installed rather than whether the
 * defect was found, and every scanner-version rename would read as a
 * regression. `canonicalClassOf` is the same mapping the product ships.
 *
 * **Coverage is subtracted, never scored.** A declared defect whose only
 * covering scanner did not run is UNCOVERED: excluded from both numerator and
 * denominator and reported separately. Counting it as a miss would make recall
 * a property of the host's toolchain; counting it as a pass would be a lie.
 * This is why the numbers are only publishable from a full-toolchain host — the
 * report says so in `coverage_complete`, and a caller that publishes anyway is
 * publishing a number the artefact itself declares incomplete.
 *
 * Nothing here decides whether to PUBLISH. It produces the measurement; whether
 * accuracy numbers go public or the eval stays trend-only is an owner call
 * (ROADMAP #4b).
 */

import { canonicalClassOf } from "#app/mcp/terraform/taxonomy";
import { SEVERITY_RANK, type Severity } from "#app/mcp/terraform/types";
import type { EvalCapture, EvalFinding } from "./harness.ts";

/** One hand-authored defect: what is really wrong, in the product's own vocabulary. */
export interface DeclaredDefect {
  /** canonical taxonomy class id (must exist in `CANONICAL_CLASSES`). */
  class: string;
  file: string;
  /** the resource address, for a human reading the fixture. Not matched on —
   *  a Concern carries file+line only, never an address. */
  resource?: string;
  /** the weakest severity a correct detection may carry. A real critical
   *  reported as `info` is a detection that would not gate anything. */
  min_severity?: Severity;
  why?: string;
  /** cross-scanner dedup claim: how many findings this ONE defect may produce.
   *  Only asserted when ≥2 scanners covering the class actually ran. */
  max_findings_per_defect?: number;
}

export interface GroundTruth {
  target: string;
  defects: DeclaredDefect[];
}

export interface DefectOutcome {
  defect: DeclaredDefect;
  /** findings that mapped to this defect's class + file. */
  findings: EvalFinding[];
  /** `detected` — at least one finding, at or above `min_severity`.
   *  `missed` — a covering scanner ran and found nothing (a real miss).
   *  `uncovered` — no scanner that can see this class ran; not scored. */
  status: "detected" | "missed" | "uncovered";
  /** set when the class was found but every finding was below `min_severity` —
   *  detected-but-under-graded, which is a miss for gating purposes. */
  undergraded?: boolean;
  /** set when `max_findings_per_defect` was asserted and exceeded. */
  dedup_violation?: boolean;
}

export interface AccuracyReport {
  target: string;
  /** scanners that ran in this capture. */
  ran: string[];
  /** true when every declared defect had a covering scanner. Precision/recall
   *  are only publishable when this is true — say so wherever they are shown. */
  coverage_complete: boolean;
  scored: {
    /** declared defects a covering scanner ran for. */
    total: number;
    detected: number;
    missed: number;
  };
  uncovered: DefectOutcome[];
  /** detections that matched no declared defect — the precision denominator's
   *  other half. Split so a reader can tell a genuine false positive from a
   *  finding outside the ground truth's vocabulary. */
  false_positives: EvalFinding[];
  /** findings whose rule maps to no canonical class at all. NOT counted as
   *  false positives: the taxonomy is incomplete by design (16 classes), so an
   *  unmapped finding is un-judgeable, not wrong. */
  unclassified: EvalFinding[];
  /** dedup claims that failed — one defect reported N times. */
  dedup_violations: DefectOutcome[];
  outcomes: DefectOutcome[];
  /** detected / (detected + missed). Null when nothing was scoreable. */
  recall: number | null;
  /** true positives / (true positives + false positives). Null when nothing
   *  classifiable was reported. */
  precision: number | null;
}

/** Which scanners can, in principle, report this class. Ground truth declares
 *  the defect; this decides whether the run could have seen it. Deliberately
 *  coarse: the security classes are trivy/checkov territory, and treating a
 *  tflint-only run as covering them is what would fake a recall number. */
const SECURITY_SCANNERS = ["trivy", "checkov"] as const;

function coveringScannersRan(ran: readonly string[]): string[] {
  return SECURITY_SCANNERS.filter((s) => ran.includes(s));
}

/** `${class}|${file}` — the join key between a declared defect and a finding. */
function defectKey(cls: string, file: string): string {
  return `${cls}|${file.replace(/\\/g, "/")}`;
}

/**
 * Score one capture against its ground truth. Pure: no I/O, no scanners — the
 * capture is the input, so the maths is testable without a toolchain.
 */
export function scoreAccuracy(truth: GroundTruth, capture: EvalCapture): AccuracyReport {
  const covering = coveringScannersRan(capture.ran);
  const classified = new Map<string, EvalFinding[]>();
  const unclassified: EvalFinding[] = [];

  for (const f of capture.findings) {
    // `canonicalClassOf` takes a Concern; an EvalFinding carries the two fields
    // it actually reads (source + rule_id).
    const cls = canonicalClassOf({ source: f.source, rule_id: f.rule_id } as never);
    if (!cls) {
      unclassified.push(f);
      continue;
    }
    const key = defectKey(cls, f.file);
    const bucket = classified.get(key);
    if (bucket) bucket.push(f);
    else classified.set(key, [f]);
  }

  const outcomes: DefectOutcome[] = [];
  const claimedKeys = new Set<string>();

  for (const defect of truth.defects) {
    const key = defectKey(defect.class, defect.file);
    const findings = classified.get(key) ?? [];
    claimedKeys.add(key);

    if (covering.length === 0) {
      outcomes.push({ defect, findings, status: "uncovered" });
      continue;
    }

    if (findings.length === 0) {
      outcomes.push({ defect, findings, status: "missed" });
      continue;
    }

    // A detection that under-grades a critical defect would not gate a
    // pipeline, so it is not a detection for our purposes.
    const floor = defect.min_severity;
    const undergraded =
      floor !== undefined &&
      !findings.some((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[floor]);

    // The dedup claim is only meaningful when ≥2 covering scanners ran —
    // otherwise "1 finding" is arithmetic, not evidence.
    const dedupViolation =
      defect.max_findings_per_defect !== undefined &&
      covering.length >= 2 &&
      findings.length > defect.max_findings_per_defect;

    outcomes.push({
      defect,
      findings,
      status: undergraded ? "missed" : "detected",
      ...(undergraded ? { undergraded: true } : {}),
      ...(dedupViolation ? { dedup_violation: true } : {}),
    });
  }

  // Anything classified that no declared defect claimed. Only counted when a
  // covering scanner ran — with none, there is nothing to be wrong about.
  const falsePositives: EvalFinding[] =
    covering.length === 0
      ? []
      : [...classified.entries()]
          .filter(([key]) => !claimedKeys.has(key))
          .flatMap(([, findings]) => findings);

  const scoredOutcomes = outcomes.filter((o) => o.status !== "uncovered");
  const detected = scoredOutcomes.filter((o) => o.status === "detected").length;
  const missed = scoredOutcomes.filter((o) => o.status === "missed").length;
  const truePositiveFindings = scoredOutcomes
    .filter((o) => o.status === "detected")
    .reduce((n, o) => n + o.findings.length, 0);

  const recallDenominator = detected + missed;
  const precisionDenominator = truePositiveFindings + falsePositives.length;

  return {
    target: truth.target,
    ran: [...capture.ran].sort(),
    coverage_complete: outcomes.every((o) => o.status !== "uncovered"),
    scored: { total: scoredOutcomes.length, detected, missed },
    uncovered: outcomes.filter((o) => o.status === "uncovered"),
    false_positives: falsePositives,
    unclassified,
    dedup_violations: outcomes.filter((o) => o.dedup_violation === true),
    outcomes,
    recall: recallDenominator === 0 ? null : detected / recallDenominator,
    precision: precisionDenominator === 0 ? null : truePositiveFindings / precisionDenominator,
  };
}

/** Percent with one decimal, or `n/a` — so a null never renders as "0.0%". */
export function formatRate(rate: number | null): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
}
