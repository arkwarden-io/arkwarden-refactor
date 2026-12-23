import { reportWireContract } from "@arkwarden/report-contract/contract";
import { REVIEW_GATE_VERDICTS } from "@arkwarden/report-contract/enums";
import { describe, expect, it, vi } from "vitest";
import { emittableControlIds } from "#app/mcp/crosswalk";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import type { StandardsReport } from "#app/mcp/terraform/standardsReport";
import type { Concern } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import {
  buildBranchGateBlock,
  buildReportBody,
  buildReviewBlock,
  buildReviewReportBody,
  derivePosture,
} from "#app/utils/cloud/cloudReport";

/**
 * Report wire contract — the ENGINE side.
 *
 * The enum sets, field names and caps that this module and the Cloud's
 * `reportSchema` (arkwarden-cloud `src/domain/wire/schemas.ts`) must agree on are
 * `@arkwarden/report-contract`. Both repos build from it, so the seam is no
 * longer two declarations held together by a fixture — and
 * `contracts/report-wire.json` is gone from both, because a committed copy beside
 * the package that generates it is exactly the second source of truth the fixture
 * existed to prevent.
 *
 * What this file still tests is everything the shared declaration cannot state:
 * that `buildReportBody` emits no key outside `WIRE_FIELDS`, that it truncates to
 * the shared caps, that the control ids this engine can actually emit are the ones
 * the contract lists, and that `derivePosture` agrees with the Cloud's copy of the
 * same predicate.
 *
 * The failure this closes is not subtle. The engine POSTs a full snapshot; a value
 * the Cloud's enum does not carry fails the run insert, and it fails it for every
 * customer at once, discovered in production rather than in CI. A field RENAMED on
 * one side is quieter and worse: the value simply stops arriving, and the
 * dashboard shows a blank column that reads as "nothing to report".
 */

type ReportWireContract = {
  version: number;
  enums: Record<string, string[]>;
  control_ids: string[];
  fields: Record<string, string[]>;
  limits: Record<string, number | string>;
};

// The package IS the contract — no file to read, nothing to keep in step.
const contract = reportWireContract() as unknown as ReportWireContract;

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

vi.mock("@actions/core", () => ({
  getIDToken: vi.fn(async () => {
    throw new Error("no id-token permission");
  }),
}));

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "abc123def456",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 12 },
    remediation_hint: "Add server_side_encryption_configuration",
    ...overrides,
  };
}

function toolState(
  partial: Partial<ToolState> &
    Partial<Pick<ScanSession, "lastScanConcerns" | "cloudFindings">> = {},
): ToolState {
  const { lastScanConcerns, cloudFindings, ...rest } = partial;
  return {
    ...rest,
    scanSession: { lastScanConcerns, cloudFindings },
  } as unknown as ToolState;
}

/** Live-cloud findings of every kind the report adds: a concern's refs, a finding on a resource no
 *  Terraform manages, and a passing check. */
const CLOUD: NonNullable<ScanSession["cloudFindings"]> = {
  refs: new Map([
    [
      "abc123def456",
      {
        uid: "prowler-aws-s3-1",
        resource_uid: "arn:aws:s3:::acme-logs",
        import_outcome: "imported" as const,
      },
    ],
  ]),
  unmanaged: [
    {
      rule: "aws-s3_bucket_public_access",
      severity: "high",
      title: "Bucket is public",
      uid: "prowler-aws-s3-2",
      resource_uid: "arn:aws:s3:::unmanaged",
      import_outcome: "import_available",
    },
  ],
  passes: [
    {
      uid: "prowler-aws-s3-3",
      check: "s3_bucket_versioning",
      provider: "aws",
      resource_uid: "arn:aws:s3:::acme-logs",
    },
  ],
};

