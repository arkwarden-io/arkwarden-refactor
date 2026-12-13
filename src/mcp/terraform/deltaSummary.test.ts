import { describe, expect, it } from "vitest";
import {
  controlsTouched,
  deltaVerdict,
  failsGate,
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

/** a theme the encryption rule above maps to — usable as a required control */
const ENCRYPTION = "encryption-at-rest";

/** a finding no compliance framework maps */
const untagged = (file: string, severity: Severity): DeltaFinding => ({
  concern: buildConcern({
    source: "tflint",
    rule: "terraform_unused_declarations",
    file,
    line: 3,
    severity,
    category: "style",
    evidence: "unused",
    remediation_hint: null,
  }),
  address: null,
});

const versioning: DeltaFinding = {
  concern: buildConcern({
    source: "trivy",
    rule: "AVD-AWS-0090",
    file: "main.tf",
    line: 3,
    severity: "low",
    category: "security",
    evidence: "versioning",
    remediation_hint: null,
  }),
  address: "aws_s3_bucket.b",
};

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

  it("fails on a low finding on a required control, which the severity gate lets through", () => {
    expect(deltaVerdict(delta([finding("main.tf", "low")]), [ENCRYPTION])).toEqual({
      pass: false,
      gating: 0,
      required: 1,
      blocking: 1,
    });
    expect(deltaVerdict(delta([finding("main.tf", "low")]), [])).toEqual({
      pass: true,
      gating: 0,
      required: 0,
      blocking: 0,
    });
  });

  it("counts a finding that fails both halves once among the blocking ones", () => {
    expect(deltaVerdict(delta([finding("main.tf", "high")]), [ENCRYPTION])).toEqual({
      pass: false,
      gating: 1,
      required: 1,
      blocking: 1,
    });
    expect(
      deltaVerdict(delta([finding("main.tf", "high"), finding("b.tf", "low")]), [ENCRYPTION]),
    ).toMatchObject({ gating: 1, required: 2, blocking: 2 });
  });
});

describe("failsGate", () => {
  it("fails a finding on severity alone, or on a required control alone", () => {
    expect(failsGate(finding("main.tf", "high"), [])).toBe(true);
    expect(failsGate(finding("main.tf", "low"), [ENCRYPTION])).toBe(true);
    expect(failsGate(finding("main.tf", "low"), [])).toBe(false);
    expect(failsGate(untagged("main.tf", "low"), [ENCRYPTION])).toBe(false);
  });
});

