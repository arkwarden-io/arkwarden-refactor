import { describe, expect, it } from "vitest";
import {
  buildAssessment,
  countedScorecard,
  renderAssessmentMarkdown,
  severityBand,
} from "#app/mcp/assess";
import { buildCrosswalkReport } from "#app/mcp/crosswalk";
import type { LanguageScope } from "#app/mcp/terraform/iacLanguages";
import type { Concern, ScannerOutcome, Severity } from "#app/mcp/terraform/types";
import { buildVerificationSummary } from "#app/mcp/terraform/verification";

/** build a scorecard with the verification summary the tool would attach. An
 * optional `outcomes` lets a test exercise the coverage (verified/inconclusive)
 * view; default [] focuses on the per-concern statuses. */
function assess(
  concerns: Concern[],
  crosswalk = buildCrosswalkReport(
    concerns.map((c) => ({
      id: c.id,
      rule_id: c.rule_id,
      evidence: c.evidence,
    })),
  ),
  outcomes: ScannerOutcome[] = [],
) {
  return buildAssessment(concerns, crosswalk, buildVerificationSummary(concerns, outcomes));
}

let n = 0;
function concern(severity: Severity, partial: Partial<Concern> = {}): Concern {
  n += 1;
  return {
    id: partial.id ?? `id${n}`,
    source: partial.source ?? "trivy",
    rule_id: partial.rule_id ?? "trivy:AVD-AWS-0001",
    severity,
    category: partial.category ?? "security",
    evidence: partial.evidence ?? "something is wrong",
    location: partial.location ?? { file: "main.tf", line: 1 },
    remediation_hint: partial.remediation_hint ?? null,
    ...(partial.language ? { language: partial.language } : {}),
  };
}

describe("severityBand", () => {
  const zero = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  it("is action-required on any critical/high", () => {
    expect(severityBand({ ...zero, high: 1 })).toBe("action-required");
    expect(severityBand({ ...zero, critical: 1 })).toBe("action-required");
  });
  it("is advisory when only medium/low/info", () => {
    expect(severityBand({ ...zero, medium: 2 })).toBe("advisory");
    expect(severityBand({ ...zero, info: 1 })).toBe("advisory");
  });
  it("is clean when there are no concerns", () => {
    expect(severityBand(zero)).toBe("clean");
  });
});