describe("report wire contract — engine side", () => {
  it("reads a contract with enums, fields and limits (an empty fixture would pass everything)", () => {
    expect(contract.version).toBe(1);
    expect(Object.keys(contract.enums).length).toBeGreaterThanOrEqual(8);
    expect(Object.keys(contract.fields).length).toBeGreaterThanOrEqual(7);
    expect(Object.keys(contract.limits).length).toBeGreaterThanOrEqual(8);
  });

  // There used to be three tests here comparing CLOUD_RUN_MODES / CLOUD_POSTURES /
  // REFACTOR_VERDICTS against the fixture. They are gone rather than retargeted:
  // those names are now re-exports OF the contract, so the assertions would read
  // as drift guards while being incapable of failing — which is worse than no
  // test, because it makes the seam look watched. What can still drift is the
  // BEHAVIOUR below: which values this engine actually emits, and whether it
  // truncates to the shared caps.

  it("every control id the engine can emit is in the contract", () => {
    // Equality, not containment, in BOTH directions. A new mapping that never
    // reached the contract is the drift this guards, but a contract entry no
    // theme can produce any more is worth failing on too: the Cloud carries a
    // control it will never receive evidence for, which is how a control comes
    // to read as "passing" on the strength of nothing at all.
    expect(
      emittableControlIds(),
      "the engine's emittable compliance[] control ids differ from @arkwarden/report-contract — " +
        "add the Cloud pack rows FIRST, then the package, then bump this engine.",
    ).toEqual(contract.control_ids);
  });

  it("the contract's control ids are sorted and unique (the Cloud test joins on this list)", () => {
    expect(contract.control_ids).toEqual([...new Set(contract.control_ids)].sort());
  });

  it("every emitted finding's compliance[] draws only on the contract's control ids", () => {
    // The list above is derived from the theme tables; this asserts the value that
    // actually goes on the wire comes from the same place, so a future code path
    // that bypasses packControlsForThemes cannot smuggle an unjoinable id through.
    const allowed = new Set(contract.control_ids);
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [
          concern({ severity: "critical", rule_id: "trivy:AVD-AWS-0088" }),
          concern({ severity: "low", rule_id: "checkov:CKV_AWS_18" }),
          concern({ severity: "medium", rule_id: "tflint:terraform_deprecated_syntax" }),
        ],
      }),
    );
    const emitted = body.findings.flatMap((f) => f.compliance);
    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted.filter((id) => !allowed.has(id))).toEqual([]);
  });

  it("sends the engine's real assessability rather than leaning on the Cloud default", () => {
    // The Cloud schema defaults this to "fail". Omitting it therefore did not mean
    // "unknown" — it meant every finding arrived claiming a code-verified
    // violation, including the ones this engine had just decided it could not
    // verify from code. A KMS key policy is the canonical case.
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [
          concern({ evidence: "S3 bucket is not encrypted" }),
          concern({ id: "kms1", evidence: "KMS key policy is too broad" }),
        ],
      }),
    );
    expect(body.findings.map((f) => f.assessability)).toEqual(["fail", "not-code-verifiable"]);
    for (const f of body.findings) {
      expect(contract.enums.assessability).toContain(f.assessability);
    }
  });

  it("posture ignores a concern the engine cannot code-verify, exactly as the Cloud does", () => {
    // The Cloud filters `assessability === "fail" && !suppressed`; this must match
    // it or one snapshot carries two postures. A critical-severity finding that is
    // only not-code-verifiable must NOT read as action-required — announcing that
    // would claim a proven violation the engine has just declined to assert.
    expect(
      derivePosture([concern({ severity: "critical", evidence: "KMS key policy is too broad" })]),
    ).toBe("clean");
    expect(
      derivePosture([concern({ severity: "critical", evidence: "S3 bucket is not encrypted" })]),
    ).toBe("action-required");
  });

  it("derivePosture only ever returns a posture the Cloud accepts", () => {
    const postures = new Set(contract.enums.posture);
    const cases: Concern[][] = [
      [],
      [concern({ severity: "critical" })],
      [concern({ severity: "high" })],
      [concern({ severity: "medium" })],
      [concern({ severity: "low" })],
      [concern({ severity: "info" })],
      // Everything suppressed reads as clean, not advisory.
      [concern({ severity: "critical", suppression: { reason: "r", source: "org" } as never })],
    ];
    for (const concerns of cases) {
      expect(postures.has(derivePosture(concerns))).toBe(true);
    }
  });
});

