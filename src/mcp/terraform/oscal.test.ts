import { describe, expect, it } from "vitest";
import { PRODUCT_NAME } from "#app/brand";
import type { AssessmentScorecard } from "#app/mcp/assess";
import type { CrosswalkReport } from "#app/mcp/crosswalk";
import {
  buildOscalAssessmentResults,
  deterministicUuid,
  OSCAL_VERSION,
} from "#app/mcp/terraform/oscal";
import packageJson from "#package.json" with { type: "json" };

const AT = "2026-06-19T00:00:00.000Z";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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

type Subject = Parameters<typeof buildOscalAssessmentResults>[0]["subject"];

const SUBJECT: Subject = { scanned_dir: "/repo", repo: "acme/infra", commit: "deadbeef" };

function build(cw: CrosswalkReport) {
  return buildOscalAssessmentResults({
    scorecard,
    crosswalk: cw,
    subject: SUBJECT,
    generatedAt: AT,
  });
}

/** the OSCAL prop namespace a consumer keys the Infraweaver-specific props off. */
const NS = "https://infraweaver.io/ns/oscal";

/**
 * The honesty caveat, verbatim. It is the whole point of the "indicative"
 * framing — quietly softening or dropping it would turn a crosswalk-derived
 * document into something a reader could mistake for a formal assessment — so
 * it is pinned as text rather than as a shape.
 */
const INDICATIVE_REMARK =
  "Indicative, crosswalk-derived assessment from a deterministic starter rule-pack — " +
  "NOT a formal OSCAL assessment against an authored assessment plan. Statuses are " +
  "code-verified only; absence of a finding is not proof of compliance.";

describe("buildOscalAssessmentResults", () => {
  it("emits a strict OSCAL 1.1.2 Assessment Results shell", () => {
    const ar = build(oneEntry)["assessment-results"];
    expect(ar.metadata["oscal-version"]).toBe(OSCAL_VERSION);
    expect(ar.uuid).toMatch(UUID_RE);
    expect(ar["import-ap"].href).toBe("urn:infraweaver:indicative-assessment-plan");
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
    expect(JSON.stringify(build(oneEntry))).toBe(JSON.stringify(build(oneEntry)));
  });

  it("uses include-all when no controls were touched", () => {
    const result = build(crosswalk([]))["assessment-results"].results[0];
    expect(result?.findings).toHaveLength(0);
    expect(result?.["reviewed-controls"]["control-selections"][0]).toEqual({
      "include-all": {},
    });
  });

  it("never emits a satisfied finding (honesty: no manufactured pass)", () => {
    const states = build(oneEntry)["assessment-results"].results[0]?.findings.map(
      (f) => f.target.status.state,
    );
    expect(states).not.toContain("satisfied");
  });
});

/**
 * The ids are the document's join keys — a finding points at its observation by
 * uuid, and two runs over the same inputs must produce the same bytes for a diff
 * to mean anything. Pinning concrete values (rather than only the v5 shape) is
 * what makes the id scheme a contract instead of an implementation detail.
 */
describe("deterministicUuid", () => {
  it("maps a seed to one fixed v5-shaped id", () => {
    expect(deterministicUuid("infraweaver")).toBe("e813879d-6186-5497-bdb6-65b88bfc7a99");
    expect(deterministicUuid("")).toBe("e3b0c442-98fc-5c14-9afb-f4c8996fb924");
  });

  it("matches the shape the OSCAL/CycloneDX consumers expect", () => {
    expect(deterministicUuid("infraweaver")).toMatch(UUID_RE);
    expect(deterministicUuid("")).toMatch(UUID_RE);
  });
});

describe("buildOscalAssessmentResults — subject identification", () => {
  const titleFor = (subject: Subject) =>
    buildOscalAssessmentResults({ scorecard, crosswalk: oneEntry, subject, generatedAt: AT })[
      "assessment-results"
    ].metadata.title;

  it("names repo@ref when the ref is known", () => {
    expect(titleFor({ scanned_dir: "/repo", repo: "acme/infra", ref: "main" })).toBe(
      `${PRODUCT_NAME} indicative compliance assessment — acme/infra@main`,
    );
  });

  it("names the repo alone when there is no ref", () => {
    expect(titleFor({ scanned_dir: "/repo", repo: "acme/infra" })).toBe(
      `${PRODUCT_NAME} indicative compliance assessment — acme/infra`,
    );
  });

  it("falls back to the scanned directory when there is no repo", () => {
    expect(titleFor({ scanned_dir: "/work/tf" })).toBe(
      `${PRODUCT_NAME} indicative compliance assessment — /work/tf`,
    );
  });
});

