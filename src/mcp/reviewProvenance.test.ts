import { describe, expect, it } from "vitest";
import {
  classifyComments,
  provenanceLine,
  renderReviewVerdict,
  renderSuggestion,
  unaddressedFindings,
} from "#app/mcp/reviewProvenance";
import type { GateDelta } from "#app/mcp/terraform/scanDelta";
import { buildConcern } from "#app/mcp/terraform/types";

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
    ).toContain("`trivy:AVD-AWS-0088` (high)");
    expect(provenanceLine({ kind: "judgement" })).toContain("Review judgement");
  });
});

describe("renderReviewVerdict", () => {
  const base = { delta, concerns: 0, proven: 0, applyCommand: "@infraweaver apply" };

  it("says the PR blocks merge, and why, when the gate fails", () => {
    const text = renderReviewVerdict({ ...base, verdict: { pass: false, gating: 1, required: 0 } });
    expect(
      text.startsWith(
        "**❌ Blocks merge** — this pull request introduces 1 finding the gate fails on.",
      ),
    ).toBe(true);
  });

  it("separates a passing PR with lesser findings from one that introduces none", () => {
    const pass = { pass: true, gating: 0, required: 0 };
    expect(renderReviewVerdict({ ...base, verdict: pass })).toContain(
      "1 new finding, none the gate fails on",
    );
    expect(
      renderReviewVerdict({ ...base, delta: { ...delta, introduced: [] }, verdict: pass }),
    ).toContain("introduces no scanner findings");
  });

  it("names the next steps: concerns to read, fixes to apply, threads left open", () => {
    const text = renderReviewVerdict({
      ...base,
      verdict: { pass: true, gating: 0, required: 0 },
      concerns: 2,
      proven: 1,
      fixedThreads: { resolved: 1, unresolved: 2 },
    });
    expect(text).toContain("raises 2 concerns the scanners cannot see");
    expect(text).toContain("1 fix is proven by re-scan: comment `@infraweaver apply` to commit it");
    expect(text).toContain("Resolved 1 earlier thread whose finding this push fixed");
    expect(text).toContain("2 earlier threads are fixed but still open");
  });
});
