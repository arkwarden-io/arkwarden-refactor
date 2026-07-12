import { describe, expect, it } from "vitest";
import { buildAssessment } from "#app/mcp/assess";
import { buildCrosswalkReport } from "#app/mcp/crosswalk";
import {
  buildEvidenceBundle,
  buildRefactorStatement,
  EVIDENCE_SCHEMA,
} from "#app/mcp/terraform/evidence";
import type { ModuleProvenance } from "#app/mcp/terraform/refactor";
import { type Concern, concernKeyOf } from "#app/mcp/terraform/types";
import { buildVerificationSummary } from "#app/mcp/terraform/verification";

let n = 0;
function concern(partial: Partial<Concern> = {}): Concern {
  n += 1;
  return {
    id: partial.id ?? `id${n}`,
    source: partial.source ?? "trivy",
    rule_id: partial.rule_id ?? "trivy:AVD-AWS-0088",
    severity: partial.severity ?? "high",
    category: partial.category ?? "security",
    evidence: partial.evidence ?? "S3 bucket is unencrypted at rest",
    location: partial.location ?? { file: "main.tf", line: 1 },
    remediation_hint: null,
  };
}

function bundleFor(concerns: Concern[]) {
  const crosswalk = buildCrosswalkReport(
    concerns.map((c) => ({ id: c.id, rule_id: c.rule_id, evidence: c.evidence })),
  );
  const scorecard = buildAssessment(concerns, crosswalk, buildVerificationSummary(concerns, []));
  return buildEvidenceBundle({
    scorecard,
    crosswalk,
    subject: { scanned_dir: "/repo", repo: "acme/infra", ref: "main", commit: "abc123" },
    generatedAt: "2026-06-13T00:00:00.000Z",
    version: "0.2.0",
  });
}

describe("buildEvidenceBundle", () => {
  it("packages posture, subject, and the caller's timestamp under our own schema (not OSCAL)", () => {
    const b = bundleFor([concern()]);
    expect(b.schema).toBe(EVIDENCE_SCHEMA);
    expect(b.schema).not.toMatch(/oscal/i);
    expect(b.generated_at).toBe("2026-06-13T00:00:00.000Z");
    expect(b.tool).toEqual({ name: "terramend", version: "0.2.0" });
    expect(b.subject).toMatchObject({ repo: "acme/infra", ref: "main", commit: "abc123" });
    expect(b.posture).toBe("action-required");
  });

  it("emits one control statement per mapped concern, each carrying its status + controls", () => {
    const b = bundleFor([
      concern({ id: "enc", rule_id: "trivy:AVD-AWS-0088", evidence: "unencrypted at rest" }),
      concern({ id: "iam", rule_id: "checkov:CKV_AWS_1", evidence: "IAM wildcard * policy" }),
    ]);
    const byId = Object.fromEntries(b.control_statements.map((s) => [s.concern_id, s]));
    expect(byId.enc?.status).toBe("fail");
    expect(byId.iam?.status).toBe("not-code-verifiable");
    expect(byId.enc?.controls.length).toBeGreaterThan(0);
  });

  it("enriches each statement with the concern's severity/location when the concerns are supplied", () => {
    const concerns = [
      concern({
        id: "enc",
        evidence: "unencrypted at rest",
        severity: "critical",
        location: { file: "s3.tf", line: 7 },
      }),
    ];
    const crosswalk = buildCrosswalkReport(
      concerns.map((c) => ({ id: c.id, rule_id: c.rule_id, evidence: c.evidence })),
    );
    const scorecard = buildAssessment(concerns, crosswalk, buildVerificationSummary(concerns, []));
    const b = buildEvidenceBundle({
      scorecard,
      crosswalk,
      concerns,
      subject: { scanned_dir: "/repo" },
      generatedAt: "2026-06-13T00:00:00.000Z",
    });
    const s = b.control_statements.find((x) => x.concern_id === "enc");
    expect(s?.severity).toBe("critical");
    expect(s?.file).toBe("s3.tf");
    expect(s?.line).toBe(7);
    // the line-independent deep-link anchor — matches concernKeyOf on the concern,
    // so a dashboard finding can locate this exact entry even after lines shift.
    expect(s?.concern_key).toBe(concernKeyOf(concerns[0]!));
  });

  it("omits the enrichment fields (rather than emitting undefined) when no concerns are supplied", () => {
    const b = bundleFor([concern({ id: "enc" })]);
    const s = b.control_statements[0]!;
    expect(Object.hasOwn(s, "severity")).toBe(false);
    expect(Object.hasOwn(s, "file")).toBe(false);
    expect(Object.hasOwn(s, "line")).toBe(false);
    expect(Object.hasOwn(s, "concern_key")).toBe(false);
  });

  it("never claims a pass it can't verify — carries the legend + honest disclaimer", () => {
    const b = bundleFor([concern()]);
    expect(Object.keys(b.legend)).toContain("not-code-verifiable");
    expect(b.legend.inconclusive).toMatch(/not a pass/i);
    expect(b.disclaimer).toMatch(/not an audit verdict/i);
    expect(b.disclaimer).toMatch(/absence of a finding is not proof/i);
  });

  it("is deterministic for the same inputs (reproducible evidence)", () => {
    const a = JSON.stringify(bundleFor([concern({ id: "x" })]));
    const b = JSON.stringify(bundleFor([concern({ id: "x" })]));
    expect(a).toBe(b);
  });

  it("records an explicit signature: null when no signing key is configured — never fake", () => {
    const b = bundleFor([concern()]);
    expect(b.schema).toBe("terramend-evidence/v0.3");
    expect(b.signature).toBeNull();
    // the field must be PRESENT (explicit null), not merely absent.
    expect(Object.hasOwn(b, "signature")).toBe(true);
  });

  it("embeds the signing metadata (public key + fingerprint + sibling .sig) when supplied", () => {
    const crosswalk = buildCrosswalkReport([]);
    const scorecard = buildAssessment([], crosswalk, buildVerificationSummary([], []));
    const b = buildEvidenceBundle({
      scorecard,
      crosswalk,
      subject: { scanned_dir: "/repo" },
      generatedAt: "2026-06-13T00:00:00.000Z",
      signature: {
        algorithm: "Ed25519",
        public_key: "-----BEGIN PUBLIC KEY-----\nMCow…\n-----END PUBLIC KEY-----\n",
        fingerprint_sha256: "ab".repeat(32),
        detached_signature: "terramend-evidence.json.sig",
      },
    });
    expect(b.signature?.algorithm).toBe("Ed25519");
    expect(b.signature?.fingerprint_sha256).toBe("ab".repeat(32));
    expect(b.signature?.detached_signature).toBe("terramend-evidence.json.sig");
  });
});

