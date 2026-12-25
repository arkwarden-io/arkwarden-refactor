import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import * as core from "@actions/core";
import { ENGINE_CROSSWALK_VERSION } from "@arkwarden/crosswalk/mapping";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import type { Concern } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import {
  buildBranchGateBlock,
  buildReportBody,
  buildReviewBlock,
  buildReviewReportBody,
  cyberEssentialsScore,
  derivePosture,
  encodeReportBody,
  pullRequestNumber,
  reportToCloud,
} from "#app/utils/cloud/cloudReport";
import packageJson from "#package.json" with { type: "json" };

// a refactor proof is bound to the tree it compared; the report reads it against the tree on disk
vi.mock("#app/mcp/terraform/treeFingerprint", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/terraform/treeFingerprint")>()),
  proofTreeFingerprint: () => "the-tree-on-disk",
}));

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

vi.mock("#app/utils/github/github", async () => {
  const actions = await import("@actions/core");
  return { mintOidcToken: (audience: string) => actions.getIDToken(audience) };
});

// Mock the OIDC token mint so the tokenless path is deterministic. Default: no
// id-token permission (throws) — individual tests opt in with mockResolvedValue.
vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@actions/core")>()),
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

// Accepts the terraform-session fields flat (lastScanConcerns / refactorEquivalence /
// refactorProposedUnproven) for test-authoring convenience and nests them into the
// real `scanSession` channel the report reads through `scanSessionOf`.
function toolState(
  partial: Partial<ToolState> &
    Partial<
      Pick<
        ScanSession,
        | "lastScanConcerns"
        | "refactorEquivalence"
        | "refactorProposedUnproven"
        | "orphanNativeSkips"
      >
    > = {},
): ToolState {
  const {
    lastScanConcerns,
    refactorEquivalence,
    refactorProposedUnproven,
    orphanNativeSkips,
    ...rest
  } = partial;
  return {
    ...rest,
    scanSession: {
      lastScanConcerns,
      refactorEquivalence,
      refactorProposedUnproven,
      orphanNativeSkips,
    },
  } as ToolState;
}

