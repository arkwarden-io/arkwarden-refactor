/**
 * `terraform/decisions.ts` — grouping, batching, autonomy, refusal, confidence,
 * co-location and preventive controls. Migrated verbatim from the
 * `mcp/terraform.test.ts` monolith (E12).
 */

import { describe, expect, it } from "vitest";
import {
  annotateGroups,
  buildRefusalReport,
  classifyAutonomy,
  classifyRefusal,
  clusterByLocation,
  computeConfidence,
  groupConcerns,
  groupConcernsByRule,
  planBatches,
  preventiveControlFor,
  ruleDocUrl,
  shouldSuggestInline,
} from "#app/mcp/terraform/decisions";
import { NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import type { Concern } from "#app/mcp/terraform/types";

describe("groupConcerns (Bug 2 — one scoped group per file)", () => {
  const concern = (file: string, severity: Concern["severity"], rule_id: string): Concern => ({
    id: `${rule_id}|${file}`,
    source: "trivy",
    rule_id,
    severity,
    category: "security",
    evidence: "x",
    location: { file, line: 1 },
    remediation_hint: null,
  });

  it("groups by file, ranks groups by max severity, and collects ids + rules", () => {
    const groups = groupConcerns([
      concern("main.tf", "low", "tflint:a"),
      concern("main.tf", "high", "trivy:b"),
      concern("vpc.tf", "medium", "trivy:c"),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ file: "main.tf", severity: "high", concern_count: 2 });
    expect(groups[1]).toMatchObject({ file: "vpc.tf", severity: "medium", concern_count: 1 });
    expect(groups[0]!.rule_ids).toEqual(["tflint:a", "trivy:b"]);
    expect(groups[0]!.concern_ids).toHaveLength(2);
  });

  it("gives a stable group id for the same file (idempotent branch key)", () => {
    const a = groupConcerns([concern("main.tf", "low", "x")])[0]!;
    const b = groupConcerns([concern("main.tf", "high", "y")])[0]!;
    expect(a.id).toBe(b.id);
  });
});

describe("groupConcernsByRule (one group per rule across files)", () => {
  const concern = (file: string, severity: Concern["severity"], rule_id: string): Concern => ({
    id: `${rule_id}|${file}`,
    source: "trivy",
    rule_id,
    severity,
    category: "security",
    evidence: "x",
    location: { file, line: 1 },
    remediation_hint: null,
  });

  it("groups a single rule's concerns across all files into one group", () => {
    const groups = groupConcernsByRule([
      concern("a.tf", "low", "tflint:missing_tags"),
      concern("b.tf", "low", "tflint:missing_tags"),
      concern("c.tf", "high", "trivy:AVD-1"),
    ]);
    expect(groups).toHaveLength(2);
    const tagGroup = groups.find((g) => g.rule_ids[0] === "tflint:missing_tags")!;
    expect(tagGroup.grouping).toBe("rule");
    expect(tagGroup.files).toEqual(["a.tf", "b.tf"]);
    expect(tagGroup.concern_count).toBe(2);
    expect(tagGroup.file).toBe("2 files");
  });

  it("uses the single filename as the label when a rule fires in one file", () => {
    const [g] = groupConcernsByRule([concern("only.tf", "low", "tflint:x")]);
    expect(g!.file).toBe("only.tf");
    expect(g!.files).toEqual(["only.tf"]);
  });

  // `fix rule <id>` selects "the group whose rule_ids include <id>", and the
  // docs tell people to type the scanner's own name for a formatting sweep. A
  // group advertising only the namespaced id makes that command match nothing.
  it("advertises the namespaced, bare and scanner-name forms of the rule", () => {
    const fmt: Concern = {
      id: "f1",
      source: "terraform-fmt",
      rule_id: "terraform-fmt:unformatted",
      severity: "low",
      category: "style",
      evidence: "x",
      location: { file: "main.tf", line: null },
      remediation_hint: null,
    };
    const [g] = groupConcernsByRule([fmt]);
    // the canonical id stays first — it is what a PR body should print.
    expect(g!.rule_ids[0]).toBe("terraform-fmt:unformatted");
    expect(g!.rule_ids).toContain("terraform-fmt");
    expect(g!.rule_ids).toContain("unformatted");
    // and nothing beyond the three real forms.
    expect(g!.rule_ids).not.toContain("terraform_fmt");
    expect(g!.rule_ids).toHaveLength(3);
  });

  it("leaves an un-namespaced rule id alone", () => {
    const [g] = groupConcernsByRule([concern("a.tf", "low", "AVD-1")]);
    expect(g!.rule_ids).toEqual(["AVD-1"]);
  });

  it("gives a stable, rule-derived group id distinct from the by-file id", () => {
    const byRule = groupConcernsByRule([concern("a.tf", "low", "tflint:x")])[0]!;
    const byFile = groupConcerns([concern("a.tf", "low", "tflint:x")])[0]!;
    expect(byRule.id).not.toBe(byFile.id);
    // same rule → same id regardless of which files it spans
    const again = groupConcernsByRule([
      concern("a.tf", "low", "tflint:x"),
      concern("z.tf", "low", "tflint:x"),
    ])[0]!;
    expect(again.id).toBe(byRule.id);
  });
});

describe("annotateGroups (autonomy by concern membership, both groupings)", () => {
  const concern = (
    id: string,
    file: string,
    severity: Concern["severity"],
    category: Concern["category"],
  ): Concern => ({
    id,
    source: "trivy",
    rule_id: "trivy:r",
    severity,
    category,
    evidence: "x",
    location: { file, line: 1 },
    remediation_hint: null,
  });

  it("escalates a by-rule group whose concerns include a high security finding", () => {
    const all = [
      concern("1", "a.tf", "high", "security"),
      concern("2", "b.tf", "high", "security"),
    ];
    const groups = groupConcernsByRule(all);
    const annotated = annotateGroups(groups, all, "high");
    expect(annotated[0]!.autonomy).toBe("needs-human");
  });

  it("marks a low-severity style group auto", () => {
    const all = [concern("1", "a.tf", "low", "style")];
    expect(annotateGroups(groupConcerns(all), all, "high")[0]!.autonomy).toBe("auto");
  });
});

describe("planBatches (atomic vs batched PRs)", () => {
  const grp = (id: string, severity: Concern["severity"], autonomy: "auto" | "needs-human") => ({
    id,
    file: `${id}.tf`,
    severity,
    concern_count: 1,
    rule_ids: ["r"],
    concern_ids: [id],
    autonomy,
  });

  it("batches low/info auto groups and isolates the rest", () => {
    const plan = planBatches([
      grp("a", "low", "auto"),
      grp("b", "info", "auto"),
      grp("c", "high", "auto"), // higher severity → isolated
      grp("d", "low", "needs-human"), // escalated → isolated even though low
    ]);
    expect(plan.batchable).toEqual(["a", "b"]);
    expect(plan.isolated).toEqual(["c", "d"]);
    expect(plan.batch_branch).toMatch(/^remediate\/batch-[0-9a-f]{12}$/);
  });

  it("does not create a batch branch for fewer than two batchable groups", () => {
    expect(
      planBatches([grp("a", "low", "auto"), grp("c", "high", "auto")]).batch_branch,
    ).toBeNull();
  });

  it("is deterministic for the same member set regardless of order", () => {
    const a = planBatches([grp("x", "low", "auto"), grp("y", "info", "auto")]).batch_branch;
    const b = planBatches([grp("y", "info", "auto"), grp("x", "low", "auto")]).batch_branch;
    expect(a).toBe(b);
  });
});

describe("ruleDocUrl", () => {
  const c = (rule_id: string, remediation_hint: string | null) => ({ rule_id, remediation_hint });

  it("prefers an explicit URL remediation_hint", () => {
    expect(ruleDocUrl(c("checkov:CKV_AWS_18", "https://docs.example/ckv"))).toBe(
      "https://docs.example/ckv",
    );
  });

  it("derives the Aqua AVD page for a trivy rule with no hint URL", () => {
    expect(ruleDocUrl(c("trivy:AVD-AWS-0088", null))).toBe(
      "https://avd.aquasec.com/misconfig/avd-aws-0088",
    );
  });

  it("derives the same page from trivy ≥0.7x's unprefixed id", () => {
    expect(ruleDocUrl(c("trivy:AZU-0047", null))).toBe(
      "https://avd.aquasec.com/misconfig/avd-azu-0047",
    );
  });

  it("returns null when there is no URL hint and no known pattern", () => {
    expect(ruleDocUrl(c("checkov:CKV_AWS_18", "enable encryption"))).toBeNull();
    expect(ruleDocUrl(c("terraform-fmt:unformatted", null))).toBeNull();
  });
});

describe("classifyAutonomy", () => {
  const c = (severity: Concern["severity"], category: Concern["category"]) => ({
    severity,
    category,
  });

  it("auto-fixes trivial style/correctness findings", () => {
    const d = classifyAutonomy([c("low", "style"), c("medium", "correctness")]);
    expect(d.autonomy).toBe("auto");
    expect(d.reasons).toEqual([]);
  });

  it("escalates a high/critical security finding (default threshold high)", () => {
    expect(classifyAutonomy([c("high", "security")]).autonomy).toBe("needs-human");
    expect(classifyAutonomy([c("critical", "security")]).autonomy).toBe("needs-human");
  });

  it("does NOT escalate a medium/low security finding at the default threshold", () => {
    expect(classifyAutonomy([c("medium", "security")]).autonomy).toBe("auto");
    expect(classifyAutonomy([c("low", "security")]).autonomy).toBe("auto");
  });

  it("respects a lowered threshold", () => {
    expect(classifyAutonomy([c("medium", "security")], "medium").autonomy).toBe("needs-human");
  });

  it("a non-security finding never escalates on severity alone", () => {
    expect(classifyAutonomy([c("critical", "correctness")]).autonomy).toBe("auto");
  });

  it("a high blast radius escalates regardless of severity (override)", () => {
    const d = classifyAutonomy([c("low", "style")], "high", "high");
    expect(d.autonomy).toBe("needs-human");
    expect(d.reasons.join(" ")).toMatch(/blast radius/);
  });

  it("medium/low blast radius does not escalate", () => {
    expect(classifyAutonomy([c("low", "style")], "high", "medium").autonomy).toBe("auto");
  });
});

describe("classifyRefusal (honest refusal)", () => {
  const c = (rule_id: string, evidence: string) => ({ rule_id, evidence });

  it("flags IAM least-privilege / wildcard concerns", () => {
    expect(
      classifyRefusal(c("checkov:CKV_AWS_1", 'IAM policy allows all actions with "*"')).refuse,
    ).toBe(true);
    expect(classifyRefusal(c("trivy:AVD-AWS-9", "ensure least-privilege IAM")).refuse).toBe(true);
  });

  it("flags KMS key-policy and real-CIDR decisions", () => {
    expect(
      classifyRefusal(c("checkov:CKV_AWS_2", "the KMS key policy is too permissive")).refuse,
    ).toBe(true);
    expect(
      classifyRefusal(c("trivy:AVD-AWS-3", "restrict ingress to an allowed CIDR")).refuse,
    ).toBe(true);
  });

  it("does NOT flag a mechanical secure-default fix", () => {
    expect(
      classifyRefusal(c("trivy:AVD-AWS-0088", "S3 bucket is not encrypted at rest")).refuse,
    ).toBe(false);
    expect(classifyRefusal(c("checkov:CKV_AWS_18", "S3 access logging is disabled")).refuse).toBe(
      false,
    );
  });

  it("flags the native rules whose own docs promise no automated remediation", () => {
    // deprecated-state-locking: the fix needs `terraform init -migrate-state`
    // against real state; deprecated-s3-bucket-argument: the migration is a
    // state `import`, and a code-only rewrite destroys the setting on apply.
    // Without these signatures the promise was documentation, not policy.
    const locking = classifyRefusal(
      c("infraweaver:deprecated-state-locking", "backend uses dynamodb_table without use_lockfile"),
    );
    expect(locking.refuse).toBe(true);
    expect(locking.reason).toContain("-migrate-state");
    const bucketArg = classifyRefusal(
      c("infraweaver:deprecated-s3-bucket-argument", "acl moved out by the v4 split"),
    );
    expect(bucketArg.refuse).toBe(true);
    expect(bucketArg.reason).toContain("import");
  });
});

describe("buildRefusalReport", () => {
  it("produces a structured non-fix issue body with location, why, and next step", () => {
    const body = buildRefusalReport({
      concern: {
        rule_id: "checkov:CKV_AWS_1",
        evidence: "wildcard IAM action",
        location: { file: "iam.tf", line: 12 },
      },
      whyNoAutoFix: "the exact action set is unknown",
      humanAction: "scope the policy to the actions the workload uses",
    });
    expect(body).toContain("iam.tf:12");
    expect(body).toContain("wildcard IAM action");
    expect(body).toContain("the exact action set is unknown");
    expect(body).toContain("scope the policy to the actions the workload uses");
  });

  it("omits the line when there is none", () => {
    const body = buildRefusalReport({
      concern: { rule_id: "r", evidence: "e", location: { file: "main.tf", line: null } },
      whyNoAutoFix: "w",
      humanAction: "h",
    });
    expect(body).toContain("`main.tf`");
    expect(body).not.toContain("main.tf:");
  });
});

describe("preventiveControlFor (fix once, prevent forever)", () => {
  it("suggests a Checkov hard-fail for a checkov rule", () => {
    const p = preventiveControlFor({ source: "checkov", rule_id: "checkov:CKV_AWS_18" })!;
    expect(p.mechanism).toMatch(/Checkov/);
    expect(p.snippet).toContain("CKV_AWS_18");
  });

  it("suggests a tflint rule block and a trivy gate", () => {
    expect(
      preventiveControlFor({ source: "tflint", rule_id: "tflint:terraform_unused" })!.snippet,
    ).toContain('rule "terraform_unused"');
    expect(
      preventiveControlFor({ source: "trivy", rule_id: "trivy:AVD-AWS-1" })!.mechanism,
    ).toMatch(/Trivy/);
  });

  it("suggests a native-rule gate step that fails on anything but pass", () => {
    const p = preventiveControlFor({ source: NATIVE_SOURCE, rule_id: `${NATIVE_SOURCE}:x` })!;
    expect(p.snippet).toContain("findings-gate != 'pass'");
    expect(p.snippet).not.toContain("== 'fail'");
  });

  it("returns null for the reviewer source (no natural CI gate)", () => {
    expect(preventiveControlFor({ source: "reviewer", rule_id: "reviewer:x" })).toBeNull();
  });
});

describe("clusterByLocation (cross-tool co-location)", () => {
  const mk = (
    id: string,
    source: Concern["source"],
    file: string,
    line: number | null,
  ): Concern => ({
    id,
    source,
    rule_id: `${source}:r`,
    severity: "high",
    category: "security",
    evidence: "x",
    location: { file, line },
    remediation_hint: null,
  });

  it("clusters concerns from different scanners at the same file:line", () => {
    const clusters = clusterByLocation([
      mk("1", "trivy", "main.tf", 5),
      mk("2", "checkov", "main.tf", 5),
      mk("3", "tflint", "vpc.tf", 9),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]).toMatchObject({ file: "main.tf", line: 5, sources: ["checkov", "trivy"] });
    expect(clusters[0]!.concern_ids).toEqual(["1", "2"]);
  });

  it("does not cluster a single scanner's concerns or null-line concerns", () => {
    expect(
      clusterByLocation([mk("1", "trivy", "main.tf", 5), mk("2", "trivy", "main.tf", 5)]),
    ).toEqual([]);
    expect(
      clusterByLocation([mk("1", "trivy", "main.tf", null), mk("2", "checkov", "main.tf", null)]),
    ).toEqual([]);
  });
});

describe("shouldSuggestInline", () => {
  const base = {
    hasPrContext: true,
    severity: "low" as const,
    fileCount: 1,
    hunkCount: 1,
    blastTier: "low" as const,
  };

  it("suggests inline for a single-hunk low-risk fix on an existing PR", () => {
    expect(shouldSuggestInline(base).suggest).toBe(true);
    expect(shouldSuggestInline({ ...base, severity: "info" }).suggest).toBe(true);
  });

  it("does not suggest without an existing PR context", () => {
    expect(shouldSuggestInline({ ...base, hasPrContext: false }).suggest).toBe(false);
  });

  it("does not suggest for higher-severity fixes", () => {
    expect(shouldSuggestInline({ ...base, severity: "high" }).suggest).toBe(false);
    expect(shouldSuggestInline({ ...base, severity: "medium" }).suggest).toBe(false);
  });

  it("does not suggest for multi-hunk / multi-file fixes", () => {
    expect(shouldSuggestInline({ ...base, hunkCount: 2 }).suggest).toBe(false);
    expect(shouldSuggestInline({ ...base, fileCount: 2 }).suggest).toBe(false);
  });

  it("does not suggest for a medium/high blast radius", () => {
    expect(shouldSuggestInline({ ...base, blastTier: "high" }).suggest).toBe(false);
    expect(shouldSuggestInline({ ...base, blastTier: "medium" }).suggest).toBe(false);
  });

  it("tolerates an unknown blast tier (plan didn't run)", () => {
    expect(shouldSuggestInline({ ...base, blastTier: undefined }).suggest).toBe(true);
  });
});

describe("computeConfidence", () => {
  it("is high for a fully-proven fix (verified, no regressions, idempotent, low blast, no cost rise)", () => {
    expect(
      computeConfidence({
        verified: true,
        regressionCount: 0,
        idempotent: true,
        blastTier: "low",
        costDirection: "no-change",
      }).level,
    ).toBe("high");
  });

  it("is low when the fix did not verify", () => {
    expect(computeConfidence({ verified: false, regressionCount: 0 }).level).toBe("low");
  });

  it("is low when the fix introduced a regression, even if verified", () => {
    expect(computeConfidence({ verified: true, regressionCount: 2 }).level).toBe("low");
  });

  it("caps at medium for a non-deterministic plan", () => {
    expect(
      computeConfidence({
        verified: true,
        regressionCount: 0,
        idempotent: false,
        blastTier: "low",
        costDirection: "no-change",
      }).level,
    ).toBe("medium");
  });

  it("caps at medium for a high blast radius or a cost increase", () => {
    expect(
      computeConfidence({
        verified: true,
        regressionCount: 0,
        idempotent: true,
        blastTier: "high",
        costDirection: "no-change",
      }).level,
    ).toBe("medium");
    expect(
      computeConfidence({
        verified: true,
        regressionCount: 0,
        idempotent: true,
        blastTier: "low",
        costDirection: "increase",
      }).level,
    ).toBe("medium");
  });

  it("caps at medium when plan/cost evidence is missing (no cloud creds) — high needs the full stack", () => {
    // verified + no regressions but no plan/infracost ran: honest medium, not high.
    expect(computeConfidence({ verified: true, regressionCount: 0 }).level).toBe("medium");
  });
});