describe("report wire contract — emitted body", () => {
  /** A body carrying every optional branch the engine can emit, so the key
   *  comparison below sees the widest shape rather than the minimal one. */
  function widestBody() {
    vi.stubEnv("GITHUB_SHA", "deadbeef");
    vi.stubEnv("GITHUB_RUN_NUMBER", "42");
    vi.stubEnv("GITHUB_RUN_ID", "9999");
    vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
    vi.stubEnv("GITHUB_REF", "refs/pull/7/merge");
    return buildReportBody(
      toolState({
        lastScanConcerns: [
          concern(),
          concern({
            id: "suppressed01",
            suppression: {
              reason: "accepted risk",
              source: "org",
              expires: "2027-01-01",
            } as never,
          }),
        ],
        cloudFindings: CLOUD,
        selectedMode: "Remediate",
        remediationPrsOpened: 1,
        model: "anthropic/claude-opus-5-5",
        harness: "claude",
        modelSource: "managed",
      }),
    );
  }

  it("emits no top-level key the Cloud schema does not carry", () => {
    const allowed = new Set(contract.fields.report);
    for (const key of Object.keys(widestBody())) {
      expect(allowed.has(key), `report key "${key}" is not in the shared contract`).toBe(true);
    }
  });

  it("emits no run key the Cloud schema does not carry", () => {
    const allowed = new Set(contract.fields.run);
    for (const key of Object.keys(widestBody().run)) {
      expect(allowed.has(key), `report.run key "${key}" is not in the contract`).toBe(true);
    }
  });

  it("emits the model the run resolved, which the contract declares", () => {
    expect(contract.fields.run).toContain("model");
    expect(widestBody().run.model).toBe("anthropic/claude-opus-5-5");
  });

  it("declares the run dimensions the Action sends, and sends each of them", () => {
    vi.stubEnv("RUNNER_ENVIRONMENT", "github-hosted");
    vi.stubEnv("RUNNER_OS", "Linux");
    const run = widestBody().run;
    for (const key of [
      "action_version",
      "harness",
      "model_source",
      "model_provider",
      "runner_kind",
      "runner_os",
    ]) {
      expect(contract.fields.run, key).toContain(key);
      expect(run, key).toHaveProperty(key);
    }
  });

  it("declares run.providers, which the Action sends when a lock file names providers", () => {
    expect(contract.fields.run).toContain("providers");
    expect(contract.fields.provider).toEqual(["source", "version"]);
  });

  it("sends run dimensions the contract's enums and caps carry", () => {
    vi.stubEnv("RUNNER_ENVIRONMENT", "self-hosted");
    vi.stubEnv("RUNNER_OS", "x".repeat(100));
    const huge = buildReportBody(
      toolState({
        lastScanConcerns: [concern()],
        model: `${"p".repeat(200)}/model`,
        harness: "opencode",
        modelSource: "free_fallback",
      }),
    ).run;
    expect(contract.enums.model_source).toContain(huge.model_source);
    expect(contract.enums.runner_kind).toContain(huge.runner_kind);
    expect(huge.model_provider?.length).toBe(contract.limits.run_model_provider);
    expect(huge.runner_os?.length).toBe(contract.limits.run_runner_os);
    expect(huge.action_version?.length).toBeLessThanOrEqual(
      Number(contract.limits.run_action_version),
    );
  });

  it("caps the run model at the contract limit, in the full report and the review report", () => {
    const long = `anthropic/${"m".repeat(500)}`;
    const full = buildReportBody(toolState({ lastScanConcerns: [concern()], model: long }));
    expect(full.run.model?.length).toBe(contract.limits.run_model);
    const review = buildReviewReportBody(
      {
        gate: null,
        introduced: 0,
        resolved: 0,
        unchanged: 0,
        introduced_findings: [],
        comments_posted: 0,
        comments_withheld: 0,
        suggestions_proven: 0,
        suggestions_unproven: 0,
      } as unknown as Parameters<typeof buildReviewReportBody>[0],
      long,
    );
    expect(review.run.model?.length).toBe(contract.limits.run_model);
  });

  it("emits no finding key the Cloud schema does not carry", () => {
    const allowed = new Set(contract.fields.finding);
    for (const finding of widestBody().findings) {
      for (const key of Object.keys(finding)) {
        expect(allowed.has(key), `finding key "${key}" is not in the contract`).toBe(true);
      }
    }
  });

  it("sends the scanner's description, redacted and clipped, and no key when there is none", () => {
    const findingWith = (description?: string) =>
      buildReportBody(
        toolState({
          lastScanConcerns: [concern(description === undefined ? {} : { description })],
        }),
      ).findings[0];
    expect(findingWith("Anyone on the internet can read it.")?.description).toBe(
      "Anyone on the internet can read it.",
    );
    expect(findingWith("x".repeat(5000))?.description).toHaveLength(
      contract.limits.finding_description ?? 0,
    );
    expect(findingWith(`key AKIA${"Q".repeat(16)}`)?.description).not.toContain("AKIAQQQQ");
    expect(findingWith("  ")?.description).toBeUndefined();
    expect(findingWith()?.description).toBeUndefined();
  });

  /** the finding keys only a live-cloud finding carries, besides what a concern's finding has */
  const LIVE_CLOUD_KEYS = ["uid", "resource_uid", "import_outcome"] as const;

  it("emits every live-cloud key somewhere in the body, so the key check is not vacuous", () => {
    const emitted = new Set(widestBody().findings.flatMap((f) => Object.keys(f)));
    for (const key of LIVE_CLOUD_KEYS) {
      expect(contract.fields.finding, key).toContain(key);
      expect(emitted.has(key), key).toBe(true);
    }
    // a finding with no concern (an unmanaged resource, a passing check) is in the body too
    expect(widestBody().findings.some((f) => f.assessability === "pass")).toBe(true);
    expect(widestBody().findings.some((f) => f.import_outcome === "import_available")).toBe(true);
  });

  it("emits enum values the contract carries on every finding, live-cloud ones included", () => {
    const outcomes = contract.enums.import_outcome;
    for (const f of widestBody().findings) {
      expect(contract.enums.severity, f.concern_id).toContain(f.severity);
      expect(contract.enums.assessability, f.concern_id).toContain(f.assessability);
      expect(contract.enums.source ?? [f.source], f.concern_id).toContain(f.source);
      if (f.category !== undefined) expect(contract.enums.category).toContain(f.category);
      if (f.import_outcome !== undefined) expect(outcomes).toContain(f.import_outcome);
    }
  });

  it("emits a concern's scanner uid, resource and Import outcome beside its own fields", () => {
    const f = widestBody().findings.find((x) => x.concern_id === "abc123def456");
    expect(f).toMatchObject({
      uid: "prowler-aws-s3-1",
      resource_uid: "arn:aws:s3:::acme-logs",
      import_outcome: "imported",
    });
  });

  it("carries the review gate verdicts the report sends, `inconclusive` among them", () => {
    expect(contract.enums.review_gate).toEqual([...REVIEW_GATE_VERDICTS]);
    expect(REVIEW_GATE_VERDICTS).toContain("inconclusive");
  });

  it("emits a suppressed finding with the full suppression field set", () => {
    // The suppression fields only appear on the branch a suppressed concern takes,
    // so a body built from unsuppressed concerns alone would never exercise them
    // and the key check above would pass vacuously.
    const suppressed = widestBody().findings.find((f) => "suppressed" in f);
    expect(suppressed).toBeDefined();
    expect(Object.keys(suppressed ?? {})).toEqual(
      expect.arrayContaining([
        "suppressed",
        "suppression_reason",
        "suppression_source",
        "suppression_expires",
      ]),
    );
  });

  it("emits a status the Cloud's run_status enum carries", () => {
    expect(contract.enums.run_status).toContain(widestBody().run.status);
  });

  it("emits a mode the Cloud's run_mode enum carries", () => {
    expect(contract.enums.run_mode).toContain(widestBody().run.mode);
  });

  it("caps findings at the contract limit", () => {
    const many = Array.from({ length: 2500 }, (_, i) => concern({ id: `concern-${i}` }));
    const body = buildReportBody(toolState({ lastScanConcerns: many }));
    expect(body.findings.length).toBe(contract.limits.findings);
  });
});

