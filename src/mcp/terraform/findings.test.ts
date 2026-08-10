/**
 * `terraform/findings.ts` — reviewer-finding parsing, SARIF ingest and SARIF
 * emit. Migrated verbatim from the `mcp/terraform.test.ts` monolith (E12).
 * Redaction of the emitted report is covered separately in
 * `findings.sarif.test.ts`.
 */

import { describe, expect, it } from "vitest";
import {
  buildSarifReport,
  isSarif,
  parseFindingsFile,
  parseReviewerFindings,
  parseSarifFindings,
} from "#app/mcp/terraform/findings";
import { parseCheckovOutput, parseTrivyOutput } from "#app/mcp/terraform/scanners";
import type { Concern } from "#app/mcp/terraform/types";

describe("parseReviewerFindings", () => {
  const finding = (over: Record<string, unknown> = {}) => ({
    category: "security",
    source: "checkov",
    rule_id: "checkov:CKV_AWS_18",
    state: "verified",
    severity: "high",
    evidence: "S3 bucket has no access logging",
    location: { file: "main.tf", line: 5 },
    remediation_hint: "enable access logging",
    ...over,
  });
  const report = (findings: unknown[]) => JSON.stringify({ schema_version: "1.0", findings });

  it("maps a finding to a Concern, keeping the namespaced rule_id", () => {
    const [c] = parseReviewerFindings(report([finding()]));
    expect(c).toMatchObject({
      source: "checkov",
      rule_id: "checkov:CKV_AWS_18",
      severity: "high",
      category: "security",
      evidence: "S3 bucket has no access logging",
      location: { file: "main.tf", line: 5 },
      remediation_hint: "enable access logging",
    });
  });

  it("reproduces the SAME content id Infraweaver's own checkov scan produces (✗→✓ verifiable)", () => {
    // a reviewer checkov finding and Infraweaver's own checkov output for the same
    // rule/file/line must hash to the same id, or verify can never confirm it.
    const [reviewer] = parseReviewerFindings(report([finding()]));
    const [own] = parseCheckovOutput(
      JSON.stringify({
        results: {
          failed_checks: [
            {
              check_id: "CKV_AWS_18",
              check_name: "S3 bucket has no access logging",
              file_path: "/main.tf",
              file_line_range: [5, 7],
            },
          ],
        },
      }),
    );
    expect(reviewer!.id).toBe(own!.id);
  });

  it("maps the same id whether the reviewer rule_id is namespaced or bare", () => {
    const [namespaced] = parseReviewerFindings(
      report([finding({ rule_id: "checkov:CKV_AWS_18" })]),
    );
    const [bare] = parseReviewerFindings(report([finding({ rule_id: "CKV_AWS_18" })]));
    expect(namespaced!.id).toBe(bare!.id);
  });

  it("collapses reviewer-exclusive sources (tfsec/infracost/llm) to `reviewer`", () => {
    expect(
      parseReviewerFindings(report([finding({ source: "tfsec", rule_id: "tfsec:AWS017" })]))[0]!
        .source,
    ).toBe("reviewer");
    expect(parseReviewerFindings(report([finding({ source: "llm" })]))[0]!.source).toBe("reviewer");
  });

  it("keeps known scanners (trivy/tflint) as themselves", () => {
    expect(
      parseReviewerFindings(
        report([finding({ source: "trivy", rule_id: "trivy:AVD-AWS-0088" })]),
      )[0]!.source,
    ).toBe("trivy");
    expect(
      parseReviewerFindings(report([finding({ source: "tflint", rule_id: "tflint:foo" })]))[0]!
        .source,
    ).toBe("tflint");
  });

  it("drops human_only findings (out of scope — not auto-remediable)", () => {
    const concerns = parseReviewerFindings(
      report([finding(), finding({ state: "human_only", rule_id: "checkov:CKV_AWS_99" })]),
    );
    expect(concerns).toHaveLength(1);
    expect(concerns[0]!.rule_id).toBe("checkov:CKV_AWS_18");
  });

  it("maps the cost category and defaults unknown categories to correctness", () => {
    expect(
      parseReviewerFindings(report([finding({ category: "cost", source: "infracost" })]))[0]!
        .category,
    ).toBe("cost");
    expect(parseReviewerFindings(report([finding({ category: "weird" })]))[0]!.category).toBe(
      "correctness",
    );
  });

  it("drops findings not keyed to a Terraform file (e.g. infracost cost findings on a directory)", () => {
    const concerns = parseReviewerFindings(
      report([
        finding({
          category: "cost",
          source: "infracost",
          rule_id: "infracost:monthly-delta",
          location: { file: "infra/", line: null },
        }),
        finding(),
      ]),
    );
    expect(concerns).toHaveLength(1);
    expect(concerns[0]!.location.file).toBe("main.tf");
  });

  it("normalizes absolute scanner paths to repo-relative POSIX", () => {
    const [c] = parseReviewerFindings(
      report([finding({ location: { file: "/repo/main.tf", line: 1 } })]),
      "/repo",
    );
    expect(c!.location.file).toBe("main.tf");
  });

  it("returns nothing for an empty or findings-less report", () => {
    expect(parseReviewerFindings("")).toEqual([]);
    expect(parseReviewerFindings(JSON.stringify({ schema_version: "1.0" }))).toEqual([]);
  });
});