function stubFetch(status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response("{}", { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The JSON a fetch call carried: the report goes out gzipped, so the body is bytes, not text. */
function sentJson(init: RequestInit): any {
  return JSON.parse(gunzipSync(init.body as Uint8Array).toString("utf8"));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("derivePosture", () => {
  it("clean when there are no concerns", () => expect(derivePosture([])).toBe("clean"));
  it("action-required when any concern is critical/high", () =>
    expect(derivePosture([concern({ severity: "high" })])).toBe("action-required"));
  it("advisory when only medium/low/info", () =>
    expect(derivePosture([concern({ severity: "medium" })])).toBe("advisory"));
});

describe("cyberEssentialsScore", () => {
  it("is 100 for a clean scan (no concerns)", () => expect(cyberEssentialsScore([])).toBe(100));

  it("deducts a severity-weighted penalty for an open CE-mapped concern", () => {
    // default concern: a high-severity unencrypted-S3 finding → maps to the
    // Cyber Essentials "Secure Configuration" control; 100 − 12 (high) = 88.
    expect(cyberEssentialsScore([concern({ severity: "high" })])).toBe(88);
    expect(cyberEssentialsScore([concern({ severity: "critical" })])).toBe(75);
  });

  it("ignores concerns that map to no Cyber Essentials control", () => {
    const naming = concern({
      rule_id: "tflint:terraform_naming_convention",
      category: "style",
      evidence: "Resource name should be snake_case",
    });
    expect(cyberEssentialsScore([naming])).toBe(100);
  });

  it("does not count suppressed concerns against the score", () => {
    const suppressed = concern({
      severity: "critical",
      suppression: { source: "inline", reason: "accepted risk", expires: null },
    });
    expect(cyberEssentialsScore([suppressed])).toBe(100);
  });

  it("never drops below 0", () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      concern({ id: `c${i}`, severity: "critical", location: { file: `f${i}.tf`, line: i } }),
    );
    expect(cyberEssentialsScore(many)).toBe(0);
  });
});

describe("buildReportBody", () => {
  it("maps concerns to findings and includes run metadata", () => {
    vi.stubEnv("GITHUB_SHA", "deadbeef");
    vi.stubEnv("GITHUB_RUN_NUMBER", "42");
    vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");

    const body = buildReportBody(
      toolState({
        lastScanConcerns: [concern()],
        selectedMode: "Remediate",
        remediationPrsOpened: 1,
      }),
    );

    expect(body.commit_sha).toBe("deadbeef");
    expect(body.posture).toBe("action-required");
    // Cyber Essentials posture: one high CE-mapped finding ⇒ 100 − 12 = 88.
    expect(body.ce_score).toBe(88);
    expect(body.prs_open).toBe(1);
    expect(body.findings).toHaveLength(1);
    // The unencrypted-S3 concern (encryption-at-rest theme) maps to the maintained
    // pack's encryption controls — CE A2.1, ISO A.8.24, NCSC P2 — the ids the Cloud
    // dashboard joins its per-control verdicts on (no longer engine control names).
    expect(body.findings[0]?.compliance).toEqual(expect.arrayContaining(["A2.1", "A.8.24", "P2"]));
    expect(body.findings[0]?.compliance).not.toContain("Secure Configuration");
    expect(body.findings[0]).toMatchObject({
      concern_id: "abc123def456",
      source: "trivy",
      rule_id: "trivy:AVD-AWS-0088",
      severity: "high",
      file: "main.tf",
      line: 12,
    });
    expect(body.findings[0]?.concern_key).toMatch(/^[0-9a-f]{12}$/);
    // The rule's canonical docs page is derived from the trivy AVD id.
    expect(body.findings[0]?.doc_url).toBe("https://avd.aquasec.com/misconfig/avd-aws-0088");
    // 2b-viii: a composite risk score (0–10) rides along on every finding.
    expect(body.findings[0]?.risk_score).toBeGreaterThan(0);
    expect(body.findings[0]?.risk_score).toBeLessThanOrEqual(10);
    expect(body.run).toMatchObject({
      run_number: 42,
      mode: "remediate",
      trigger: "pull_request",
      status: "success",
    });
    // The crosswalk revision each finding's compliance[] was computed against —
    // the stamp that keeps a historical run's verdicts reproducible after the
    // rule-pack moves.
    expect(body.run.engine_crosswalk_version).toBe(ENGINE_CROSSWALK_VERSION);
  });

  it("reports the model the run used, and omits it when none resolved", () => {
    const withModel = buildReportBody(
      toolState({ lastScanConcerns: [concern()], model: " anthropic/claude-opus-5-5 " }),
    );
    expect(withModel.run.model).toBe("anthropic/claude-opus-5-5");
    for (const model of [undefined, "", "  "]) {
      const body = buildReportBody(toolState({ lastScanConcerns: [concern()], model }));
      expect(body.run.model).toBeUndefined();
    }
  });

  it("reports the Action version, harness, model source and provider, and runner", () => {
    vi.stubEnv("RUNNER_ENVIRONMENT", "github-hosted");
    vi.stubEnv("RUNNER_OS", "Linux");
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [concern()],
        model: "openai/gpt-6.3-astra",
        harness: "opencode",
        modelSource: "managed",
      }),
    );
    expect(body.run).toMatchObject({
      action_version: packageJson.version,
      harness: "opencode",
      model_source: "managed",
      model_provider: "openai",
      runner_kind: "github-hosted",
      runner_os: "Linux",
    });
  });

  it("leaves out a run dimension that is not known, and never sends it as null or empty", () => {
    vi.stubEnv("RUNNER_ENVIRONMENT", "");
    vi.stubEnv("RUNNER_OS", "");
    const body = buildReportBody(toolState({ lastScanConcerns: [concern()] }));
    for (const key of ["harness", "model_source", "model_provider", "runner_kind", "runner_os"]) {
      expect(body.run, key).not.toHaveProperty(key);
    }
    expect(JSON.parse(JSON.stringify(body)).run.action_version).toBe(packageJson.version);
  });

  it("reports the provider versions locked in the checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "report-providers-"));
    try {
      writeFileSync(
        join(dir, ".terraform.lock.hcl"),
        'provider "registry.terraform.io/hashicorp/aws" {\n  version = "6.74.0"\n  constraints = "~> 6.0"\n}\n',
      );
      vi.spyOn(process, "cwd").mockReturnValue(dir);
      const expected = [{ source: "registry.terraform.io/hashicorp/aws", version: "6.74.0" }];
      const full = buildReportBody(toolState({ lastScanConcerns: [concern()] }));
      expect(full.run.providers).toEqual(expected);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves providers out of the run when the checkout locks none", () => {
    const dir = mkdtempSync(join(tmpdir(), "report-providers-"));
    try {
      vi.spyOn(process, "cwd").mockReturnValue(dir);
      const body = buildReportBody(toolState({ lastScanConcerns: [concern()] }));
      expect(body.run).not.toHaveProperty("providers");
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops a URL-only remediation_hint (keeping it as doc_url) but preserves a text hint", () => {
    // Checkov's `guideline` is a docs URL, not guidance: it must surface as `doc_url`
    // (via ruleDocUrl), never as a bare-URL `remediation_hint` the dashboard renders
    // as advice. A genuine text hint (trivy's `Resolution`) is untouched.
    const checkov = concern({
      id: "ckv1",
      source: "checkov",
      rule_id: "checkov:CKV_AWS_23",
      remediation_hint: "https://docs.prismacloud.io/en/enterprise-edition/policy-reference/aws",
    });
    const trivy = concern({
      id: "trv1",
      remediation_hint: "Enable server-side encryption",
      location: { file: "s3.tf", line: 3 },
    });
    const body = buildReportBody(toolState({ lastScanConcerns: [checkov, trivy] }));
    const byId = Object.fromEntries(body.findings.map((f) => [f.concern_id, f]));
    expect(byId.ckv1?.remediation_hint).toBeUndefined();
    expect(byId.ckv1?.doc_url).toBe(
      "https://docs.prismacloud.io/en/enterprise-edition/policy-reference/aws",
    );
    expect(byId.trv1?.remediation_hint).toBe("Enable server-side encryption");
  });

  it("caps every finding string at the server's zod max so one oversize field cannot 400 the whole report", () => {
    // The server's `findings` array has no .catch(): a single >2000-char
    // evidence (an external-feed title, a giant validate detail) or a
    // >500-char inline waiver reason used to reject the ENTIRE snapshot —
    // the dashboard silently lost the whole scan. Caps mirror
    // arkwarden-cloud reportFindingSchema (hand-synced).
    const oversize = concern({
      id: "big1",
      rule_id: `feed:${"r".repeat(400)}`,
      evidence: "e".repeat(5000),
      remediation_hint: "fix it ".repeat(1000),
      code_snippet: "s".repeat(5000),
      location: { file: `${"d/".repeat(600)}main.tf`, line: 1 },
      suppression: {
        reason: "w".repeat(900),
        source: "inline",
        expires: `2026-12-31T00:00:00.000Z${" ".repeat(40)}`,
      },
    });
    const body = buildReportBody(toolState({ lastScanConcerns: [oversize] }));
    const f = body.findings[0];
    if (!f) throw new Error("expected the finding to survive");
    expect(f.rule_id.length).toBeLessThanOrEqual(256);
    expect(f.evidence?.length).toBeLessThanOrEqual(2000);
    expect(f.evidence?.endsWith("…")).toBe(true);
    expect(f.file?.length).toBeLessThanOrEqual(1024);
    expect(f.remediation_hint?.length).toBeLessThanOrEqual(2000);
    expect(f.code_snippet?.length).toBeLessThanOrEqual(2000);
    expect(f.suppression_reason?.length).toBeLessThanOrEqual(500);
    expect(f.suppression_expires?.length).toBeLessThanOrEqual(32);
  });

  it("never sends a secret in a finding's evidence, hint or source line, nor in a proven fix", () => {
    const key = "AKIAIOSFODNN7EXAMPLE";
    const leaky = concern({
      id: "leak1",
      evidence: `access key ${key} is hard-coded`,
      remediation_hint: `rotate ${key}`,
      code_snippet: `access_key = "${key}"`,
    });
    const secretRule = concern({
      id: "leak2",
      rule_id: "checkov:CKV_SECRET_2",
      code_snippet: 'password = "hunter2-not-a-known-shape"',
    });
    const state = toolState({ lastScanConcerns: [leaky, secretRule] });
    Object.assign(state.scanSession ?? {}, {
      provenFixCaptures: [
        {
          finding_type: "trivy|x",
          category: "security",
          title: "x",
          description: `hard-coded ${key}`,
          before_example: `access_key = "${key}"`,
        },
      ],
    });
    const body = buildReportBody(state);
    expect(JSON.stringify(body)).not.toContain(key);
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect(body.findings.find((f) => f.concern_id === "leak2")?.code_snippet).toBeUndefined();
  });

  it("ranks an internet-exposed critical above a low advisory by risk_score", () => {
    const exposed = concern({
      id: "exposed",
      severity: "critical",
      category: "security",
      rule_id: "trivy:aws-ec2-no-public-ingress",
      evidence: "Security group allows 0.0.0.0/0 ingress",
    });
    const advisory = concern({
      id: "advisory",
      severity: "low",
      category: "style",
      evidence: "naming",
    });
    const body = buildReportBody(toolState({ lastScanConcerns: [advisory, exposed] }));
    const byId = Object.fromEntries(body.findings.map((f) => [f.concern_id, f.risk_score]));
    const exposedScore = byId.exposed;
    const advisoryScore = byId.advisory;
    if (exposedScore === undefined || advisoryScore === undefined) {
      throw new Error("expected both findings to carry a risk_score");
    }
    expect(exposedScore).toBeGreaterThan(advisoryScore);
  });

  it("lowercases known modes and drops unknown ones", () => {
    expect(
      buildReportBody(toolState({ lastScanConcerns: [], selectedMode: "Review" })).run.mode,
    ).toBe("review");
    expect(
      buildReportBody(toolState({ lastScanConcerns: [], selectedMode: "Refactor" })).run.mode,
    ).toBe("refactor");
    expect(
      buildReportBody(toolState({ lastScanConcerns: [], selectedMode: "PolicyGate" })).run.mode,
    ).toBe("policygate");
    expect(
      buildReportBody(toolState({ lastScanConcerns: [], selectedMode: "CostOptimization" })).run
        .mode,
    ).toBe("costoptimization");
    expect(
      buildReportBody(toolState({ lastScanConcerns: [], selectedMode: "Bespoke" })).run.mode,
    ).toBeUndefined();
  });

  it("reports the workflow's pinned mode when the run never called select_mode", () => {
    const run = (selectedMode?: string) =>
      buildReportBody(
        toolState({ lastScanConcerns: [], ...(selectedMode ? { selectedMode } : {}) }),
        "Remediate",
      ).run.mode;
    expect(run()).toBe("remediate");
    expect(run("Review")).toBe("review");
  });

  it("maps the combined verb onto the remediate-refactor enum value", () => {
    expect(
      buildReportBody(toolState({ lastScanConcerns: [], selectedMode: "RemediateAndRefactor" })).run
        .mode,
    ).toBe("remediate-refactor");
  });

  it("omits run.refactor on a non-refactor run (clean wire on every other mode)", () => {
    const body = buildReportBody(
      toolState({ lastScanConcerns: [concern()], selectedMode: "Remediate" }),
    );
    expect(body.run).not.toHaveProperty("refactor");
  });

  it("carries the keys-free equivalence proof on a proven refactor", () => {
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [],
        selectedMode: "Refactor",
        refactorEquivalence: {
          tree_fingerprint: "the-tree-on-disk",
          equivalent: true,
          resource_set_equivalent: true,
          arg_names_equivalent: true,
          moves_exhaustive: true,
          moves_detected: 3,
          validate_passed: true,
          fmt_clean: true,
          uncovered_moves: [],
          reasons: [],
        },
      }),
    );
    expect(body.run.refactor).toEqual({
      equivalence_verdict: "equivalence-proven",
      proposed_unproven: false,
      moved_block_count: 3,
      uncovered_moves: 0,
    });
  });

  it("never reports a proof the tree has outgrown as proven — it is unverifiable", () => {
    const proof = {
      equivalent: true,
      resource_set_equivalent: true,
      arg_names_equivalent: true,
      moves_exhaustive: true,
      moves_detected: 3,
      validate_passed: true,
      fmt_clean: true,
      uncovered_moves: [],
      reasons: [],
    };
    for (const tree_fingerprint of ["a-tree-from-before-the-edit", undefined]) {
      const body = buildReportBody(
        toolState({
          lastScanConcerns: [],
          selectedMode: "Refactor",
          refactorEquivalence: { ...proof, tree_fingerprint },
        }),
      );
      expect(body.run.refactor?.equivalence_verdict).toBe("equivalence-unverifiable");
    }
  });

  it("reports equivalence-failed with the uncovered-move count when the proof did not hold", () => {
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [],
        selectedMode: "Refactor",
        refactorEquivalence: {
          tree_fingerprint: "the-tree-on-disk",
          equivalent: false,
          resource_set_equivalent: true,
          arg_names_equivalent: true,
          moves_exhaustive: false,
          moves_detected: 2,
          validate_passed: true,
          fmt_clean: true,
          uncovered_moves: [{ from: "aws_s3_bucket.a", to: "module.m.aws_s3_bucket.a" }],
          reasons: ["1 uncovered move"],
        },
      }),
    );
    expect(body.run.refactor).toMatchObject({
      equivalence_verdict: "equivalence-failed",
      proposed_unproven: false,
      uncovered_moves: 1,
    });
  });

  it("reports a b.4 adoption as proposed-unproven (no equivalence proof) — never upgraded", () => {
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [],
        selectedMode: "Refactor",
        refactorProposedUnproven: true,
      }),
    );
    expect(body.run.refactor).toEqual({
      equivalence_verdict: "proposed-unproven",
      proposed_unproven: true,
      moved_block_count: 0,
      uncovered_moves: 0,
    });
  });

  it("forwards the flagged source snippet when the scanner attached one", () => {
    const withCode = concern({ code_snippet: 'cidr_blocks = ["0.0.0.0/0"]' });
    const [finding] = buildReportBody(toolState({ lastScanConcerns: [withCode] })).findings;
    expect(finding?.code_snippet).toBe('cidr_blocks = ["0.0.0.0/0"]');
  });

  it("caps the findings at 2000", () => {
    const many = Array.from({ length: 2500 }, (_, i) =>
      concern({ id: `c${i}`, location: { file: `f${i}.tf`, line: i } }),
    );
    expect(buildReportBody(toolState({ lastScanConcerns: many })).findings).toHaveLength(2000);
  });
});