describe("buildOscalAssessmentResults — id seeding", () => {
  const uuidFor = (subject: Subject) =>
    buildOscalAssessmentResults({ scorecard, crosswalk: oneEntry, subject, generatedAt: AT })[
      "assessment-results"
    ].uuid;

  it("pins the document id to the commit + generation timestamp", () => {
    expect(uuidFor(SUBJECT)).toBe("2744016b-2383-59a6-90c2-a75721fd90c2");
  });

  it("re-identifies the document when only the commit changes", () => {
    const a = uuidFor({ scanned_dir: "/repo", repo: "acme/infra", commit: "aaaaaaa" });
    const b = uuidFor({ scanned_dir: "/repo", repo: "acme/infra", commit: "bbbbbbb" });
    expect(a).not.toBe(b);
  });

  it("falls back to the scanned directory when there is no commit", () => {
    const a = uuidFor({ scanned_dir: "/one" });
    const b = uuidFor({ scanned_dir: "/two" });
    expect(a).not.toBe(b);
  });
});

describe("buildOscalAssessmentResults — document fields a GRC importer reads", () => {
  it("stamps the metadata block", () => {
    const ar = build(oneEntry)["assessment-results"];
    expect(ar.metadata).toEqual({
      title: `${PRODUCT_NAME} indicative compliance assessment — acme/infra`,
      "last-modified": AT,
      version: packageJson.version,
      "oscal-version": "1.1.2",
      props: [
        { name: "marking", value: "indicative", ns: NS },
        { name: "posture", value: "action-required", ns: NS },
      ],
      remarks: INDICATIVE_REMARK,
    });
  });

  it("lets the caller override the document version", () => {
    const ar = buildOscalAssessmentResults({
      scorecard,
      crosswalk: oneEntry,
      subject: SUBJECT,
      generatedAt: AT,
      version: "9.9.9",
    })["assessment-results"];
    expect(ar.metadata.version).toBe("9.9.9");
  });

  it("explains the indicative basis wherever OSCAL demands a formal reference", () => {
    const ar = build(oneEntry)["assessment-results"];
    expect(ar["import-ap"]).toEqual({
      href: "urn:infraweaver:indicative-assessment-plan",
      remarks: INDICATIVE_REMARK,
    });
    expect(ar.results[0]?.title).toBe("Indicative assessment result");
    expect(ar.results[0]?.description).toBe(INDICATIVE_REMARK);
    expect(ar.results[0]?.start).toBe(AT);
  });

  it("describes each concern as a TEST-method observation collected at generation time", () => {
    const result = build(oneEntry)["assessment-results"].results[0];
    expect(result?.observations).toEqual([
      {
        uuid: expect.stringMatching(UUID_RE),
        title: "checkov:CKV_AWS_18 (c1)",
        description: "Scanner finding checkov:CKV_AWS_18 mapped via the indicative crosswalk.",
        methods: ["TEST"],
        collected: AT,
      },
    ]);
  });

  it("describes the finding against the control objective, framework prop included", () => {
    const result = build(oneEntry)["assessment-results"].results[0];
    expect(result?.findings).toEqual([
      {
        uuid: expect.stringMatching(UUID_RE),
        title: "A2.2 — Secure configuration",
        description:
          'checkov:CKV_AWS_18 indicates control "Secure configuration" (cyber-essentials) is not satisfied.',
        target: {
          type: "objective-id",
          "target-id": "A2.2",
          status: { state: "not-satisfied", reason: "fail" },
        },
        "related-observations": [{ "observation-uuid": result?.observations[0]?.uuid }],
        props: [
          { name: "verification-status", value: "fail", ns: NS },
          { name: "framework", value: "cyber-essentials", ns: NS },
        ],
      },
    ]);
  });

  it("lists the reviewed controls in sorted order, not the order they were touched", () => {
    const twoControls = crosswalk([
      {
        concern_id: "c1",
        rule_id: "checkov:CKV_AWS_18",
        themes: ["logging"],
        status: "fail",
        controls: [
          { framework: "cyber-essentials", control: "B1.1", title: "Boundary firewalls" },
          { framework: "cyber-essentials", control: "A2.2", title: "Secure configuration" },
        ],
      } as CrosswalkReport["entries"][number],
    ]);
    expect(
      build(twoControls)["assessment-results"].results[0]?.["reviewed-controls"][
        "control-selections"
      ][0],
    ).toEqual({
      "include-controls": [{ "control-id": "A2.2" }, { "control-id": "B1.1" }],
    });
  });
});