describe("SARIF ingestion (read_findings)", () => {
  const sarif = (driver: string, results: unknown[], rules: unknown[] = []) =>
    JSON.stringify({
      version: "2.1.0",
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      runs: [{ tool: { driver: { name: driver, rules } }, results }],
    });

  it("detects a SARIF report vs a reviewer findings.json", () => {
    expect(isSarif(JSON.parse(sarif("Trivy", [])))).toBe(true);
    expect(isSarif({ schema_version: "1.0", findings: [] })).toBe(false);
    expect(isSarif(null)).toBe(false);
  });

  it("maps a Trivy SARIF result to a concern with a reproducible id", () => {
    const report = sarif(
      "Trivy",
      [
        {
          ruleId: "AVD-AWS-0088",
          level: "error",
          message: { text: "Bucket is not encrypted" },
          locations: [
            {
              physicalLocation: { artifactLocation: { uri: "main.tf" }, region: { startLine: 5 } },
            },
          ],
        },
      ],
      [{ id: "AVD-AWS-0088", helpUri: "https://avd.aquasec.com/misconfig/avd-aws-0088" }],
    );
    const [c] = parseSarifFindings(report);
    expect(c).toMatchObject({
      source: "trivy",
      rule_id: "trivy:AVD-AWS-0088",
      severity: "high",
      category: "security",
      location: { file: "main.tf", line: 5 },
      remediation_hint: "https://avd.aquasec.com/misconfig/avd-aws-0088",
    });
    // same id Infraweaver's own trivy scan of the same rule/file/line produces.
    const [own] = parseTrivyOutput(
      JSON.stringify({
        Results: [
          {
            Target: "main.tf",
            Misconfigurations: [
              {
                AVDID: "AVD-AWS-0088",
                Severity: "HIGH",
                Status: "FAIL",
                CauseMetadata: { StartLine: 5 },
              },
            ],
          },
        ],
      }),
    );
    expect(c!.id).toBe(own!.id);
  });

  it("uses security-severity to refine the level when present", () => {
    const report = sarif("Checkov", [
      {
        ruleId: "CKV_AWS_18",
        level: "warning",
        message: { text: "x" },
        properties: { "security-severity": "9.1" },
        locations: [
          { physicalLocation: { artifactLocation: { uri: "a.tf" }, region: { startLine: 1 } } },
        ],
      },
    ]);
    expect(parseSarifFindings(report)[0]!.severity).toBe("critical");
  });

  it("drops non-Terraform files and tolerates an empty report", () => {
    const report = sarif("Trivy", [
      {
        ruleId: "X",
        level: "error",
        message: { text: "y" },
        locations: [{ physicalLocation: { artifactLocation: { uri: "Dockerfile" } } }],
      },
    ]);
    expect(parseSarifFindings(report)).toEqual([]);
    expect(parseSarifFindings("{}")).toEqual([]);
  });

  it("parseFindingsFile dispatches to the right parser", () => {
    const sarifReport = sarif("Trivy", [
      {
        ruleId: "AVD-AWS-1",
        level: "error",
        message: { text: "z" },
        locations: [
          { physicalLocation: { artifactLocation: { uri: "main.tf" }, region: { startLine: 2 } } },
        ],
      },
    ]);
    expect(parseFindingsFile(sarifReport)[0]!.source).toBe("trivy");
    const reviewer = JSON.stringify({
      schema_version: "1.0",
      findings: [
        {
          source: "checkov",
          rule_id: "checkov:CKV_AWS_18",
          severity: "high",
          location: { file: "main.tf", line: 5 },
        },
      ],
    });
    expect(parseFindingsFile(reviewer)[0]!.source).toBe("checkov");
  });
});