describe("pullRequestNumber (DASH-1)", () => {
  it("reads the PR number from a merge ref", () => {
    expect(pullRequestNumber("refs/pull/42/merge")).toBe(42);
  });

  it("reads it from a fork's head ref too", () => {
    expect(pullRequestNumber("refs/pull/7/head")).toBe(7);
  });

  it("is undefined on a push or schedule run — there is no PR to attribute it to", () => {
    expect(pullRequestNumber("refs/heads/main")).toBeUndefined();
    expect(pullRequestNumber("refs/tags/v1.2.3")).toBeUndefined();
    expect(pullRequestNumber(undefined)).toBeUndefined();
  });

  it("does not match a branch that merely looks like a PR ref", () => {
    // A branch literally named `pull-requests/9` must not be read as PR 9.
    expect(pullRequestNumber("refs/heads/pull-requests/9")).toBeUndefined();
    expect(pullRequestNumber("refs/pull/notanumber/merge")).toBeUndefined();
    // No trailing segment — not the shape GitHub produces.
    expect(pullRequestNumber("refs/pull/42")).toBeUndefined();
  });
});

describe("buildReportBody — DASH-1 run attribution", () => {
  it("carries the PR number and the PR-scoped mode so the run can be grouped", () => {
    vi.stubEnv("GITHUB_REF", "refs/pull/128/merge");
    const body = buildReportBody(
      toolState({ lastScanConcerns: [concern()], selectedMode: "SummarizePr" }),
    );
    expect(body.run.pr_number).toBe(128);
    // Before DASH-1 this mode was dropped, so the run recorded no mode at all and
    // read as a misconfiguration rather than a PR summary.
    expect(body.run.mode).toBe("summarizepr");
  });

  it("carries no PR number on a push run", () => {
    vi.stubEnv("GITHUB_REF", "refs/heads/main");
    const body = buildReportBody(toolState({ lastScanConcerns: [concern()] }));
    expect(body.run.pr_number).toBeUndefined();
  });

  it("normalises every PR-scoped verb onto a Cloud enum value", () => {
    for (const [engineMode, expected] of [
      ["SummarizePr", "summarizepr"],
      ["IncrementalReview", "incrementalreview"],
      ["AddressReviews", "addressreviews"],
      ["ResolveConflicts", "resolveconflicts"],
      ["Review", "review"],
    ] as const) {
      const body = buildReportBody(
        toolState({ lastScanConcerns: [concern()], selectedMode: engineMode }),
      );
      expect(body.run.mode).toBe(expected);
    }
  });
});