describe("buildRefactorStatement", () => {
  const provenance: ModuleProvenance[] = [
    {
      name: "vpc",
      source: "terraform-aws-modules/vpc/aws",
      version: "5.1.2",
      kind: "registry",
      pinned: true,
    },
  ];
  const proven = {
    equivalent: true,
    resource_set_equivalent: true,
    arg_names_equivalent: true,
    moves_exhaustive: true,
    moves_detected: 3,
    validate_passed: true,
    fmt_clean: true,
    uncovered_moves: [],
  };

  it("returns undefined when nothing refactor-related happened (omits the section)", () => {
    expect(
      buildRefactorStatement({ equivalence: undefined, provenance: [], proposedUnproven: false }),
    ).toBeUndefined();
  });

  it("asserts behaviour-preservation for a proven equivalence, with the backing sub-results", () => {
    const s = buildRefactorStatement({
      equivalence: proven,
      provenance: [],
      proposedUnproven: false,
    });
    expect(s?.verdict).toBe("equivalence-proven");
    expect(s?.proposed_unproven).toBe(false);
    expect(s?.equivalence).toMatchObject({
      moves_exhaustive: true,
      uncovered_moves: 0,
      moves_detected: 3,
    });
    expect(s?.asserts).toMatch(/behaviour preserved/);
    expect(s?.does_not_assert).toMatch(/completeness is never claimed/);
  });

  it("asserts NOTHING when the equivalence proof failed", () => {
    const failed = {
      ...proven,
      equivalent: false,
      moves_exhaustive: false,
      uncovered_moves: [{ from: "a.b", to: "module.m.a.b" }],
    };
    const s = buildRefactorStatement({
      equivalence: failed,
      provenance: [],
      proposedUnproven: false,
    });
    expect(s?.verdict).toBe("equivalence-failed");
    expect(s?.asserts).toMatch(/nothing/i);
  });

  it("records a b.4 adoption as proposed-unproven — asserts nothing about runtime, records provenance", () => {
    const s = buildRefactorStatement({
      equivalence: undefined,
      provenance,
      proposedUnproven: true,
    });
    expect(s?.verdict).toBe("proposed-unproven");
    expect(s?.proposed_unproven).toBe(true);
    expect(s?.module_provenance).toEqual(provenance);
    expect(s?.asserts).toMatch(/nothing about runtime behaviour/);
    expect(s?.does_not_assert).toMatch(/no terraform plan was run/);
  });

  it("an equivalence proof takes precedence over the proposed_unproven flag", () => {
    const s = buildRefactorStatement({ equivalence: proven, provenance, proposedUnproven: true });
    expect(s?.verdict).toBe("equivalence-proven");
  });
});
