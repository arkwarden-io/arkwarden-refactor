import { afterEach, describe, expect, it } from "vitest";
import { buildAssessment } from "#app/mcp/assess";
import { buildCrosswalkReport } from "#app/mcp/crosswalk";
import { indexTfResources } from "#app/mcp/terraform/cspm";
import {
  buildCostStatement,
  buildEgressStatement,
  buildEvidenceBundle,
  buildRefactorStatement,
  EVIDENCE_SCHEMA,
  proposedChangeOf,
} from "#app/mcp/terraform/evidence";
import { detectIdleFloor } from "#app/mcp/terraform/idleFloor";
import type { ModuleProvenance } from "#app/mcp/terraform/refactor/provenance";
import { resetScannerNetns, scannerSpawn } from "#app/mcp/terraform/scannerNetns";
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

// A fixed, fully-populated provenance block: the builder is pure, so tests pass
// explicit values the way they pass `generatedAt` (no ambient process reads).
const PROVENANCE = {
  model: "anthropic/claude-opus-4-8",
  node: "v22.0.0",
  scanners: [{ tool: "trivy", version: "0.72.0" }],
};

// Likewise a fixed egress statement: one scanner, open — the default posture.
const EGRESS = buildEgressStatement([{ source: "trivy", ran: true }]);

// and a fixed scope: the lowest threshold, nothing dropped
const SCOPE = {
  severity_threshold: "low",
  omitted_below_threshold: 0,
  scanned_tree_sha256: "0".repeat(64),
} as const;

function bundleFor(
  concerns: Concern[],
  extra: Partial<Parameters<typeof buildEvidenceBundle>[0]> = {},
) {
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
    provenance: PROVENANCE,
    egress: EGRESS,
    scope: SCOPE,
    ...extra,
  });
}

describe("buildEvidenceBundle", () => {
  it("packages posture, subject, and the caller's timestamp under our own schema (not OSCAL)", () => {
    const b = bundleFor([concern()]);
    expect(b.schema).toBe(EVIDENCE_SCHEMA);
    expect(b.schema).not.toMatch(/oscal/i);
    expect(b.generated_at).toBe("2026-06-13T00:00:00.000Z");
    expect(b.tool).toEqual({ name: "arkwarden", version: "0.2.0" });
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
      provenance: PROVENANCE,
      egress: EGRESS,
      scope: SCOPE,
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
    expect(b.schema).toBe("arkwarden-evidence/v0.12");
    expect(b.signature).toBeNull();
    // the field must be PRESENT (explicit null), not merely absent.
    expect(Object.hasOwn(b, "signature")).toBe(true);
  });

  /**
   * The signature says HOW the bytes were signed; the seal block says
   * what that is worth legally. Always present (an omitted section is
   * ambiguous), and tracks the signature rather than any configuration, so an
   * unsigned bundle cannot declare a seal it does not have.
   */
  it("always declares its eIDAS seal level, and never overstates it", () => {
    const unsigned = bundleFor([concern()]);
    expect(Object.hasOwn(unsigned, "seal")).toBe(true);
    expect(unsigned.seal.level).toBe("none");
    expect(unsigned.seal.eu_presumption).toBe(false);

    const signed = bundleFor([concern()], {
      signature: {
        algorithm: "Ed25519",
        public_key: "-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----\n",
        fingerprint_sha256: "b".repeat(64),
        detached_signature: "arkwarden-evidence.json.sig",
      },
    });
    expect(signed.seal.level).toBe("simple");
    // …and still no qualified-seal claim: that needs a QTSP we have not onboarded.
    expect(signed.seal.eu_presumption).toBe(false);
    expect(signed.seal.qtsp).toBeUndefined();
    expect(signed.seal.does_not_assert).toMatch(/QUALIFIED/);
  });

  it("always names its actor — the v0.5 provenance block (A.3)", () => {
    // The Trivy compromise exploited exactly this layer: findings from a
    // poisoned scanner under a clean engine version. The bundle now records
    // WHO produced the evidence, not just what was found.
    const b = bundleFor([concern()]);
    expect(b.provenance.model).toBe("anthropic/claude-opus-4-8");
    expect(b.provenance.node).toBe("v22.0.0");
    expect(b.provenance.scanners).toEqual([{ tool: "trivy", version: "0.72.0" }]);
  });

  it("always states the egress bound its scanners ran under — open included", () => {
    const b = bundleFor([concern()]);
    expect(b.egress.scanners).toEqual({ trivy: "open" });
    expect(b.egress.does_not_assert).toMatch(/outside its namespace/);
  });

  it("carries the drift statement into the signed bundle when drift ran", () => {
    const crosswalk = buildCrosswalkReport([]);
    const scorecard = buildAssessment([], crosswalk, buildVerificationSummary([], []));
    const drift = {
      source_file: "plan.json",
      detected: 1,
      by_kind: { modified: 1, deleted: 0, recreated: 0, replaced: 0 },
      items: [{ address: "aws_s3_bucket.a", kind: "modified" as const }],
      noise_filtered: [],
      forgotten: [{ address: "aws_db_instance.d", type: "aws_db_instance", stateful: true }],
      unlocated: 0,
      coverage_gaps: [],
      asserts: "1 resource(s) had drifted…",
      does_not_assert: "…",
    };
    const b = buildEvidenceBundle({
      scorecard,
      crosswalk,
      subject: { scanned_dir: "/repo" },
      generatedAt: "2026-06-13T00:00:00.000Z",
      provenance: PROVENANCE,
      egress: EGRESS,
      scope: SCOPE,
      drift,
    });
    expect(b.drift).toEqual(drift);
    // the blind-spot list is IN the signed claim, not beside it.
    expect(b.drift?.forgotten[0]?.stateful).toBe(true);
  });

  it("omits the drift section entirely when detect_plan_drift never ran", () => {
    const b = bundleFor([concern()]);
    expect(Object.hasOwn(b, "drift")).toBe(false);
  });

  it("always states what the posture EXCLUDES — a clean repo differs from a silenced one", () => {
    // The whole point of v0.6: `count: 0` is an assertion, not an omission. A
    // reader must be able to tell "nothing was suppressed" from "this bundle
    // doesn't say", using the signed bytes alone.
    const b = bundleFor([concern()]);
    expect(Object.hasOwn(b, "suppressions")).toBe(true);
    expect(b.suppressions.count).toBe(0);
    expect(b.suppressions.asserts).toMatch(/no finding was suppressed/);
  });
});

