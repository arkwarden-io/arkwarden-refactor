import { describe, expect, it } from "vitest";
import type { AssessmentScorecard } from "#app/mcp/assess";
import type { CrosswalkReport } from "#app/mcp/crosswalk";
import {
  buildOscalAssessmentResults,
  OSCAL_VERSION,
} from "#app/mcp/terraform/oscal";

const AT = "2026-06-19T00:00:00.000Z";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const scorecard = {
  posture: "action-required",
} as unknown as AssessmentScorecard;

function crosswalk(entries: CrosswalkReport["entries"]): CrosswalkReport {
  return {
    version: "0.1.0",
    reviewed: "2026-06-01",
    entries,
    by_framework: {},
    unmapped_concern_ids: [],
  } as unknown as CrosswalkReport;
}

const oneEntry = crosswalk([
  {
    concern_id: "c1",
    rule_id: "checkov:CKV_AWS_18",
    themes: ["logging"],
    status: "fail",
    controls: [
      {
        framework: "cyber-essentials",
        control: "A2.2",
        title: "Secure configuration",
      },
    ],
  } as CrosswalkReport["entries"][number],
]);

function build(cw: CrosswalkReport) {
  return buildOscalAssessmentResults({
    scorecard,
    crosswalk: cw,
    subject: { scanned_dir: "/repo", repo: "acme/infra", commit: "deadbeef" },
    generatedAt: AT,
  });
}

describe("buildOscalAssessmentResults", () => {
  it("emits a strict OSCAL 1.1.2 Assessment Results shell", () => {
    const ar = build(oneEntry)["assessment-results"];
    expect(ar.metadata["oscal-version"]).toBe(OSCAL_VERSION);
    expect(ar.uuid).toMatch(UUID_RE);
    expect(ar["import-ap"].href).toBe(
      "urn:infraweaver:indicative-assessment-plan",
    );
    expect(ar.metadata.props).toContainEqual(
      expect.objectContaining({ name: "posture", value: "action-required" }),
    );
  });

  it("maps each open concern to a not-satisfied finding against its control", () => {
    const result = build(oneEntry)["assessment-results"].results[0];
    expect(result?.findings).toHaveLength(1);
    const f = result?.findings[0];
    expect(f?.target["target-id"]).toBe("A2.2");
    expect(f?.target.status.state).toBe("not-satisfied");
    expect(f?.target.status.reason).toBe("fail");
    expect(f?.props).toContainEqual(
      expect.objectContaining({ name: "verification-status", value: "fail" }),
    );
    // the finding references its observation
    expect(f?.["related-observations"]?.[0]?.["observation-uuid"]).toBe(
      result?.observations[0]?.uuid,
    );
    expect(result?.["reviewed-controls"]["control-selections"][0]).toEqual({
      "include-controls": [{ "control-id": "A2.2" }],
    });
  });

  it("is deterministic — same inputs + timestamp → byte-identical output", () => {
    expect(JSON.stringify(build(oneEntry))).toBe(
      JSON.stringify(build(oneEntry)),
    );
  });

  it("uses include-all when no controls were touched", () => {
    const result = build(crosswalk([]))["assessment-results"].results[0];
    expect(result?.findings).toHaveLength(0);
    expect(result?.["reviewed-controls"]["control-selections"][0]).toEqual({
      "include-all": {},
    });
  });

  it("never emits a satisfied finding (honesty: no manufactured pass)", () => {
    const states = build(oneEntry)[
      "assessment-results"
    ].results[0]?.findings.map((f) => f.target.status.state);
    expect(states).not.toContain("satisfied");
  });
});
