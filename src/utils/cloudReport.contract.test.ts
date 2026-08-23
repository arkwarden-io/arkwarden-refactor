import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { emittableControlIds } from "#app/mcp/crosswalk";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import type { Concern } from "#app/mcp/terraform/types";
import type { ToolState } from "#app/toolState";
import {
  buildReportBody,
  CLOUD_POSTURES,
  CLOUD_RUN_MODES,
  derivePosture,
  REFACTOR_VERDICTS,
} from "#app/utils/cloudReport";

/**
 * Report wire contract — the ENGINE side.
 *
 * `contracts/report-wire.json` pins the enum sets, field names and caps that this
 * module and the Cloud's `reportSchema` (infraweaver-ui `src/features/api/
 * schemas.ts`) must agree on. Until this fixture existed the seam was held
 * together by a "change one, change both" line in two CLAUDE.md files and nothing
 * else — the Cloud's own note read "No automated cross-check; keep the enums
 * aligned by hand."
 *
 * The failure this closes is not subtle. The engine POSTs a full snapshot; a value
 * the Cloud's enum does not carry fails the run insert, and it fails it for every
 * customer at once, discovered in production rather than in CI. A field RENAMED on
 * one side is quieter and worse: the value simply stops arriving, and the
 * dashboard shows a blank column that reads as "nothing to report".
 *
 * Both repos carry their own copy and each side's test reads its own, so the guard
 * is real in an isolated CI run. See `contracts/README.md`.
 */

const CONTRACT_PATH = fileURLToPath(new URL("../../contracts/report-wire.json", import.meta.url));

// The Cloud UI's copy, only when it's checked out as a sibling (local dev).
const SIBLING_CONTRACT = fileURLToPath(
  new URL("../../../infraweaver-ui/contracts/report-wire.json", import.meta.url),
);

type ReportWireContract = {
  version: number;
  enums: Record<string, string[]>;
  control_ids: string[];
  fields: Record<string, string[]>;
  limits: Record<string, number | string>;
};

const contract = JSON.parse(readFileSync(CONTRACT_PATH, "utf-8")) as ReportWireContract;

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
  partial: Partial<ToolState> & Partial<Pick<ScanSession, "lastScanConcerns">> = {},
): ToolState {
  const { lastScanConcerns, ...rest } = partial;
  return {
    ...rest,
    scanSession: { lastScanConcerns },
  } as unknown as ToolState;
}

describe("report wire contract — engine side", () => {
  it("reads a contract with enums, fields and limits (an empty fixture would pass everything)", () => {
    expect(contract.version).toBe(1);
    expect(Object.keys(contract.enums).length).toBeGreaterThanOrEqual(8);
    expect(Object.keys(contract.fields).length).toBeGreaterThanOrEqual(7);
    expect(Object.keys(contract.limits).length).toBeGreaterThanOrEqual(8);
  });

  it("the run_mode enum matches the contract exactly, in order", () => {
    expect(
      [...CLOUD_RUN_MODES],
      "engine CLOUD_RUN_MODES differs from contracts/report-wire.json — apply the Cloud " +
        "run_mode enum FIRST, then update the contract and both repos' copies.",
    ).toEqual(contract.enums.run_mode);
  });

  it("the posture enum matches the contract", () => {
    expect([...CLOUD_POSTURES].sort()).toEqual([...(contract.enums.posture ?? [])].sort());
  });

  it("the refactor verdict enum matches the contract exactly, in order", () => {
    expect([...REFACTOR_VERDICTS]).toEqual(contract.enums.equivalence_verdict);
  });

  it("every control id the engine can emit is in the contract", () => {
    // Equality, not containment, in BOTH directions. A new mapping that never
    // reached the contract is the drift this guards, but a contract entry no
    // theme can produce any more is worth failing on too: the Cloud carries a
    // control it will never receive evidence for, which is how a control comes
    // to read as "passing" on the strength of nothing at all.
    expect(
      emittableControlIds(),
      "the engine's emittable compliance[] control ids differ from contracts/report-wire.json — " +
        "add the Cloud pack rows FIRST, then regenerate the contract in both repos.",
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
    expect(derivePosture([concern({ severity: "critical", evidence: "KMS key policy is too broad" })])).toBe(
      "clean",
    );
    expect(derivePosture([concern({ severity: "critical", evidence: "S3 bucket is not encrypted" })])).toBe(
      "action-required",
    );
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
        selectedMode: "Remediate",
        remediationPrsOpened: 1,
      }),
    );
  }

  it("emits no top-level key the Cloud schema does not carry", () => {
    const allowed = new Set(contract.fields.report);
    for (const key of Object.keys(widestBody())) {
      expect(allowed.has(key), `report key "${key}" is not in contracts/report-wire.json`).toBe(
        true,
      );
    }
  });

  it("emits no run key the Cloud schema does not carry", () => {
    const allowed = new Set(contract.fields.run);
    for (const key of Object.keys(widestBody().run)) {
      expect(allowed.has(key), `report.run key "${key}" is not in the contract`).toBe(true);
    }
  });

  it("emits no finding key the Cloud schema does not carry", () => {
    const allowed = new Set(contract.fields.finding);
    for (const finding of widestBody().findings) {
      for (const key of Object.keys(finding)) {
        expect(allowed.has(key), `finding key "${key}" is not in the contract`).toBe(true);
      }
    }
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

// The fixture is committed in BOTH repos so each side's contract test is a real gate
// in its own isolated CI (see contracts/README.md). Two copies can diverge, so when
// the Cloud UI is checked out as a sibling — local dev, the only place this contract
// is actually edited — assert the copies are byte-identical. Skips in isolated CI,
// with the marker below so a skipped run isn't mistaken for a passing guarantee.
const siblingPresent = existsSync(SIBLING_CONTRACT);
const norm = (s: string) => s.replaceAll("\r\n", "\n").trimEnd();

describe.skipIf(!siblingPresent)("cross-repo contract copies", () => {
  it("this repo's contract is byte-identical to the Cloud UI's copy", () => {
    expect(
      norm(readFileSync(SIBLING_CONTRACT, "utf8")),
      "contracts/report-wire.json differs between infraweaver-action and infraweaver-ui — " +
        "update both copies in the same change.",
    ).toBe(norm(readFileSync(CONTRACT_PATH, "utf8")));
  });
});

describe("cross-repo contract drift guard", () => {
  it(
    siblingPresent
      ? "ran against the sibling infraweaver-ui checkout"
      : "skipped (no ../infraweaver-ui sibling)",
    () => {
      expect(typeof siblingPresent).toBe("boolean");
    },
  );
});