describe("buildEvidenceBundle signature embedding", () => {
  it("embeds the signing metadata (public key + fingerprint + sibling .sig) when supplied", () => {
    const crosswalk = buildCrosswalkReport([]);
    const scorecard = buildAssessment([], crosswalk, buildVerificationSummary([], []));
    const b = buildEvidenceBundle({
      scorecard,
      crosswalk,
      subject: { scanned_dir: "/repo" },
      generatedAt: "2026-06-13T00:00:00.000Z",
      provenance: PROVENANCE,
      egress: EGRESS,
      scope: SCOPE,
      signature: {
        algorithm: "Ed25519",
        public_key: "-----BEGIN PUBLIC KEY-----\nMCow…\n-----END PUBLIC KEY-----\n",
        fingerprint_sha256: "ab".repeat(32),
        detached_signature: "arkwarden-evidence.json.sig",
      },
    });
    expect(b.signature?.algorithm).toBe("Ed25519");
    expect(b.signature?.fingerprint_sha256).toBe("ab".repeat(32));
    expect(b.signature?.detached_signature).toBe("arkwarden-evidence.json.sig");
  });
});

describe("buildRefactorStatement", () => {
  const provenance: ModuleProvenance[] = [
    {
      name: "vpc",
      source: "terraform-aws-modules/vpc/aws",
      version: "5.1.2",
      kind: "registry",
      ref_kind: "none",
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

  it("names an unproven change by the mode that made it, not as a module adoption", () => {
    const bump = buildRefactorStatement({
      equivalence: undefined,
      provenance: [],
      proposedUnproven: true,
      change: proposedChangeOf("UpdateDependencies"),
    });
    expect(bump?.asserts).toContain("this dependency version change is PROPOSED only");
    expect(bump?.asserts).not.toMatch(/adoption/);
    const migration = buildRefactorStatement({
      equivalence: undefined,
      provenance: [],
      proposedUnproven: true,
      planTotals: { to_add: 1, to_change: 0, to_destroy: 1, destructive: 0 },
      change: proposedChangeOf("ModernizeDeprecated"),
    });
    expect(migration?.asserts).toContain("this deprecated-pattern migration is behaviour-ALTERING");
    expect(proposedChangeOf("Refactor")).toBe("third-party-module adoption");
    expect(proposedChangeOf(undefined)).toBe("third-party-module adoption");
  });

  it("an equivalence proof takes precedence over the proposed_unproven flag", () => {
    const s = buildRefactorStatement({ equivalence: proven, provenance, proposedUnproven: true });
    expect(s?.verdict).toBe("equivalence-proven");
  });
});

describe("buildCostStatement (the cost block)", () => {
  const report = () =>
    detectIdleFloor(
      indexTfResources([
        { file: "main.tf", hcl: `resource "azurerm_firewall" "f" { sku_tier = "Standard" }` },
      ]),
    );

  it("is OMITTED, never a zero, when no cost analysis ran", () => {
    // A signed `monthly_floor: 0` would read as "this costs nothing" — a claim
    // the run never made. Absence is the honest encoding.
    expect(buildCostStatement(undefined)).toBeUndefined();
  });

  it("is OMITTED when the analysis ran but priced nothing", () => {
    expect(buildCostStatement(detectIdleFloor([]))).toBeUndefined();
  });

  it("carries the same floor the cost.md artifact shows, with both honesty clauses", () => {
    const r = report();
    const s = buildCostStatement(r);
    expect(s?.monthly_floor).toBe(r.providers[0]?.monthly_floor);
    expect(s?.resources).toHaveLength(r.items.length);
    expect(s?.asserts).toMatch(/list prices/);
    expect(s?.does_not_assert).toMatch(/NOT a total cost estimate/);
    // the floor must never be presented as a bill
    expect(s?.does_not_assert).toMatch(/higher than this floor, never lower/);
  });

  it("carries the unpriced coverage gap into the signed bundle", () => {
    const r = detectIdleFloor(
      indexTfResources([
        {
          file: "m.tf",
          hcl: `resource "azurerm_firewall" "f" { sku_tier = "Standard" }
resource "azurerm_service_plan" "p" { sku_name = "F1" }`,
        },
      ]),
    );
    const s = buildCostStatement(r);
    expect(s?.unpriced.map((u) => u.address)).toEqual(["azurerm_service_plan.p"]);
  });
});

describe("language coverage in the signed bundle", () => {
  // `coverage` answers which TOOLS ran; this answers over WHAT. Without it a
  // repo whose Pulumi half no scanner can read yields a signed `clean` posture
  // with nothing in the bytes saying a language went unread.
  const scopeWithPulumi = {
    scanned: ["terraform" as const],
    detected: ["terraform" as const, "pulumi" as const],
    fileCounts: { terraform: 4, pulumi: 2 },
    unsupported: [
      { language: "pulumi" as const, reason: "no static scanner can parse Pulumi programs" },
    ],
    unknown_tokens: [],
    truncated: false,
  };

  function bundleWithScope(concerns: Concern[], scope = scopeWithPulumi) {
    const crosswalk = buildCrosswalkReport(
      concerns.map((c) => ({ id: c.id, rule_id: c.rule_id, evidence: c.evidence })),
    );
    return buildEvidenceBundle({
      scorecard: buildAssessment(
        concerns,
        crosswalk,
        buildVerificationSummary(concerns, []),
        [],
        scope,
      ),
      crosswalk,
      subject: { scanned_dir: "/repo", repo: "acme/infra", ref: "main", commit: "abc123" },
      generatedAt: "2026-06-13T00:00:00.000Z",
      version: "0.2.0",
      provenance: PROVENANCE,
      egress: EGRESS,
      scope: SCOPE,
    });
  }

  it("names the detected-but-unscannable language even on a clean posture", () => {
    const b = bundleWithScope([]);
    expect(b.posture).toBe("clean");
    expect(b.languages.detected).toContain("pulumi");
    expect(b.languages.scanned).not.toContain("pulumi");
    expect(b.languages.unsupported).toEqual([
      { language: "pulumi", reason: "no static scanner can parse Pulumi programs" },
    ]);
  });

  it("states in the signed bytes when the language walk was cut short", () => {
    expect(bundleWithScope([]).languages.truncated).toBe(false);
    expect(bundleWithScope([], { ...scopeWithPulumi, truncated: true }).languages.truncated).toBe(
      true,
    );
  });

  it("carries the per-language file counts, so breadth is auditable", () => {
    expect(bundleWithScope([]).languages.file_counts).toMatchObject({ terraform: 4, pulumi: 2 });
  });

  it("signs the same bytes whatever order the language walk counted in", () => {
    // `file_counts` is filled in directory-read order, which differs between
    // filesystems; the signed bytes must not.
    const swapped = { ...scopeWithPulumi, fileCounts: { pulumi: 2, terraform: 4 } };
    expect(JSON.stringify(bundleWithScope([], swapped))).toBe(JSON.stringify(bundleWithScope([])));
  });

  it("reports a single scanned language for a Terraform-only tree", () => {
    // the default (no scope supplied) shape every other caller gets
    expect(bundleFor([concern()]).languages.scanned).toEqual(["terraform"]);
  });
});

describe("buildRefactorStatement — the unverifiable verdict (G3)", () => {
  const eq = (over: Record<string, unknown> = {}) => ({
    equivalent: false,
    resource_set_equivalent: true,
    arg_names_equivalent: true,
    moves_exhaustive: true,
    moves_detected: 1,
    validate_passed: false,
    fmt_clean: true,
    uncovered_moves: [],
    ...over,
  });

  it("reports an inconclusive proof as unverifiable, not failed", () => {
    const st = buildRefactorStatement({
      equivalence: eq({ verdict: "unverifiable" }),
      provenance: [],
      proposedUnproven: false,
    });
    expect(st?.verdict).toBe("equivalence-unverifiable");
    // the load-bearing half: it must NOT claim the change alters behaviour.
    expect(st?.asserts).toContain("could NOT BE ESTABLISHED");
    expect(st?.does_not_assert).toContain("that the change alters behaviour");
  });

  it("still reports an ESTABLISHED violation as failed", () => {
    const st = buildRefactorStatement({
      equivalence: eq({ verdict: "declined" }),
      provenance: [],
      proposedUnproven: false,
    });
    expect(st?.verdict).toBe("equivalence-failed");
  });

  it("a recording made before the verdict existed still reads as failed", () => {
    const st = buildRefactorStatement({
      equivalence: eq(),
      provenance: [],
      proposedUnproven: false,
    });
    expect(st?.verdict).toBe("equivalence-failed");
  });

  it("a passing proof is unaffected", () => {
    const st = buildRefactorStatement({
      equivalence: eq({ equivalent: true, verdict: "proven", validate_passed: true }),
      provenance: [],
      proposedUnproven: false,
    });
    expect(st?.verdict).toBe("equivalence-proven");
  });
});

describe("buildEgressStatement", () => {
  it("records each governed scanner's bound from its outcome, never from the input", () => {
    const st = buildEgressStatement([
      { source: "trivy", ran: true, egress_isolation: "partial" },
      { source: "checkov", ran: true, egress_isolation: "kernel" },
      { source: "tflint", ran: true },
    ]);
    // keys sorted, so the signed bytes don't depend on scanner completion order.
    expect(Object.keys(st.scanners)).toEqual(["checkov", "tflint", "trivy"]);
    expect(st.scanners).toEqual({ checkov: "kernel", tflint: "open", trivy: "partial" });
  });

  describe("a recorded kernel bound, re-checked against the run", () => {
    const DENY = { HTTPS_PROXY: "http://127.0.0.1:9" };
    const which = (cmd: string) => `/opt/bin/${cmd}`;
    afterEach(() => resetScannerNetns());

    it("downgrades a cached kernel outcome once the binary later ran outside the namespace", () => {
      resetScannerNetns({ netns: { method: "userns" }, which });
      scannerSpawn("checkov", ["-d", "."], DENY, false);
      // the outcome as built (and cached) right after that scan
      const cached = { source: "checkov" as const, ran: true, egress_isolation: "kernel" as const };
      // a later external-module scan needs the network, so it runs outside
      scannerSpawn("checkov", ["-d", ".", "--download-external-modules", "true"], DENY, true);
      expect(buildEgressStatement([cached]).scanners).toEqual({ checkov: "partial" });
    });

    it("keeps kernel while every execution stayed inside", () => {
      resetScannerNetns({ netns: { method: "userns" }, which });
      scannerSpawn("checkov", ["-d", "."], DENY, false);
      const st = buildEgressStatement([
        { source: "checkov", ran: true, egress_isolation: "kernel" },
      ]);
      expect(st.scanners).toEqual({ checkov: "kernel" });
    });
  });

  it("lists only scanners that ran and that tools_network governs", () => {
    const st = buildEgressStatement([
      { source: "trivy", ran: false },
      { source: "terraform-fmt", ran: true },
      { source: "arkwarden", ran: true },
    ]);
    expect(st.scanners).toEqual({});
  });
});