describe("buildReportBody — orphan native skips (SKIP-1)", () => {
  const skip = {
    tool: "checkov",
    rule: "checkov:CKV_AWS_20",
    reason: "legacy bucket, ticket INFRA-41",
    expires: null,
    file: "main.tf",
    line: 7,
  };

  it("reports an orphan skip the dashboard would otherwise never see", () => {
    // The owning scanner drops the finding before it reaches our gate, posture
    // or evidence bundle. Without this the ONLY place an orphan skip existed was
    // a tool result the agent read and threw away.
    const body = buildReportBody(
      toolState({ lastScanConcerns: [concern()], orphanNativeSkips: [skip] }),
    );
    expect(body.orphan_native_skips).toEqual([
      {
        file: "main.tf",
        line: 7,
        tool: "checkov",
        rule: "checkov:CKV_AWS_20",
        reason: "legacy bucket, ticket INFRA-41",
        expires: undefined,
      },
    ]);
  });

  it("sends an EMPTY array when a scan found none — an omitted key would leave the last set stranded", () => {
    // Cloud replaces the repo's set per report. If the run that finally cleans up
    // the last orphan skip omitted the key, the dashboard would keep showing it
    // forever, and the fix would look like it had done nothing.
    const body = buildReportBody(
      toolState({ lastScanConcerns: [concern()], orphanNativeSkips: [] }),
    );
    expect(body.orphan_native_skips).toEqual([]);
  });

  it("omits the key entirely when NO scan ran, so absence is never read as all-clear", () => {
    const body = buildReportBody(toolState({ lastScanConcerns: [concern()] }));
    expect(body.orphan_native_skips).toBeUndefined();
  });

  it("carries an expiry when the directive had one", () => {
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [concern()],
        orphanNativeSkips: [{ ...skip, expires: "2026-12-31" }],
      }),
    );
    expect(body.orphan_native_skips?.[0]?.expires).toBe("2026-12-31");
  });

  it("caps each string, so one oversize directive cannot reject the whole snapshot", () => {
    const body = buildReportBody(
      toolState({
        lastScanConcerns: [concern()],
        orphanNativeSkips: [
          { ...skip, reason: "x".repeat(5000), file: `${"d/".repeat(1000)}main.tf` },
        ],
      }),
    );
    const [wire] = body.orphan_native_skips ?? [];
    expect(wire?.reason.length).toBeLessThanOrEqual(500);
    expect(wire?.reason.endsWith("…")).toBe(true);
    expect(wire?.file.length).toBeLessThanOrEqual(1024);
  });

  it("caps the set so a pathological tree cannot make the report unbounded", () => {
    const many = Array.from({ length: 900 }, (_, i) => ({ ...skip, line: i }));
    expect(
      buildReportBody(toolState({ lastScanConcerns: [concern()], orphanNativeSkips: many }))
        .orphan_native_skips,
    ).toHaveLength(500);
  });
});

