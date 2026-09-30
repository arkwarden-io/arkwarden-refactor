import { describe, expect, it } from "vitest";
import {
  classifyComments,
  provenanceLine,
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
