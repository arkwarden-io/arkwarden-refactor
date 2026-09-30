import { describe, expect, it } from "vitest";
import { deltaVerdict, renderDeltaSummary } from "#app/mcp/terraform/deltaSummary";
import type { DeltaFinding, GateDelta } from "#app/mcp/terraform/scanDelta";
import { buildConcern, type Severity } from "#app/mcp/terraform/types";

const finding = (
  file: string,
  severity: Severity,
  address: string | null = "aws_s3_bucket.b",
): DeltaFinding => ({
  concern: buildConcern({
    source: "trivy",
    rule: "AVD-AWS-0088",
    file,
    line: 3,
    severity,
    category: "security",
    evidence: "no encryption",
    remediation_hint: null,
  }),
  address,
});

const delta = (introduced: DeltaFinding[]): GateDelta => ({
  baseSha: "b".repeat(40),
  headSha: "h".repeat(40),
  introduced,
  resolved: [finding("old.tf", "low")],
  unchanged: [],
});

describe("deltaVerdict", () => {
  it("fails on an introduced high and passes on an introduced medium", () => {
    expect(deltaVerdict(delta([finding("main.tf", "high")]), [])).toMatchObject({
      pass: false,
      gating: 1,
    });
    expect(deltaVerdict(delta([finding("main.tf", "medium")]), [])).toMatchObject({
      pass: true,
      gating: 0,
    });
  });

  it("ignores resolved findings entirely", () => {
    expect(deltaVerdict(delta([]), []).pass).toBe(true);
  });
});

describe("renderDeltaSummary", () => {
  it("renders counts, the verdict and the introduced rows", () => {
    const d = delta([
      finding("main.tf", "high"),
      { ...finding("s3.tf", "high"), possiblyPreexisting: true },
    ]);
    const md = renderDeltaSummary({
      delta: d,
      verdict: deltaVerdict(d, []),
      heading: "Review",
      note: "why",
    });
    expect(md).toContain("## Review");
    expect(md).toContain("> why");
    expect(md).toContain("| 2 | 1 | 0 | ❌ fail |");
    expect(md).toContain("The gate fails on 2 introduced high/critical finding(s).");
    expect(md).toContain("| high | `trivy:AVD-AWS-0088` | `main.tf:3` | `aws_s3_bucket.b` |");
    expect(md).toContain("possibly pre-existing");
  });

  it("defuses markup a fork author put in a file name", () => {
    const d = delta([finding("x`|<img src=y>\n# owned.tf", "high")]);
    const md = renderDeltaSummary({ delta: d, verdict: deltaVerdict(d, []), heading: "Review" });
    expect(md).not.toContain("<img");
    expect(md).not.toMatch(/\n# owned/);
    const row = md.split("\n").find((l) => l.startsWith("| high"));
    // exactly the four cells: an injected pipe cannot add a column
    expect(row?.split(" | ")).toHaveLength(4);
  });

  it("caps the table and says how many were left out", () => {
    const many = Array.from({ length: 55 }, (_, i) => finding(`f${i}.tf`, "low"));
    const md = renderDeltaSummary({
      delta: delta(many),
      verdict: deltaVerdict(delta(many), []),
      heading: "R",
    });
    expect(md.split("\n").filter((l) => l.startsWith("| low"))).toHaveLength(50);
    expect(md).toContain("…and 5 more.");
  });
});