describe("reportToCloud", () => {
  it("no-ops with neither an api token nor an OIDC token (pure OSS run)", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    await reportToCloud({
      toolState: toolState({ lastScanConcerns: [concern()] }),
      repo: { owner: "o", name: "r" },
      apiToken: undefined,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to a GitHub Actions OIDC token when no api_token is set", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "");
    vi.mocked(core.getIDToken).mockResolvedValue("eyJ.oidc.jwt");
    const fetchMock = stubFetch();

    await reportToCloud({
      toolState: toolState({ lastScanConcerns: [concern()] }),
      repo: { owner: "acme", name: "infra" },
      apiToken: undefined,
    });

    expect(core.getIDToken).toHaveBeenCalledWith("arkwarden-api");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:3000/api/repo/acme/infra/report");
    expect(init.headers).toMatchObject({ Authorization: "Bearer eyJ.oidc.jwt" });
  });

  it("prefers an explicit api_token over OIDC (never requests an OIDC token)", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    vi.mocked(core.getIDToken).mockResolvedValue("eyJ.oidc.jwt");
    const fetchMock = stubFetch();

    await reportToCloud({
      toolState: toolState({ lastScanConcerns: [concern()] }),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_secret",
    });

    expect(core.getIDToken).not.toHaveBeenCalled();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: "Bearer akw_secret" });
  });

  it("no-ops when the backend is not configured (no API_URL)", async () => {
    vi.stubEnv("API_URL", "");
    const fetchMock = stubFetch();
    await reportToCloud({
      toolState: toolState({ lastScanConcerns: [concern()] }),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no-ops when no scan ran (lastScanConcerns undefined)", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    await reportToCloud({
      toolState: toolState({}),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("POSTs the report with bearer auth to the repo report endpoint", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "");
    const fetchMock = stubFetch();

    await reportToCloud({
      toolState: toolState({ lastScanConcerns: [concern()], selectedMode: "Remediate" }),
      repo: { owner: "acme", name: "infra" },
      apiToken: "akw_secret",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:3000/api/repo/acme/infra/report");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer akw_secret",
      "content-type": "application/json",
    });
    const parsed = sentJson(init);
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.posture).toBe("action-required");
  });

  it("swallows a non-ok response without throwing", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubFetch(401);
    await expect(
      reportToCloud({
        toolState: toolState({ lastScanConcerns: [concern()] }),
        repo: { owner: "o", name: "r" },
        apiToken: "akw_x",
      }),
    ).resolves.toBeUndefined();
  });

  it("reports a clean snapshot when the scan found nothing (empty, not undefined)", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    await reportToCloud({
      toolState: toolState({ lastScanConcerns: [] }),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(sentJson(init).posture).toBe("clean");
  });
});

