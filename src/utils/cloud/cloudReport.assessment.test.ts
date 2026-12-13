/**
 * The Assess banner against `derivePosture`, the posture the Cloud report
 * records: the two may disagree, the banner must never contradict it.
 */

import { describe, expect, it } from "vitest";
import { buildAssessment, renderAssessmentMarkdown } from "#app/mcp/assess";
import { buildCrosswalkReport } from "#app/mcp/crosswalk";
import type { Concern, Severity } from "#app/mcp/terraform/types";
import { buildVerificationSummary } from "#app/mcp/terraform/verification";
import { derivePosture } from "#app/utils/cloud/cloudReport";

/** build a scorecard with the verification summary the tool would attach. */
function assess(concerns: Concern[]) {
  const crosswalk = buildCrosswalkReport(
    concerns.map((c) => ({ id: c.id, rule_id: c.rule_id, evidence: c.evidence })),
  );
  return buildAssessment(concerns, crosswalk, buildVerificationSummary(concerns, []));
}

function concern(severity: Severity, partial: Partial<Concern> = {}): Concern {
  return {
    id: partial.id ?? "id1",
    source: partial.source ?? "trivy",
    rule_id: partial.rule_id ?? "trivy:AVD-AWS-0001",
    severity,
    category: partial.category ?? "security",
    evidence: partial.evidence ?? "something is wrong",
    location: partial.location ?? { file: "main.tf", line: 1 },
    remediation_hint: partial.remediation_hint ?? null,
  };
}

describe("renderAssessmentMarkdown", () => {
  // The banner and the Cloud answer two different questions about ONE scan, and
  // for a critical `not-code-verifiable` finding they answer them differently:
  // the histogram counts it, `derivePosture` (the shared contract function the
  // Cloud runs) does not. That is allowed — what is not allowed is the banner
  // announcing a VERDICT the Cloud contradicts, which is what it used to do.
  it("reports the count without claiming a posture derivePosture would contradict", () => {
    // an IAM least-privilege concern is a human decision → not-code-verifiable.
    const c = concern("critical", {
      rule_id: "checkov:CKV_AWS_1",
      evidence: "IAM policy uses a wildcard *",
    });
    const s = assess([c]);

    // the premise: one open critical, and it is NOT code-verifiable.
    expect(s.verification.counts.not_code_verifiable).toBe(1);
    expect(s.verification.counts.fail).toBe(0);
    // the two derivations legitimately disagree...
    expect(s.posture).toBe("action-required");
    expect(derivePosture([c])).toBe("clean");

    const md = renderAssessmentMarkdown(s);
    // ...so the banner states the count it actually measured,
    expect(md).toContain("**1 critical/high concern found**");
    // never a verdict word that would contradict the recorded `clean` posture,
    expect(md).not.toContain("Action required");
    expect(md).not.toMatch(/\*\*Advisory\*\*|\*\*Clean\*\*/);
    // and it says how to reconcile the two numbers, naming the section that does.
    expect(md).toContain("not a posture verdict");
    expect(md).toContain("not code-verifiable");
    expect(md).toContain("Verification coverage");
  });
});