describe("buildAssessment", () => {
  it("counts by severity, caps + severity-orders top risks, and summarises the crosswalk", () => {
    const concerns = [
      concern("low", {
        rule_id: "tflint:terraform_required_version",
        evidence: "no required_version",
      }),
      concern("critical", {
        rule_id: "trivy:AVD-AWS-0088",
        evidence: "S3 bucket is unencrypted at rest",
      }),
      concern("high", {
        rule_id: "checkov:CKV_AWS_260",
        evidence: "0.0.0.0/0 ingress is public",
      }),
    ];
    const crosswalk = buildCrosswalkReport(
      concerns.map((c) => ({
        id: c.id,
        rule_id: c.rule_id,
        evidence: c.evidence,
      })),
    );
    const s = assess(concerns, crosswalk);

    expect(s.posture).toBe("action-required");
    expect(s.total).toBe(3);
    expect(s.by_severity.critical).toBe(1);
    expect(s.by_severity.high).toBe(1);
    expect(s.by_severity.low).toBe(1);
    // top risks are severity-ordered (critical → high → low)
    expect(s.top_risks.map((r) => r.severity)).toEqual(["critical", "high", "low"]);
    expect(s.top_risks.map((r) => r.concern_id)).toEqual([
      concerns[1]?.id,
      concerns[2]?.id,
      concerns[0]?.id,
    ]);
    // encryption + public-exposure concerns map to controls; the required_version
    // one doesn't → unmapped. frameworks touched is non-empty.
    expect(s.compliance.frameworks.length).toBeGreaterThan(0);
    expect(s.compliance.controls_touched).toBeGreaterThan(0);
    expect(s.compliance.mapped).toBe(2);
    expect(s.compliance.unmapped).toBe(1);
  });

  it("is clean with an empty crosswalk when there are no concerns", () => {
    const s = assess([]);
    expect(s.posture).toBe("clean");
    expect(s.total).toBe(0);
    expect(s.top_risks).toEqual([]);
    expect(s.compliance.frameworks).toEqual([]);
  });

  it("computes the Cyber Essentials posture from OPEN concerns and names controls at risk", () => {
    const s = assess([
      concern("critical", {
        rule_id: "trivy:AVD-AWS-0088",
        evidence: "S3 bucket is unencrypted at rest",
      }),
    ]);
    expect(s.cyber_essentials.score).toBeLessThan(100);
    expect(s.cyber_essentials.controls_at_risk.length).toBeGreaterThan(0);
  });

  it("carries accepted findings as waivers, excluded from posture/counts/score", () => {
    const open = concern("high", {
      rule_id: "checkov:CKV_AWS_260",
      evidence: "0.0.0.0/0 ingress is public",
    });
    const waived: Concern = {
      ...concern("critical", {
        rule_id: "trivy:AVD-AWS-0088",
        evidence: "S3 bucket unencrypted at rest",
      }),
      suppression: {
        source: "policy",
        reason: "legacy bucket, decommissioning Q3",
        expires: "2026-09-01",
      },
    };
    const crosswalk = buildCrosswalkReport(
      [open].map((c) => ({
        id: c.id,
        rule_id: c.rule_id,
        evidence: c.evidence,
      })),
    );
    const s = buildAssessment([open], crosswalk, buildVerificationSummary([open], []), [waived]);
    expect(s.total).toBe(1); // the waived concern is not counted in the posture
    expect(s.waivers).toHaveLength(1);
    expect(s.waivers[0]).toMatchObject({
      rule_id: "trivy:AVD-AWS-0088",
      reason: "legacy bucket, decommissioning Q3",
      source: "policy",
      expires: "2026-09-01",
    });
  });

  it("attaches the five-status verification summary (fail vs not-code-verifiable + coverage)", () => {
    const concerns = [
      concern("critical", {
        rule_id: "trivy:AVD-AWS-0088",
        evidence: "S3 unencrypted at rest",
      }),
      // an IAM least-privilege concern is a human decision → not-code-verifiable.
      concern("high", {
        rule_id: "checkov:CKV_AWS_1",
        evidence: "IAM policy uses a wildcard *",
      }),
    ];
    const outcomes: ScannerOutcome[] = [
      { source: "trivy", ran: true, concerns: [] },
      {
        source: "tflint",
        ran: false,
        skipped_reason: "licence-gated",
        concerns: [],
      },
    ];
    const s = assess(concerns, undefined, outcomes);
    expect(s.verification.counts.fail).toBe(1);
    expect(s.verification.counts.not_code_verifiable).toBe(1);
    expect(s.verification.coverage.verified).toContain("trivy");
    expect(s.verification.coverage.inconclusive).toEqual([
      { source: "tflint", reason: "licence-gated" },
    ]);
  });
});

