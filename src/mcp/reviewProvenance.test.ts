import { describe, expect, it } from "vitest";
import {
  classifyComments,
  provenanceLine,
  renderReviewSummarySection,
  renderReviewVerdict,
  renderSuggestion,
  unaddressedFindings,
} from "#app/mcp/reviewProvenance";
import {
  deltaVerdict,
  MAX_REVIEWED_FINDINGS,
  reviewedFindings,
} from "#app/mcp/terraform/deltaSummary";
import { buildConcern, type GateDelta } from "#app/scan/index";

const concern = buildConcern({
  source: "trivy",
  rule: "AVD-AWS-0088",
  file: "main.tf",
  line: 1,
  severity: "high",
  category: "security",
  evidence: "bucket has no server-side encryption",
  remediation_hint: null,
});
const delta: GateDelta = {
  baseSha: "b".repeat(40),
  headSha: "h".repeat(40),
  introduced: [{ concern, address: "aws_s3_bucket.b" }],
  resolved: [],
  unchanged: [],
};

describe("classifyComments", () => {
  it("makes a comment scanner-backed only through a real introduced finding_id", () => {
    const { comments } = classifyComments(
      [
        { path: "main.tf", line: 2, body: "x", finding_id: concern.id, audit: {} },
        { path: "main.tf", line: 3, body: "ℹ️ y", finding_id: "made-up" },
        { path: "main.tf", line: 4, body: "ℹ️ z" },
      ],
      delta,
    );
    expect(comments.map((c) => c.kind.kind)).toEqual(["scanner", "judgement", "judgement"]);
    expect(comments[1]?.kind).toEqual({ kind: "judgement", unknownFindingId: "made-up" });
  });

  it("withholds an unaudited scanner-backed comment and an unaudited blocking judgement", () => {
    const { comments, withheld } = classifyComments(
      [
        { path: "main.tf", line: 2, body: "x", finding_id: concern.id },
        { path: "main.tf", line: 5, body: "🚨 judgement without audit" },
        { path: "main.tf", line: 6, body: "ℹ️ a note needs none" },
      ],
      delta,
    );
    expect(comments).toHaveLength(1);
    expect(withheld.map((w) => w.line)).toEqual([2, 5]);
  });
});

describe("unaddressedFindings", () => {
  it("counts a finding as addressed when cited or dismissed", () => {
    expect(unaddressedFindings(delta, [], [])).toHaveLength(1);
    expect(unaddressedFindings(delta, [concern.id], [])).toHaveLength(0);
    expect(unaddressedFindings(delta, [], [{ finding_id: concern.id, reason: "r" }])).toHaveLength(
      0,
    );
  });
});

describe("a pull request with more introduced findings than one review answers", () => {
  const finding = (i: number, severity: "low" | "critical") => ({
    concern: buildConcern({
      source: "checkov",
      rule: `CKV_${i}`,
      file: `f${String(i).padStart(3, "0")}.tf`,
      line: 1,
      severity,
      category: "security",
      evidence: "x",
      remediation_hint: null,
    }),
    address: `aws_s3_bucket.b${i}`,
  });
  // 60 low findings sorted first by file, one critical in the last file
  const big: GateDelta = {
    ...delta,
    introduced: [
      ...Array.from({ length: 60 }, (_, i) => finding(i, "low")),
      finding(99, "critical"),
    ],
  };

  it("hands the reviewer the most severe first, up to the limit", () => {
    const listed = reviewedFindings(big);
    expect(listed).toHaveLength(MAX_REVIEWED_FINDINGS);
    expect(listed[0]?.concern.severity).toBe("critical");
  });

  it("holds the reviewer to the findings it was given, and says how many were past the limit", () => {
    expect(unaddressedFindings(big, [], [])).toHaveLength(MAX_REVIEWED_FINDINGS);
    const section = renderReviewSummarySection({
      delta: big,
      verdict: { pass: false, gating: 1, required: 0, blocking: 1 },
      dismissed: [],
      unaddressed: [],
      suggestions: { proven: 0, unproven: 0 },
    });
    expect(section).toContain(`${61 - MAX_REVIEWED_FINDINGS} more introduced finding(s)`);
  });
});