/**
 * The Cloud's host refuses a request body over 4.5 MB before the route runs, and a report
 * for a large estate is past that as plain JSON, so the report is sent gzipped.
 */
describe("reportToCloud wire — gzip", () => {
  const state = () => toolState({ lastScanConcerns: [concern()] });

  it("sends the JSON gzipped, with the headers that say so, and it round-trips exactly", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    const st = state();

    await reportToCloud({ toolState: st, repo: { owner: "o", name: "r" }, apiToken: "akw_x" });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    const raw = init.body as Uint8Array;
    // the gzip magic number: the bytes on the wire are compressed, not plain JSON
    expect([raw[0], raw[1]]).toEqual([0x1f, 0x8b]);
    const parsed = JSON.parse(gunzipSync(raw).toString("utf8"));
    expect(parsed).toEqual(JSON.parse(JSON.stringify(buildReportBody(st))));
    expect(parsed.findings).toHaveLength(1);
  });

  it("resends the same compressed bytes on a retry", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 502 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await reportToCloud({ toolState: state(), repo: { owner: "o", name: "r" }, apiToken: "akw_x" });

    const bodies = fetchMock.mock.calls.map((c) => (c[1] as RequestInit).body as Uint8Array);
    expect(bodies).toHaveLength(2);
    expect(Buffer.from(bodies[1] as Uint8Array).equals(Buffer.from(bodies[0] as Uint8Array))).toBe(
      true,
    );
  });

  it("refuses a body that is still over 4 MB gzipped, naming its size, and sends nothing", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    // incompressible text, at the per-field caps, across the findings cap
    const noise = (n: number) => randomBytes(n).toString("base64").slice(0, 2000);
    const many = Array.from({ length: 2000 }, (_, i) =>
      concern({
        id: `id${i}`,
        evidence: noise(1600),
        remediation_hint: noise(1600),
        location: { file: noise(300), line: i + 1 },
      }),
    );

    await reportToCloud({
      toolState: toolState({ lastScanConcerns: many }),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /cloud report not sent: the report is \d+ bytes gzipped, against at most 4000000/,
      ),
    );
  });

  it("refuses JSON over 16,000,000 bytes before compressing it, naming the size", () => {
    const huge = { text: "a".repeat(16_000_001) };
    expect(() => encodeReportBody(huge)).toThrow(/\d+ bytes of JSON, against at most 16000000/);
    expect(() => encodeReportBody({ text: "a".repeat(1000) })).not.toThrow();
  });

  it("surfaces a 413 from the Cloud as an error that names the size, without retrying", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch(413);

    await reportToCloud({ toolState: state(), repo: { owner: "o", name: "r" }, apiToken: "akw_x" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(/cloud report rejected \(413\): .*too large.*\d+ bytes gzipped/),
    );
  });
});

/**
 * The report is the ONLY write that creates a run row, and it happens once, at
 * the very end of a run. Without a retry a single 502 lost the run entirely —
 * not a stuck spinner, an absence. These pin the retry AND the idempotency key
 * that makes retrying safe: without the key, a request that timed out after the
 * server committed would be ingested twice.
 */