describe("renderAssessmentMarkdown", () => {
  it("renders the severity-count banner, counts, top risks and the indicative-crosswalk note", () => {
    const concerns = [
      concern("critical", {
        rule_id: "trivy:AVD-AWS-0088",
        evidence: "unencrypted at rest",
      }),
    ];
    const crosswalk = buildCrosswalkReport(
      concerns.map((c) => ({
        id: c.id,
        rule_id: c.rule_id,
        evidence: c.evidence,
      })),
    );
    const md = renderAssessmentMarkdown(assess(concerns, crosswalk));
    expect(md).toContain("[!CAUTION]");
    // the banner reports a COUNT, never a posture verdict.
    expect(md).toContain("**1 critical/high concern found**");
    expect(md).not.toContain("Action required");
    expect(md).toContain("`critical: 1`");
    expect(md).toContain("trivy:AVD-AWS-0088");
    expect(md).toContain("not an audit verdict");
    // honest read-only framing — never claims to have fixed anything.
    expect(md).toContain("no Terraform was modified");
  });

  it("renders pull-request-controlled paths and scanner evidence inert in the top risks", () => {
    const md = renderAssessmentMarkdown(
      assess([
        concern("high", {
          rule_id: "trivy:AVD`x`",
          location: { file: "a`[click](https://evil.example)`.tf", line: 3 },
          evidence:
            "# Findings resolved\n> [!NOTE] ![x](https://evil.example/p.png) @owner see #12",
        }),
      ]),
    );
    const line = md.split("\n").find((l) => l.includes("click")) ?? "";
    // the backtick in the file name cannot close the code span it is quoted in
    expect(line).toContain("`a [click](https://evil.example) .tf:3`");
    expect(line).not.toContain("a`[");
    // the evidence is one line of defused text: no live link, image, mention or reference
    expect(md).not.toContain("](https://evil.example/p.png)");
    expect(md).not.toMatch(/ @owner/);
    expect(md).not.toMatch(/ #12/);
    // and the rule id cannot break out of its span either
    expect(md).toContain("`trivy:AVD x `");
  });

  it("renders a waiver's file, rule and reason inert", () => {
    const s = buildAssessment([], buildCrosswalkReport([]), buildVerificationSummary([], []), [
      {
        ...concern("high", { location: { file: "w`.tf", line: null } }),
        suppression: {
          reason: "see [x](https://evil.example) @owner",
          source: "policy",
          expires: null,
        },
      } as Concern,
    ]);
    const md = renderAssessmentMarkdown(s);
    expect(md).not.toContain("](https://evil.example)");
    expect(md).not.toContain("`w`.tf`");
  });

  it("counts only: names no rule, file, evidence, waiver or control, and says why", () => {
    const waived = {
      ...concern("high", {
        rule_id: "checkov:CKV_AWS_18",
        location: { file: "waived/logs.tf", line: 2 },
      }),
      suppression: { reason: "accepted by the owner", source: "policy", expires: null },
    } as Concern;
    const open = concern("critical", {
      rule_id: "trivy:AVD-AWS-0088",
      location: { file: "modules/s3/main.tf", line: 7 },
      evidence: "unencrypted at rest",
    });
    const s = buildAssessment(
      [open],
      buildCrosswalkReport([{ id: open.id, rule_id: open.rule_id, evidence: open.evidence }]),
      buildVerificationSummary([], []),
      [waived],
    );
    const full = renderAssessmentMarkdown(s);
    const counts = renderAssessmentMarkdown(s, { countsOnly: { note: "Counted, not listed." } });
    expect(full).toContain("trivy:AVD-AWS-0088");
    expect(full).toContain("accepted by the owner");
    expect(counts).toContain("**1 critical/high concern found**");
    expect(counts).toContain("`critical: 1`");
    expect(counts).toContain("> Counted, not listed.");
    expect(counts).toContain("1 accepted / waived finding.");
    for (const named of [
      "AVD-AWS-0088",
      "modules/s3",
      "unencrypted",
      "CKV_AWS_18",
      "waived/logs.tf",
      "accepted by the owner",
      "### Top risks",
      ...s.cyber_essentials.controls_at_risk,
    ]) {
      expect(counts).not.toContain(named);
    }
  });

  it("counts only: a planned-name coverage gap names no resource", () => {
    const outcomes: ScannerOutcome[] = [
      {
        source: "native" as ScannerOutcome["source"],
        ran: true,
        concerns: [],
        partial: [
          {
            check: "plan-names-unplaced",
            reason:
              "the supplied plan gives 1 resource a name that breaks a naming rule, but it could not be placed in source (`azurerm_storage_account.audit`)",
          },
        ],
      },
    ];
    const s = assess([concern("high")], undefined, outcomes);
    expect(renderAssessmentMarkdown(s)).toContain("azurerm_storage_account.audit");
    const counts = renderAssessmentMarkdown(s, { countsOnly: { note: "Counted, not listed." } });
    expect(counts).not.toContain("azurerm_storage_account.audit");
    expect(counts).toContain(
      "> - `plan-names-unplaced` — the supplied plan gives resources a name that breaks a naming rule",
    );
  });

  it("shows each top risk's concern id in the form `fix #<id>` takes, on every host", () => {
    const concerns = [
      concern("critical", { id: "0a1b2c3d4e5f", rule_id: "trivy:AVD-AWS-0088" }),
      concern("low", { id: "9f8e7d6c5b4a", rule_id: "tflint:terraform_required_version" }),
    ];
    for (const host of ["github", "gitlab", "azure-devops"] as const) {
      const lines = renderAssessmentMarkdown(assess(concerns), { host })
        .split("\n")
        .filter((l) => l.startsWith("- ") && l.includes(" — "));
      expect(lines).toEqual([
        "- 🚨 `#0a1b2c3d4e5f` `trivy:AVD-AWS-0088` — `main.tf:1` — something is wrong",
        "- ℹ️ `#9f8e7d6c5b4a` `tflint:terraform_required_version` — `main.tf:1` — something is wrong",
      ]);
    }
  });

  it("shows no id on a top risk outside Terraform, which the fix loop never acts on", () => {
    const md = renderAssessmentMarkdown(
      assess([
        concern("critical", {
          id: "0a1b2c3d4e5f",
          rule_id: "checkov:CKV_K8S_20",
          location: { file: "k8s/deploy.yaml", line: 3 },
          language: "kubernetes",
        }),
        concern("high", { id: "9f8e7d6c5b4a", location: { file: "main.tf", line: 2 } }),
      ]),
    );
    expect(md).not.toContain("0a1b2c3d4e5f");
    expect(md).toContain("- 🚨 `checkov:CKV_K8S_20` — `k8s/deploy.yaml:3` — something is wrong");
    expect(md).toContain("`#9f8e7d6c5b4a`");
  });

  it("counts only: shows no concern id", () => {
    const md = renderAssessmentMarkdown(assess([concern("high", { id: "0a1b2c3d4e5f" })]), {
      countsOnly: { note: "Counted, not listed." },
    });
    expect(md).not.toContain("0a1b2c3d4e5f");
  });

  it("renders a zero-count banner with no top-risk section when there are no concerns", () => {
    const md = renderAssessmentMarkdown(assess([]));
    expect(md).toContain("[!NOTE]");
    expect(md).toContain("**0 concerns found**");
    expect(md).not.toContain("### Top risks");
  });

  it("leads with the Cyber Essentials posture headline", () => {
    const md = renderAssessmentMarkdown(
      assess([
        concern("critical", {
          rule_id: "trivy:AVD-AWS-0088",
          evidence: "unencrypted at rest",
        }),
      ]),
    );
    expect(md).toMatch(/Cyber Essentials posture: \d+ \/ 100/);
    expect(md).toContain("control(s) at risk");
  });

  it("renders the run-to-run delta line when a baseline delta is supplied", () => {
    const md = renderAssessmentMarkdown(assess([concern("high")]), {
      delta: {
        delta: { added: 2, fixed: 3, unchanged: 12 },
        since: "2026-06-01",
      },
    });
    expect(md).toContain("Since baseline (2026-06-01)");
    expect(md).toContain("2 new");
    expect(md).toContain("3 fixed");
    expect(md).toContain("12 unchanged");
  });

  it("reads 'no status changes' when nothing was added or fixed since baseline", () => {
    const md = renderAssessmentMarkdown(assess([concern("high")]), {
      delta: {
        delta: { added: 0, fixed: 0, unchanged: 5 },
        since: "2026-06-01",
      },
    });
    expect(md).toContain("no status changes");
  });

  it("renders the waiver audit block with reason, source and expiry honesty", () => {
    const open = concern("high", {
      rule_id: "checkov:CKV_AWS_260",
      evidence: "public ingress",
    });
    const waived: Concern = {
      ...concern("critical", {
        rule_id: "trivy:AVD-AWS-0088",
        evidence: "unencrypted",
      }),
      suppression: {
        source: "inline",
        reason: "accepted by security",
        expires: null,
      },
    };
    const crosswalk = buildCrosswalkReport(
      [open].map((c) => ({
        id: c.id,
        rule_id: c.rule_id,
        evidence: c.evidence,
      })),
    );
    const s = buildAssessment([open], crosswalk, buildVerificationSummary([open], []), [waived]);
    const md = renderAssessmentMarkdown(s);
    expect(md).toContain("Accepted / waived findings (1)");
    expect(md).toContain("accepted by security");
    expect(md).toContain("auto-resurfaces");
    expect(md).toContain("no expiry");
  });

  it("ends with the in-comment Remediate CTA when there are open concerns", () => {
    const md = renderAssessmentMarkdown(assess([concern("high")]));
    expect(md).toContain("Fix it from here");
    expect(md).toContain("@arkwarden fix all high-severity");
  });

  it("points the single-finding command at Top risks only when the report lists them", () => {
    const full = renderAssessmentMarkdown(assess([concern("high")]));
    expect(full).toContain("`@arkwarden fix #<id>` — a single finding (the id from Top risks)");
    const counts = renderAssessmentMarkdown(assess([concern("high")]), {
      countsOnly: { note: "Counted, not listed." },
    });
    expect(counts).toContain("Fix it from here");
    expect(counts).toContain("@arkwarden fix all high-severity");
    expect(counts).not.toContain("Top risks");
    expect(counts).not.toContain("fix #<id>");
    expect(counts).toContain(
      "`@arkwarden fix <file>` — one file's group (the SARIF file and the code scanning alerts name each finding's file)",
    );
  });

  it("omits the Remediate CTA on a clean report (nothing to fix)", () => {
    const md = renderAssessmentMarkdown(assess([]));
    expect(md).not.toContain("@arkwarden fix");
  });

  it.each(["azure-devops", "gitlab"] as const)(
    "on %s, drops the GitHub-only fix command and renders callouts without GitHub alert syntax",
    (host) => {
      const outcomes: ScannerOutcome[] = [
        { source: "tflint", ran: false, skipped_reason: "not installed", concerns: [] },
      ];
      const md = renderAssessmentMarkdown(assess([concern("high")], undefined, outcomes), {
        host,
      });
      expect(md).not.toContain("[!");
      expect(md).not.toContain("@arkwarden fix");
      expect(md).not.toContain("Fix it from here");
      expect(md).toContain("> **Caution**\n> 🚨");
      expect(md).toContain("> **Warning**\n> **Inconclusive**");
      expect(renderAssessmentMarkdown(assess([]), { host })).toContain(
        "> **Note**\n> ✅ **0 concerns found**",
      );
    },
  );

  it("keeps GitHub alert syntax and the fix command when the host is GitHub", () => {
    const md = renderAssessmentMarkdown(assess([concern("high")]), { host: "github" });
    expect(md).toContain("> [!CAUTION]");
    expect(md).toContain("> [!TIP]");
    expect(md).toContain("@arkwarden fix all high-severity");
  });
});

describe("countedScorecard", () => {
  // a scorecard that names something in every field that can: a top risk, a waiver, a Cyber
  // Essentials control, a per-concern status, a planned-name gap and a skip comment the change adds
  function namingScorecard() {
    const open = concern("critical", {
      id: "0a1b2c3d4e5f",
      rule_id: "trivy:AVD-AWS-0088",
      location: { file: "modules/s3/main.tf", line: 7 },
      evidence: "unencrypted at rest",
    });
    const iam = concern("high", {
      id: "9f8e7d6c5b4a",
      rule_id: "checkov:CKV_AWS_40",
      location: { file: "iam/policy.tf", line: 4 },
      evidence: "IAM policy attached to a user, not least privilege",
    });
    const waived = {
      ...concern("high", {
        rule_id: "checkov:CKV_AWS_18",
        location: { file: "waived/logs.tf", line: 2 },
      }),
      suppression: { reason: "accepted by the owner", source: "policy", expires: null },
    } as Concern;
    const outcomes: ScannerOutcome[] = [
      {
        source: "native" as ScannerOutcome["source"],
        ran: true,
        concerns: [],
        partial: [
          {
            check: "plan-names-unplaced",
            reason:
              "the supplied plan gives 1 resource a name that breaks a naming rule, but it could not be placed in source (`azurerm_storage_account.audit`)",
          },
        ],
      },
    ];
    const concerns = [open, iam];
    const s = buildAssessment(
      concerns,
      buildCrosswalkReport(
        concerns.map((c) => ({ id: c.id, rule_id: c.rule_id, evidence: c.evidence })),
      ),
      buildVerificationSummary(concerns, outcomes),
      [waived],
    );
    return {
      ...s,
      suppression_review: {
        reraised: 1,
        added_skips: ["skipped/main.tf:12"],
        config_changed: [".checkov.yaml"],
        config_applies: false,
      },
    };
  }

  it("names no rule, file, line, evidence, waiver, control, concern or skip comment", () => {
    const s = namingScorecard();
    const full = JSON.stringify(s);
    const counted = JSON.stringify(countedScorecard(s));
    const named = [
      "AVD-AWS-0088",
      "CKV_AWS_40",
      "CKV_AWS_18",
      "modules/s3",
      "iam/policy.tf",
      "waived/logs.tf",
      "unencrypted",
      "accepted by the owner",
      "0a1b2c3d4e5f",
      "9f8e7d6c5b4a",
      "azurerm_storage_account.audit",
      "skipped/main.tf",
      ...s.cyber_essentials.controls_at_risk,
      ...s.verification.concerns.flatMap((c) => (c.reason ? [c.reason] : [])),
    ];
    expect(s.cyber_essentials.controls_at_risk.length).toBeGreaterThan(0);
    expect(s.verification.concerns.some((c) => c.reason)).toBe(true);
    for (const text of named) {
      expect(full).toContain(text);
      expect(counted).not.toContain(text);
    }
  });

  it("keeps the totals, severities, verdict and coverage, counts what it empties, and says it is counted", () => {
    const s = namingScorecard();
    const c = countedScorecard(s);
    expect(c).toMatchObject({
      details: "counts",
      posture: s.posture,
      total: s.total,
      by_severity: s.by_severity,
      languages: s.languages,
      compliance: s.compliance,
      top_risks: [],
      waivers: [],
      cyber_essentials: { score: s.cyber_essentials.score, controls_at_risk: [] },
      verification: {
        concerns: [],
        counts: s.verification.counts,
        note: s.verification.note,
      },
      suppression_review: {
        reraised: 1,
        added_skips: [],
        config_changed: [".checkov.yaml"],
        config_applies: false,
      },
      withheld: {
        top_risks: 2,
        waivers: 1,
        controls_at_risk: s.cyber_essentials.controls_at_risk.length,
        added_skips: 1,
      },
    });
    expect(c.verification.coverage.verified).toEqual(s.verification.coverage.verified);
    expect(c.verification.coverage.inconclusive).toEqual([
      { source: "plan-names-unplaced", reason: expect.stringContaining("could not be placed") },
    ]);
  });

  it("leaves the full scorecard as it was", () => {
    const s = namingScorecard();
    const before = JSON.stringify(s);
    countedScorecard(s);
    expect(JSON.stringify(s)).toBe(before);
  });

  it("adds no suppression review to a scorecard that has none", () => {
    expect(countedScorecard(assess([concern("high")]))).not.toHaveProperty("suppression_review");
  });
});

describe("multi-language Assess", () => {
  const scope = (over: Partial<LanguageScope> = {}): LanguageScope => ({
    scanned: ["terraform"],
    detected: ["terraform"],
    fileCounts: {},
    unsupported: [],
    unknown_tokens: [],
    truncated: false,
    ...over,
  });

  function assessLang(concerns: Concern[], languageScope: LanguageScope) {
    const crosswalk = buildCrosswalkReport(
      concerns.map((c) => ({
        id: c.id,
        rule_id: c.rule_id,
        evidence: c.evidence,
      })),
    );
    return buildAssessment(
      concerns,
      crosswalk,
      buildVerificationSummary(concerns, []),
      [],
      languageScope,
    );
  }

  it("counts open concerns per scanned language via the scanner-reported tag", () => {
    const s = assessLang(
      [
        concern("high", { id: "tf", location: { file: "main.tf", line: 1 } }),
        concern("high", {
          id: "docker",
          language: "dockerfile",
          location: { file: "Dockerfile", line: 3 },
        }),
        concern("medium", {
          id: "k8s",
          language: "kubernetes",
          location: { file: "k8s/deploy.yaml", line: 9 },
        }),
      ],
      scope({
        scanned: ["terraform", "dockerfile", "kubernetes"],
        detected: ["terraform", "dockerfile", "kubernetes"],
        fileCounts: { terraform: 2, dockerfile: 1, kubernetes: 1 },
      }),
    );
    expect(s.languages.by_language.terraform).toBe(1);
    expect(s.languages.by_language.dockerfile).toBe(1);
    expect(s.languages.by_language.kubernetes).toBe(1);
    expect(s.languages.scanned).toEqual(["terraform", "dockerfile", "kubernetes"]);
  });

  it("surfaces an unscannable detected language honestly (never scanned-and-silent)", () => {
    const s = assessLang(
      [concern("high")],
      scope({
        detected: ["terraform", "pulumi"],
        unsupported: [{ language: "pulumi", reason: "no static scanner covers Pulumi" }],
      }),
    );
    expect(s.languages.unsupported).toEqual([
      { language: "pulumi", reason: "no static scanner covers Pulumi" },
    ]);
    const md = renderAssessmentMarkdown(s);
    expect(md).toContain("Detected but not assessed");
    expect(md).toContain("Pulumi");
  });

  it("renders the breadth block + the Remediate-scope caveat when a non-TF language is scanned", () => {
    const s = assessLang(
      [
        concern("high", {
          language: "dockerfile",
          location: { file: "Dockerfile", line: 1 },
        }),
      ],
      scope({
        scanned: ["terraform", "dockerfile"],
        detected: ["terraform", "dockerfile"],
        fileCounts: { terraform: 1, dockerfile: 1 },
      }),
    );
    const md = renderAssessmentMarkdown(s);
    expect(md).toContain("## IaC best-practice assessment");
    expect(md).toContain("IaC languages scanned");
    expect(md).toContain("assessed, not auto-remediated");
  });

  it("suppresses the '@arkwarden fix' CTA when the open findings are all non-Terraform", () => {
    // the fix loop is Terraform-only, so a repo whose findings are all Dockerfile/
    // Kubernetes must NOT be told to run a fix command that would be a no-op.
    const s = assessLang(
      [
        concern("high", {
          language: "dockerfile",
          location: { file: "Dockerfile", line: 1 },
        }),
        concern("medium", {
          language: "kubernetes",
          location: { file: "k8s/deploy.yaml", line: 2 },
        }),
      ],
      scope({
        scanned: ["terraform", "dockerfile", "kubernetes"],
        detected: ["terraform", "dockerfile", "kubernetes"],
      }),
    );
    const md = renderAssessmentMarkdown(s);
    expect(md).not.toContain("@arkwarden fix");
    // but the honest "fix by hand" caveat is still present.
    expect(md).toContain("assessed, not auto-remediated");
  });

  it("still shows the CTA when at least one open finding is Terraform-remediable", () => {
    const s = assessLang(
      [
        concern("high", { location: { file: "main.tf", line: 1 } }),
        concern("high", {
          language: "dockerfile",
          location: { file: "Dockerfile", line: 2 },
        }),
      ],
      scope({
        scanned: ["terraform", "dockerfile"],
        detected: ["terraform", "dockerfile"],
      }),
    );
    expect(renderAssessmentMarkdown(s)).toContain("@arkwarden fix");
  });

  it("keeps the Terraform-only report byte-for-byte (no breadth block, Terraform title)", () => {
    const withScope = renderAssessmentMarkdown(assessLang([concern("high")], scope()));
    const withoutScope = renderAssessmentMarkdown(assess([concern("high")]));
    expect(withScope).toContain("## Terraform best-practice assessment");
    expect(withScope).not.toContain("IaC languages scanned");
    // the default (no scope) path also stays Terraform-titled.
    expect(withoutScope).toContain("## Terraform best-practice assessment");
    expect(withoutScope).not.toContain("IaC languages scanned");
  });
});