describe("rendering", () => {
  it("never renders an unproven suggestion as a committable block", () => {
    expect(renderSuggestion("a = 1", { proven: true, reason: "ok." })).toMatch(/^```suggestion\n/);
    const unproven = renderSuggestion("a = 1", { proven: false, reason: "no." });
    expect(unproven).not.toContain("```suggestion");
    expect(unproven).toMatch(/^```hcl\n/);
  });

  it("names the scanner and rule from the delta, not the comment", () => {
    expect(
      provenanceLine({
        kind: "scanner",
        finding: delta.introduced[0] as GateDelta["introduced"][number],
      }),
    ).toContain("`trivy:AVD-AWS-0088` (high · fails the gate)");
    expect(provenanceLine({ kind: "judgement" })).toContain("Review judgement");
  });

  it("says which severity decides the gate when the reviewer's marker disagrees", () => {
    const high = {
      kind: "scanner" as const,
      finding: delta.introduced[0] as GateDelta["introduced"][number],
    };
    expect(provenanceLine(high, { reviewerMarker: "ℹ️" })).toContain(
      "high · fails the gate — the reviewer rates the risk here lower, but the gate counts the scanner's severity",
    );
    expect(provenanceLine(high, { reviewerMarker: "🚨" })).not.toContain("the reviewer rates");
    const medium = {
      kind: "scanner" as const,
      finding: {
        ...high.finding,
        concern: { ...high.finding.concern, severity: "medium" as const },
      },
    };
    expect(provenanceLine(medium, { reviewerMarker: "🚨" })).toContain(
      "medium · below the gate — the reviewer rates the risk here higher; the gate does not count it",
    );
    expect(provenanceLine(medium, { reviewerMarker: "⚠️" })).toContain("(medium · below the gate)");
  });
});

describe("renderReviewVerdict", () => {
  const base = { delta, concerns: 0, proven: 0, applyCommand: "@arkwarden apply" };

  it("says the PR blocks merge, and why, when the gate fails", () => {
    const text = renderReviewVerdict({
      ...base,
      verdict: { pass: false, gating: 1, required: 0, blocking: 1 },
    });
    expect(
      text.startsWith(
        "**❌ Blocks merge** — this pull request introduces 1 finding the gate fails on.",
      ),
    ).toBe(true);
  });

  it.each([[delta.introduced], [[]]])(
    "leads with Not verified, never a pass, when the gate could not check everything",
    (introduced) => {
      const input = {
        ...base,
        delta: { ...delta, introduced },
        verdict: { pass: true, gating: 0, required: 0, blocking: 0 },
        notVerified: true,
      };
      const text = renderReviewVerdict(input);
      expect(text.startsWith("**⚠️ Not verified**")).toBe(true);
      expect(text).not.toContain("Passes");
      const section = renderReviewSummarySection({
        ...input,
        dismissed: [],
        unaddressed: [],
        suggestions: { proven: 0, unproven: 0 },
      });
      expect(section).toContain("| ⚠️ Not verified |");
    },
  );

  it("separates a passing PR with lesser findings from one that introduces none", () => {
    const pass = { pass: true, gating: 0, required: 0, blocking: 0 };
    expect(renderReviewVerdict({ ...base, verdict: pass })).toContain(
      "1 new finding, none the gate fails on",
    );
    expect(
      renderReviewVerdict({ ...base, delta: { ...delta, introduced: [] }, verdict: pass }),
    ).toContain("introduces no scanner findings");
  });

  describe("a resource renamed without `moved`", () => {
    const onRename = (rule: string, severity: "high" | "low") => ({
      concern: { ...concern, rule_id: rule, severity },
      address: "aws_s3_bucket.access_logs",
      possiblyPreexisting: true as const,
      renamedFrom: { address: "aws_s3_bucket.logs", file: "main.tf" },
    });

    it("reads as one thing to do when every blocker rides on the rename", () => {
      const renamed: GateDelta = {
        ...delta,
        introduced: [onRename("trivy:a", "high"), onRename("trivy:b", "high")],
      };
      const text = renderReviewVerdict({
        ...base,
        delta: renamed,
        verdict: { pass: false, gating: 2, required: 0, blocking: 2 },
      });
      expect(text).toMatch(
        /^\*\*❌ Blocks merge\*\* — the gate fails on 2 findings, all on resources that look renamed without a `moved` block\./,
      );
      expect(text).toContain("`aws_s3_bucket.logs` → `aws_s3_bucket.access_logs` (2 findings)");
    });

    it("says how many blockers sit on a rename when others do not", () => {
      const mixed: GateDelta = {
        ...delta,
        introduced: [...delta.introduced, onRename("trivy:a", "high")],
      };
      const text = renderReviewVerdict({
        ...base,
        delta: mixed,
        verdict: { pass: false, gating: 2, required: 0, blocking: 2 },
      });
      expect(text).toContain(
        "introduces 2 findings the gate fails on; 1 of the blocking ones sits on resources that look renamed",
      );
    });

    it("counts a blocker that fails both halves of the gate once", () => {
      // high (the severity half) AND on a required control (the other half)
      const required = ["encryption-at-rest"];
      const renamed: GateDelta = {
        ...delta,
        introduced: [{ ...onRename(concern.rule_id, "high") }],
      };
      const text = renderReviewVerdict({
        ...base,
        delta: renamed,
        verdict: deltaVerdict(renamed, required),
        requiredControls: required,
      });
      expect(
        text.startsWith(
          "**❌ Blocks merge** — the gate fails on 1 finding, all on resources that look renamed " +
            "without a `moved` block. Adding the blocks named below should clear it.",
        ),
      ).toBe(true);
      const plain = renderReviewVerdict({
        ...base,
        verdict: deltaVerdict(delta, required),
        requiredControls: required,
      });
      expect(
        plain.startsWith(
          "**❌ Blocks merge** — this pull request introduces 1 finding the gate fails on.\n",
        ),
      ).toBe(true);
    });

    it("still names the rename on a passing PR — it is a destroy and re-create at apply", () => {
      const renamed: GateDelta = { ...delta, introduced: [onRename("trivy:a", "low")] };
      const text = renderReviewVerdict({
        ...base,
        delta: renamed,
        verdict: { pass: true, gating: 0, required: 0, blocking: 0 },
      });
      expect(text).toContain("**✅ Passes the gate**");
      expect(text).toContain("**1 resource looks renamed without a `moved` block:**");
    });
  });

  it("names the next steps: concerns to read, fixes to apply, threads left open", () => {
    const text = renderReviewVerdict({
      ...base,
      verdict: { pass: true, gating: 0, required: 0, blocking: 0 },
      concerns: 2,
      proven: 1,
      fixedThreads: { resolved: 1, unresolved: 2 },
    });
    expect(text).toContain("raises 2 concerns the scanners cannot see");
    expect(text).toContain("1 fix is proven by re-scan: comment `@arkwarden apply` to commit it");
    expect(text).toContain("Resolved 1 earlier thread whose finding this push fixed");
    expect(text).toContain("2 earlier threads are fixed but still open");
  });
});