describe("reportToCloud durability", () => {
  const state = () => toolState({ lastScanConcerns: [concern()] });

  it("retries a 5xx and succeeds on a later attempt", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 502 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await reportToCloud({
      toolState: state(),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a fetch failure", () => new TypeError("fetch failed")],
    ["a reset connection", () => new Error("read ECONNRESET")],
    ["a request timeout", () => new DOMException("The operation timed out.", "TimeoutError")],
    ["an abort", () => new DOMException("aborted", "AbortError")],
  ])("retries %s, which has no status, with the same idempotency key", async (_name, makeError) => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(makeError())
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await reportToCloud({
      toolState: state(),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const keys = fetchMock.mock.calls.map(
      (call) => ((call[1] as RequestInit).headers as Record<string, string>)["idempotency-key"],
    );
    expect(keys[1]).toBe(keys[0]);
  });

  it("does not retry an error that is neither a status nor a network failure", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi.fn().mockRejectedValue(new Error("boom"));
    vi.stubGlobal("fetch", fetchMock);

    await reportToCloud({
      toolState: state(),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resends the SAME idempotency key on every attempt", async () => {
    // The property the Cloud's replay check depends on. A key regenerated per
    // attempt would look like a different report and be ingested again.
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await reportToCloud({
      toolState: state(),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });

    const keys = fetchMock.mock.calls.map(
      (call) => (call[1] as RequestInit).headers as Record<string, string>,
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]?.["idempotency-key"]).toBeTruthy();
    expect(keys[1]?.["idempotency-key"]).toBe(keys[0]?.["idempotency-key"]);
  });

  it("does NOT retry a 4xx — that is a verdict, not a blip", async () => {
    // Retrying a rejected enum or an expired token just repeats the same answer
    // more slowly, and delays the run's exit for nothing.
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi.fn(async () => new Response("nope", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await reportToCloud({
      toolState: state(),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says a 409 means the idempotency key belongs to another repository, and does not retry", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi.fn(
      async () => new Response("idempotency key used by another repository", { status: 409 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(log.warning).mockClear();

    await reportToCloud({
      toolState: state(),
      repo: { owner: "o", name: "r" },
      apiToken: "akw_x",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const warned = vi.mocked(log.warning).mock.calls.flat().join("\n");
    expect(warned).toContain("already used by another repository");
    expect(warned).toContain("nothing was ingested");
  });

  it("gives up after exhausting retries without throwing", async () => {
    // Reporting must never flip an already-successful run to failed.
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = vi.fn(async () => new Response("", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      reportToCloud({
        toolState: state(),
        repo: { owner: "o", name: "r" },
        apiToken: "akw_x",
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("review runs — PR-scoped report", () => {
  const introduced = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      concern: concern({ id: `id${i}`, location: { file: `f${i}.tf`, line: 1 } }),
      address: i % 2 ? null : `aws_s3_bucket.b${i}`,
    }));
  const reviewState = (over: Record<string, unknown> = {}, n = 2) =>
    ({
      reviewOutcome: {
        commentsPosted: 2,
        commentsWithheld: 1,
        suggestionsProven: 1,
        suggestionsUnproven: 0,
        reviewUrl: "https://github.com/acme/infra/pull/42#pullrequestreview-9",
      },
      scanSession: {
        gateVerdict: "fail",
        gateDelta: {
          baseSha: "b".repeat(40),
          headSha: "h".repeat(40),
          introduced: introduced(n),
          resolved: introduced(1),
          unchanged: [],
        },
      },
      ...over,
    }) as unknown as ToolState;

  it("builds no block on a run without a scan delta", () => {
    expect(buildReviewBlock(toolState({ lastScanConcerns: [concern()] }))).toBeUndefined();
  });

  it("carries the delta, the gate and what the review posted", () => {
    expect(buildReviewBlock(reviewState())).toEqual({
      base_sha: "b".repeat(40),
      head_sha: "h".repeat(40),
      introduced: 2,
      resolved: 1,
      unchanged: 0,
      gate: "fail",
      comments_posted: 2,
      comments_withheld: 1,
      suggestions_proven: 1,
      suggestions_unproven: 0,
      review_url: "https://github.com/acme/infra/pull/42#pullrequestreview-9",
      introduced_findings: [
        {
          rule_id: "trivy:AVD-AWS-0088",
          severity: "high",
          file: "f0.tf",
          resource: "aws_s3_bucket.b0",
        },
        { rule_id: "trivy:AVD-AWS-0088", severity: "high", file: "f1.tf" },
      ],
    });
  });

  it("sends gate null when the verdict was never emitted, and caps the list but not the count", () => {
    const block = buildReviewBlock(
      reviewState(
        {
          reviewOutcome: undefined,
          scanSession: { ...reviewState({}, 60).scanSession, gateVerdict: undefined },
        },
        60,
      ),
    );
    expect(block?.gate).toBeNull();
    expect(block?.introduced).toBe(60);
    expect(block?.introduced_findings).toHaveLength(50);
    expect(block?.comments_posted).toBe(0);
    expect(block).not.toHaveProperty("review_url");
  });

  it("drops a review url that is not https rather than sending a block the Cloud rejects", () => {
    const state = reviewState();
    (state.reviewOutcome as { reviewUrl: string }).reviewUrl = "http://evil.test/x";
    expect(buildReviewBlock(state)).not.toHaveProperty("review_url");
  });

  it("reports under terraformcodereview with no findings and no posture", () => {
    vi.stubEnv("GITHUB_REF", "refs/pull/42/merge");
    const block = buildReviewBlock(reviewState());
    const body = buildReviewReportBody(block as NonNullable<typeof block>);
    expect(body.findings).toEqual([]);
    expect(body).not.toHaveProperty("posture");
    expect(body.run).toMatchObject({ mode: "terraformcodereview", pr_number: 42, review: block });
    expect(body.run.model).toBeUndefined();
  });

  it("states the run dimensions on a review report too", () => {
    vi.stubEnv("GITHUB_REF", "refs/pull/42/merge");
    vi.stubEnv("RUNNER_ENVIRONMENT", "self-hosted");
    vi.stubEnv("RUNNER_OS", "Windows");
    const block = buildReviewBlock(reviewState());
    const body = buildReviewReportBody(block as NonNullable<typeof block>, "google/gemini-4-neon", {
      harness: "claude",
      modelSource: "own_key",
    });
    expect(body.run).toMatchObject({
      action_version: packageJson.version,
      harness: "claude-code",
      model_source: "own_key",
      model_provider: "google",
      runner_kind: "self-hosted",
      runner_os: "Windows",
    });
  });

  it("reports the locked provider versions on a review report too", () => {
    const dir = mkdtempSync(join(tmpdir(), "report-providers-"));
    try {
      writeFileSync(
        join(dir, ".terraform.lock.hcl"),
        'provider "registry.terraform.io/hashicorp/azurerm" {\n  version = "5.15.0"\n}\n',
      );
      vi.spyOn(process, "cwd").mockReturnValue(dir);
      const block = buildReviewBlock(reviewState());
      const body = buildReviewReportBody(block as NonNullable<typeof block>, undefined);
      expect(body.run.providers).toEqual([
        { source: "registry.terraform.io/hashicorp/azurerm", version: "5.15.0" },
      ]);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the model on a review report, and posts it on the wire", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const block = buildReviewBlock(reviewState());
    expect(
      buildReviewReportBody(block as NonNullable<typeof block>, "openai/gpt-6.2-sol").run,
    ).toMatchObject({
      model: "openai/gpt-6.2-sol",
    });
    const fetchMock = stubFetch();
    const state = reviewState();
    state.model = "openai/gpt-6.2-sol";
    await reportToCloud({
      toolState: state,
      repo: { owner: "acme", name: "infra" },
      apiToken: "akw_x",
    });
    const posted = sentJson(fetchMock.mock.calls[0]?.[1] as RequestInit);
    expect(posted.run.model).toBe("openai/gpt-6.2-sol");
  });

  it("posts the review report even when the agent ran no scan of its own", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    await reportToCloud({
      toolState: reviewState(),
      repo: { owner: "acme", name: "infra" },
      apiToken: "akw_x",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sent = sentJson(init);
    expect(sent.run.mode).toBe("terraformcodereview");
    expect(sent.run.review.introduced).toBe(2);
    expect(sent.findings).toEqual([]);
  });

  it("sends inconclusive when the gate ran and could not decide, never null or a pass", () => {
    const state = reviewState();
    const session = state.scanSession as ScanSession;
    delete session.gateVerdict;
    session.gateInconclusive = ["trivy did not run"];
    expect(buildReviewBlock(state)?.gate).toBe("inconclusive");
  });

  it("maps the TfReview alias onto the wire mode", () => {
    const body = buildReportBody(toolState({ lastScanConcerns: [], selectedMode: "TfReview" }));
    expect(body.run.mode).toBe("terraformcodereview");
  });
});

describe("runs on a branch — the gate the branch card shows", () => {
  const branchState = (
    session: { [K in keyof ScanSession]?: unknown } = {},
    concerns?: Concern[],
  ) => {
    const all = concerns ?? [
      concern({ id: "a", location: { file: "a.tf", line: 1 } }),
      concern({ id: "b", severity: "low", location: { file: "b.tf", line: 2 } }),
    ];
    return {
      scanSession: {
        lastScanConcerns: [concern()],
        gateConcerns: all,
        // without a baseline every active concern is new
        gateNewConcerns: all.filter((c) => !c.suppression),
        gateVerdict: "fail",
        ...session,
      },
    } as unknown as ToolState;
  };

  const onBranch = () => {
    vi.stubEnv("GITHUB_REF", "refs/heads/main");
    vi.stubEnv("GITHUB_SHA", "c".repeat(40));
  };

  it("states a pass or a fail on a push run, counted against no baseline", () => {
    onBranch();
    const body = buildReportBody(branchState());
    expect(body.run.review).toEqual({
      base_sha: "c".repeat(40),
      head_sha: "c".repeat(40),
      introduced: 2,
      resolved: 0,
      unchanged: 0,
      gate: "fail",
      comments_posted: 0,
      comments_withheld: 0,
      suggestions_proven: 0,
      suggestions_unproven: 0,
      introduced_findings: [
        { rule_id: "trivy:AVD-AWS-0088", severity: "high", file: "a.tf" },
        { rule_id: "trivy:AVD-AWS-0088", severity: "low", file: "b.tf" },
      ],
    });
    expect(buildBranchGateBlock(branchState({ gateVerdict: "pass" }))?.gate).toBe("pass");
  });

  it("states inconclusive when the gate could not decide, not null and not a pass", () => {
    onBranch();
    const body = buildReportBody(
      branchState({ gateVerdict: undefined, gateInconclusive: ["tflint did not run"] }, []),
    );
    expect(body.run.review?.gate).toBe("inconclusive");
    expect(body.run.review?.introduced).toBe(0);
  });

  it("counts what the gate counted as new, and no suppressed finding as unchanged", () => {
    onBranch();
    const known = concern({ id: "a", location: { file: "a.tf", line: 1 } });
    const fresh = concern({ id: "b", location: { file: "b.tf", line: 2 } });
    const hidden = concern({
      id: "c",
      suppression: { source: "inline", reason: "accepted" },
    } as Partial<Concern>);
    const block = buildBranchGateBlock(
      branchState({ gateNewConcerns: [fresh] }, [known, fresh, hidden]),
    );
    expect(block?.introduced).toBe(1);
    expect(block?.unchanged).toBe(1);
    expect(block?.introduced_findings.map((f) => f.file)).toEqual(["b.tf"]);
  });

  it("states nothing when the gate never ran, so it cannot be read as a verdict", () => {
    onBranch();
    expect(buildReportBody(branchState({ gateVerdict: undefined })).run.review).toBeUndefined();
    expect(buildReportBody(branchState({ gateConcerns: undefined })).run.review).toBeUndefined();
    expect(buildReportBody(branchState({ gateNewConcerns: undefined })).run.review).toBeUndefined();
  });

  it("states nothing on a pull request run, where it would read as that PR's review", () => {
    vi.stubEnv("GITHUB_REF", "refs/pull/9/merge");
    vi.stubEnv("GITHUB_SHA", "c".repeat(40));
    expect(buildReportBody(branchState()).run.review).toBeUndefined();
  });

  it("leaves a reviewed pull request to its own block", () => {
    onBranch();
    const delta = { baseSha: "b", headSha: "h", introduced: [], resolved: [], unchanged: [] };
    expect(buildBranchGateBlock(branchState({ gateDelta: delta }))).toBeUndefined();
  });

  it("caps the list but not the count", () => {
    onBranch();
    const many = Array.from({ length: 60 }, (_, i) =>
      concern({ id: `id${i}`, location: { file: `f${i}.tf`, line: 1 } }),
    );
    const block = buildBranchGateBlock(branchState({}, many));
    expect(block?.introduced).toBe(60);
    expect(block?.introduced_findings).toHaveLength(50);
  });
});