describe("controlsTouched", () => {
  it("lists each control the findings touch once, sorted across findings", () => {
    // the versioning rule's controls come first and the encryption rule's start
    // lower, so the order is only right if the union is sorted
    const controls = controlsTouched([versioning, finding("b.tf", "low"), finding("c.tf", "low")]);
    expect(controls).toContain("A.8.24"); // encryption
    expect(controls).toContain("CP-9"); // versioning
    expect(controls).toEqual([...new Set(controls)].sort());
  });

  it("is empty for findings no framework maps", () => {
    expect(controlsTouched([untagged("main.tf", "low")])).toEqual([]);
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
    expect(md).toContain("The gate fails on 2 introduced findings: 2 high/critical.");
    expect(md).toContain("| high | `trivy:AVD-AWS-0088` | `main.tf:3` | `aws_s3_bucket.b` |");
    expect(md).toContain("possibly pre-existing");
  });

  it("counts only, naming no rule, location, resource, rename or control, when asked", () => {
    const d = delta([
      {
        ...finding("main.tf", "high"),
        renamedFrom: { address: "aws_s3_bucket.old", file: "a.tf" },
      },
    ]);
    const md = renderDeltaSummary({
      delta: d,
      verdict: deltaVerdict(d, [ENCRYPTION]),
      heading: "Review",
      countsOnly: "Findings are counted, not listed.",
    });
    expect(md).toContain("| 1 | 1 | 0 | ❌ fail |");
    expect(md).toContain(
      "The gate fails on 1 introduced finding: 1 high/critical, 1 on a required control.",
    );
    expect(md).toContain("> Findings are counted, not listed.");
    for (const named of [
      "AVD-AWS-0088",
      "main.tf",
      "aws_s3_bucket",
      "Controls touched",
      "### Introduced",
    ]) {
      expect(md).not.toContain(named);
    }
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
    expect(md.endsWith(" |\n\n…and 5 more.")).toBe(true);
  });

  it("adds no count line when the table holds every row", () => {
    const fifty = delta(Array.from({ length: 50 }, (_, i) => finding(`f${i}.tf`, "low")));
    const md = renderDeltaSummary({ delta: fifty, verdict: deltaVerdict(fifty, []), heading: "R" });
    expect(md).not.toContain("…and");
    expect(md.endsWith(" |")).toBe(true);
  });

  it("renders a clean delta as the comparison, the counts and a pass, and nothing else", () => {
    const d = { ...delta([]), headSha: "0123456789abcdef", baseSha: "fedcba9876543210" };
    expect(renderDeltaSummary({ delta: d, verdict: deltaVerdict(d, []), heading: "Review" })).toBe(
      [
        "## Review",
        "",
        "Compared `0123456` with its base `fedcba9`.",
        "",
        "| Introduced | Resolved | Unchanged | Gate |",
        "| ---: | ---: | ---: | --- |",
        "| 0 | 1 | 0 | ✅ pass |",
      ].join("\n"),
    );
  });

  it("renders a failing delta in full: why, the rename, the controls and the rows", () => {
    const renamed: DeltaFinding = {
      ...untagged("modules/x/iam.tf", "low"),
      address: "aws_iam_role.new",
      possiblyPreexisting: true,
      renamedFrom: { address: "aws_iam_role.old", file: "modules/x/iam.tf" },
    };
    const d = delta([finding("main.tf", "high"), renamed]);
    const controls = controlsTouched(d.introduced);
    expect(controls.length).toBeGreaterThan(0);
    expect(
      renderDeltaSummary({
        delta: d,
        verdict: deltaVerdict(d, [ENCRYPTION]),
        heading: "Review",
        note: "why",
      }),
    ).toBe(
      [
        "## Review",
        "",
        "> why",
        "",
        `Compared \`${"h".repeat(7)}\` with its base \`${"b".repeat(7)}\`.`,
        "",
        "| Introduced | Resolved | Unchanged | Gate |",
        "| ---: | ---: | ---: | --- |",
        "| 2 | 1 | 0 | ❌ fail |",
        "",
        "The gate fails on 1 introduced finding: 1 high/critical, 1 on a required control.",
        "",
        "**1 resource looks renamed without a `moved` block:** `aws_iam_role.old` → `aws_iam_role.new` (1 finding). " +
          "Without one, `terraform apply` destroys the old resource and creates the new one, " +
          "and every finding on it counts as new. Add a `moved { from = … to = … }` block for it " +
          "and those findings match their base instead.",
        "",
        `Controls touched: ${controls.map((c) => `\`${c}\``).join(", ")}`,
        "",
        "### Introduced by this pull request",
        "",
        "| Severity | Rule | Location | Resource |",
        "| --- | --- | --- | --- |",
        "| high | `trivy:AVD-AWS-0088` | `main.tf:3` | `aws_s3_bucket.b` |",
        "| low | `tflint:terraform_unused_declarations` | `modules/x/iam.tf:3` | " +
          "`aws_iam_role.new` (possibly pre-existing: renamed without `moved`) |",
      ].join("\n"),
    );
  });

  it("names only the required-control half when severity alone would pass", () => {
    const d = delta([finding("main.tf", "low")]);
    const md = renderDeltaSummary({
      delta: d,
      verdict: deltaVerdict(d, [ENCRYPTION]),
      heading: "R",
    });
    expect(md).toContain(
      "| ❌ fail |\n\nThe gate fails on 1 introduced finding: 1 on a required control.\n",
    );
  });

  it("collapses pipes in a cell to one space, trims it, and shows an emptied cell as a dash", () => {
    const d = delta([
      finding("a||b.tf", "low", "|x"),
      finding("c.tf", "low", "|"),
      finding("d.tf", "low", null),
    ]);
    const md = renderDeltaSummary({ delta: d, verdict: deltaVerdict(d, []), heading: "R" });
    expect(md.split("\n").filter((l) => l.startsWith("| low"))).toEqual([
      "| low | `trivy:AVD-AWS-0088` | `a b.tf:3` | `x` |",
      "| low | `trivy:AVD-AWS-0088` | `c.tf:3` | `—` |",
      "| low | `trivy:AVD-AWS-0088` | `d.tf:3` | — |",
    ]);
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
    expect(
      renderUndeclaredRenames(
        [rename("aws_s3_bucket.raw", "aws_s3_bucket.raw", "modules/data")],
        fmt,
      ),
    ).toContain("`aws_s3_bucket.raw` moved from `modules/data` to `.` (1 finding)");
  });

  it("agrees in number, and counts the renames past the first five", () => {
    const seven = Array.from({ length: 7 }, (_, i) => rename(`a.r${i}`, `a.n${i}`));
    const text = renderUndeclaredRenames(seven, fmt);
    expect(text).toMatch(/^\*\*7 resources look renamed/);
    expect(text).toContain("`a.r4` → `a.n4` (1 finding), and 2 more.");
    expect(text).not.toContain("a.r5");
    expect(text).toContain("for each and those findings match their base");
    expect(text).toContain("Without them, `terraform apply` destroys");
  });
});
