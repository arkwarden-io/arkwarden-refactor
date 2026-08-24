import { describe, expect, it } from "vitest";
import { type GroundTruth, formatRate, scoreAccuracy } from "./accuracy.ts";
import type { EvalCapture, EvalFinding } from "./harness.ts";

/**
 * These pin the MEASUREMENT, not the detector — which is the point: the scoring
 * rules decide what a published accuracy number would mean, and they must hold
 * on a machine with no scanners installed at all.
 */

function finding(over: Partial<EvalFinding> = {}): EvalFinding {
  return {
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    file: "main.tf",
    line: 10,
    severity: "high",
    evidence: "bucket is not encrypted",
    id: "aaaaaaaaaaaa",
    ...over,
  };
}

function capture(findings: EvalFinding[], ran: string[] = ["trivy", "checkov"]): EvalCapture {
  return { findings, ran, skipped: [], runtimeMs: 1 };
}

const truth: GroundTruth = {
  target: "fixtures/x",
  defects: [
    { class: "aws-s3-encryption", file: "main.tf", min_severity: "high" },
    { class: "aws-sg-unrestricted-ingress", file: "main.tf", min_severity: "high" },
  ],
};

describe("scoreAccuracy — recall", () => {
  it("scores a detected defect against its declared class, not its rule id", () => {
    // checkov's id for the same defect — a different rule, the same truth.
    const r = scoreAccuracy(
      truth,
      capture([finding({ source: "checkov", rule_id: "checkov:CKV_AWS_19" })]),
    );

    expect(r.scored.detected).toBe(1);
    expect(r.scored.missed).toBe(1); // the security-group defect
    expect(r.recall).toBe(0.5);
  });

  it("counts an under-graded detection as a miss", () => {
    // Found, but reported `low` when the ground truth says `high`: it would gate
    // nothing, so calling it a detection would overstate the engine.
    const r = scoreAccuracy(
      {
        target: "t",
        defects: [{ class: "aws-s3-encryption", file: "main.tf", min_severity: "high" }],
      },
      capture([finding({ severity: "low" })]),
    );

    expect(r.scored.detected).toBe(0);
    expect(r.outcomes[0]?.undergraded).toBe(true);
    expect(r.recall).toBe(0);
  });

  it("accepts a detection ABOVE the declared floor", () => {
    const r = scoreAccuracy(
      {
        target: "t",
        defects: [{ class: "aws-s3-encryption", file: "main.tf", min_severity: "medium" }],
      },
      capture([finding({ severity: "critical" })]),
    );
    expect(r.scored.detected).toBe(1);
  });
});

describe("scoreAccuracy — coverage is subtracted, never scored", () => {
  it("marks defects uncovered when no security scanner ran, and scores nothing", () => {
    // The exact state of the shipped baseline: tflint only. Scoring this as
    // 0% recall would blame the engine for the host's missing toolchain.
    const r = scoreAccuracy(truth, capture([], ["tflint", "terraform-fmt"]));

    expect(r.coverage_complete).toBe(false);
    expect(r.uncovered).toHaveLength(2);
    expect(r.scored.total).toBe(0);
    expect(r.recall).toBeNull();
    expect(r.precision).toBeNull();
  });

  it("reports coverage_complete only when every declared defect could be seen", () => {
    const full = scoreAccuracy(
      { target: "t", defects: [{ class: "aws-s3-encryption", file: "main.tf" }] },
      capture([finding()]),
    );
    expect(full.coverage_complete).toBe(true);
  });

  it("never lets a missing scanner produce a false positive either", () => {
    const r = scoreAccuracy(truth, capture([finding()], ["tflint"]));
    expect(r.false_positives).toHaveLength(0);
  });
});

describe("scoreAccuracy — precision", () => {
  it("counts a classified finding no declared defect claimed as a false positive", () => {
    const r = scoreAccuracy(
      { target: "t", defects: [{ class: "aws-s3-encryption", file: "main.tf" }] },
      capture([
        finding(),
        // a real detection of something the fixture does not contain
        finding({ rule_id: "trivy:AVD-AWS-0107", id: "bbbbbbbbbbbb" }),
      ]),
    );

    expect(r.false_positives).toHaveLength(1);
    expect(r.precision).toBe(0.5);
  });

  it("treats a finding outside the taxonomy as unclassified, NOT as a false positive", () => {
    // The table is 16 classes by design; an unmapped rule is un-judgeable, and
    // calling it wrong would punish the engine for the table's known gaps.
    const r = scoreAccuracy(
      { target: "t", defects: [{ class: "aws-s3-encryption", file: "main.tf" }] },
      capture([
        finding(),
        finding({ rule_id: "tflint:terraform_unused_declarations", source: "tflint" }),
      ]),
    );

    expect(r.unclassified).toHaveLength(1);
    expect(r.false_positives).toHaveLength(0);
    expect(r.precision).toBe(1);
  });
});

describe("scoreAccuracy — cross-scanner dedup", () => {
  const dedupTruth: GroundTruth = {
    target: "fixtures/terraform-dedup",
    defects: [{ class: "aws-s3-encryption", file: "main.tf", max_findings_per_defect: 1 }],
  };

  it("flags one defect reported by two scanners as a dedup violation", () => {
    const r = scoreAccuracy(
      dedupTruth,
      capture([
        finding({ source: "trivy", rule_id: "trivy:AVD-AWS-0088", id: "1" }),
        finding({ source: "checkov", rule_id: "checkov:CKV_AWS_19", id: "2" }),
      ]),
    );

    expect(r.dedup_violations).toHaveLength(1);
    // still a detection — dedup is a separate claim from finding the defect
    expect(r.scored.detected).toBe(1);
  });

  it("does not assert dedup when only ONE covering scanner ran", () => {
    // With one scanner, "1 finding" is arithmetic rather than evidence of
    // collapsing — asserting it would pass vacuously and read as proof.
    const r = scoreAccuracy(dedupTruth, capture([finding()], ["trivy"]));
    expect(r.dedup_violations).toHaveLength(0);
  });
});

describe("formatRate", () => {
  it("renders a null rate as n/a rather than 0%", () => {
    // The difference between "we measured zero" and "we could not measure" is
    // the whole honesty argument for this harness.
    expect(formatRate(null)).toBe("n/a");
    expect(formatRate(0)).toBe("0.0%");
    expect(formatRate(1)).toBe("100.0%");
    expect(formatRate(0.8333)).toBe("83.3%");
  });
});