describe("report wire contract — standards report", () => {
  const long = "x".repeat(5000);
  const ruleRow = {
    rule: "missing-required-version",
    title: long,
    band: "verified" as const,
    count: 3,
    first: { file: "main.tf", line: 1 },
  };
  const report: StandardsReport = {
    conventions: Array.from({ length: 150 }, (_, i) => ({
      id: `convention-${i}`,
      title: "t",
      verdict: "not-applicable" as const,
      adopted: 0,
      total: 0,
      evidence: long,
    })),
    violations: [ruleRow],
    convention_departures: [{ ...ruleRow, band: "advisory" as const }],
    conforming: [{ rule: "deprecated-arguments", title: "t" }],
    inconclusive: [{ rule: "schema-backed", title: "t", reason: long }],
    coverage_gap: long,
    summary: {
      violations: 1,
      convention_departures: 1,
      conforming: 1,
      inconclusive: 1,
      applicable_rules: 4,
      files_scanned: 2,
      complete: false,
      clean: false,
    },
  };
  const body = () =>
    buildReportBody({
      scanSession: { lastScanConcerns: [], standardsReport: report },
    } as unknown as ToolState).standards_report;

  it("is sent only when the standards report ran", () => {
    expect(buildReportBody(toolState({ lastScanConcerns: [] }))).not.toHaveProperty(
      "standards_report",
    );
    expect(body()).toBeDefined();
  });

  it("emits exactly the contract's keys in every standards group", () => {
    const sent = body();
    if (!sent) throw new Error("standards_report missing");
    const groups: [string, object][] = [
      ["standards_report", sent],
      ["standards_summary", sent.summary],
      ["standards_convention", sent.conventions[0] ?? {}],
      ["standards_rule", sent.violations[0] ?? {}],
      ["standards_location", sent.violations[0]?.first ?? {}],
      ["standards_conforming", sent.conforming[0] ?? {}],
      ["standards_inconclusive", sent.inconclusive[0] ?? {}],
    ];
    for (const [group, value] of groups) {
      expect(Object.keys(value).sort(), group).toEqual([...(contract.fields[group] ?? [])].sort());
    }
  });

  it("sends only verdicts and bands the contract's enums carry", () => {
    const sent = body();
    expect(contract.enums.convention_verdict).toContain(sent?.conventions[0]?.verdict);
    for (const row of [...(sent?.violations ?? []), ...(sent?.convention_departures ?? [])]) {
      expect(contract.enums.standards_band).toContain(row.band);
    }
  });

  it("caps rows and text at the contract limits", () => {
    const sent = body();
    const rows = Number(contract.limits.standards_rows);
    const text = Number(contract.limits.standards_text);
    expect(sent?.conventions).toHaveLength(rows);
    expect(sent?.conventions[0]?.evidence.length).toBeLessThanOrEqual(text);
    expect(sent?.violations[0]?.title.length).toBeLessThanOrEqual(text);
    expect(sent?.inconclusive[0]?.reason.length).toBeLessThanOrEqual(text);
    expect(sent?.coverage_gap?.length).toBeLessThanOrEqual(text);
  });
});

