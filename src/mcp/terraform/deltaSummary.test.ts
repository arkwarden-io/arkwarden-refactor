import { describe, expect, it } from "vitest";
import {
  deltaVerdict,
  renderDeltaSummary,
  renderUndeclaredRenames,
} from "#app/mcp/terraform/deltaSummary";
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

  it("names a rename without `moved` once, however many findings it carries", () => {
    const onRename = (rule: string): DeltaFinding => ({
      ...finding("main.tf", "high", "aws_s3_bucket.access_logs"),
      concern: { ...finding("main.tf", "high").concern, rule_id: rule },
      possiblyPreexisting: true,
      renamedFrom: { address: "aws_s3_bucket.logs", file: "main.tf" },
    });
    const d = delta([onRename("trivy:a"), onRename("trivy:b"), onRename("trivy:c")]);
    const md = renderDeltaSummary({ delta: d, verdict: deltaVerdict(d, []), heading: "R" });
    expect(md).toContain(
      "**1 resource looks renamed without a `moved` block:** `aws_s3_bucket.logs` → `aws_s3_bucket.access_logs` (3 findings).",
    );
    expect(md).toContain("`terraform apply` destroys the old resource and creates the new one");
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

describe("renderUndeclaredRenames", () => {
  const fmt = (s: string) => `\`${s}\``;
  const rename = (from: string, to: string, fromDir = "", toDir = "", findings = 1) => ({
    from: { address: from, dir: fromDir },
    to: { address: to, dir: toDir },
    findings,
  });

  it("says nothing when there are no renames", () => {
    expect(renderUndeclaredRenames([], fmt)).toBe("");
  });

  it("names a move to another directory by its directories, with the root as `.`", () => {
    const text = renderUndeclaredRenames(
      [rename("aws_s3_bucket.raw", "aws_s3_bucket.raw", "", "modules/data", 2)],
      fmt,
    );
    expect(text).toContain("`aws_s3_bucket.raw` moved from `.` to `modules/data` (2 findings)");
  });

  it("agrees in number, and counts the renames past the first five", () => {
    const seven = Array.from({ length: 7 }, (_, i) => rename(`a.r${i}`, `a.n${i}`));
    const text = renderUndeclaredRenames(seven, fmt);
    expect(text).toMatch(/^\*\*7 resources look renamed/);
    expect(text).toContain("`a.r4` → `a.n4` (1 finding), and 2 more.");
    expect(text).not.toContain("a.r5");
    expect(text).toContain("for each and those findings match their base");
  });
});