describe("buildSarifReport (SARIF emit)", () => {
  const concern = (over: Partial<Concern> = {}): Concern => ({
    id: "abc123",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 12 },
    remediation_hint: null,
    ...over,
  });

  it("emits a valid SARIF 2.1.0 shape with a infraweaver driver", () => {
    const report = buildSarifReport([concern()]);
    expect(report.version).toBe("2.1.0");
    expect(report.runs?.[0]?.tool?.driver?.name).toBe("infraweaver");
    const result = report.runs?.[0]?.results?.[0];
    expect(result?.ruleId).toBe("trivy:AVD-AWS-0088");
    expect(result?.level).toBe("error"); // high → error
    expect(result?.locations?.[0]?.physicalLocation?.artifactLocation?.uri).toBe("main.tf");
    expect(result?.locations?.[0]?.physicalLocation?.region?.startLine).toBe(12);
    expect(result?.properties?.["security-severity"]).toBe("8.0");
  });

  it("maps severities to SARIF levels", () => {
    const levels = (["critical", "high", "medium", "low", "info"] as const).map(
      (severity) => buildSarifReport([concern({ severity })]).runs?.[0]?.results?.[0]?.level,
    );
    expect(levels).toEqual(["error", "error", "warning", "note", "note"]);
  });

  it("dedupes rules and sorts them by id", () => {
    const report = buildSarifReport([
      concern({ rule_id: "trivy:Z", id: "1" }),
      concern({ rule_id: "trivy:A", id: "2" }),
      concern({ rule_id: "trivy:Z", id: "3", location: { file: "b.tf", line: 1 } }),
    ]);
    const ruleIds = report.runs?.[0]?.tool?.driver?.rules?.map((r) => r.id);
    expect(ruleIds).toEqual(["trivy:A", "trivy:Z"]);
  });

  it("omits the region when the concern has no line", () => {
    const report = buildSarifReport([concern({ location: { file: "main.tf", line: null } })]);
    expect(
      report.runs?.[0]?.results?.[0]?.locations?.[0]?.physicalLocation?.region,
    ).toBeUndefined();
  });

  it("is deterministic (re-emit is identical)", () => {
    const cs = [concern(), concern({ rule_id: "checkov:CKV_AWS_19", id: "x" })];
    expect(JSON.stringify(buildSarifReport(cs))).toBe(JSON.stringify(buildSarifReport(cs)));
  });

  it("emits a SARIF suppression for a suppressed concern", () => {
    const inline = buildSarifReport([
      concern({ suppression: { source: "inline", reason: "ALB TLS", expires: null } }),
    ]).runs?.[0]?.results?.[0];
    expect(inline?.suppressions).toEqual([{ kind: "inSource", justification: "ALB TLS" }]);

    const policy = buildSarifReport([
      concern({ suppression: { source: "policy", reason: "org policy", expires: null } }),
    ]).runs?.[0]?.results?.[0];
    expect(policy?.suppressions).toEqual([{ kind: "external", justification: "org policy" }]);
  });

  it("omits suppressions for an unsuppressed concern", () => {
    const result = buildSarifReport([concern()]).runs?.[0]?.results?.[0];
    expect(result?.suppressions).toBeUndefined();
  });
});