describe("report wire contract — review block", () => {
  it("emits only keys the contract declares for a review report", () => {
    const state = {
      reviewOutcome: {
        commentsPosted: 1,
        commentsWithheld: 0,
        suggestionsProven: 0,
        suggestionsUnproven: 1,
        reviewUrl: "https://github.com/a/b/pull/1#r",
      },
      scanSession: {
        gateVerdict: "pass",
        gateDelta: {
          baseSha: "b".repeat(40),
          headSha: "h".repeat(40),
          introduced: [{ concern: concern(), address: "aws_s3_bucket.b" }],
          resolved: [],
          unchanged: [],
        },
      },
    } as unknown as ToolState;
    const block = buildReviewBlock(state);
    if (!block) throw new Error("no review block");
    const body = buildReviewReportBody(block);
    expect(contract.enums.run_mode).toContain(body.run.mode);
    expect(Object.keys(body.run).filter((k) => !contract.fields.run?.includes(k))).toEqual([]);
    expect(Object.keys(block).filter((k) => !contract.fields.review?.includes(k))).toEqual([]);
    for (const f of block.introduced_findings) {
      expect(Object.keys(f).filter((k) => !contract.fields.review_finding?.includes(k))).toEqual(
        [],
      );
    }
    expect(contract.enums.review_gate).toContain(block.gate);
  });

  it("emits only keys the contract declares for the block of a run on a branch", () => {
    vi.stubEnv("GITHUB_SHA", "c".repeat(40));
    const found = concern({ id: "x" });
    const state = {
      scanSession: { gateConcerns: [found], gateNewConcerns: [found], gateVerdict: "fail" },
    } as unknown as ToolState;
    const block = buildBranchGateBlock(state);
    if (!block) throw new Error("no branch gate block");
    expect(Object.keys(block).filter((k) => !contract.fields.review?.includes(k))).toEqual([]);
    for (const f of block.introduced_findings) {
      expect(Object.keys(f).filter((k) => !contract.fields.review_finding?.includes(k))).toEqual(
        [],
      );
    }
    expect(contract.enums.review_gate).toContain(block.gate);
    vi.unstubAllEnvs();
  });
});
