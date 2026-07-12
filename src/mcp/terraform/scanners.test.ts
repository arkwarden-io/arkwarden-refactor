import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  attachSourceSnippets,
  parseCheckovOutput,
  parseFmtOutput,
  parseTflintOutput,
  parseTrivyOutput,
  parseValidateOutput,
} from "#app/mcp/terraform/scanners";
import { type Concern, concernId } from "#app/mcp/terraform/types";

describe("parseTrivyOutput code_snippet", () => {
  it("captures the cause line(s) from CauseMetadata.Code.Lines, indent-stripped", () => {
    const stdout = JSON.stringify({
      Results: [
        {
          Target: "main.tf",
          Misconfigurations: [
            {
              AVDID: "AVD-AWS-0107",
              Severity: "CRITICAL",
              Status: "FAIL",
              Message: "Security group allows ingress from 0.0.0.0/0",
              CauseMetadata: {
                StartLine: 12,
                Code: {
                  Lines: [
                    { Number: 11, Content: "  ingress {", IsCause: false },
                    { Number: 12, Content: '    cidr_blocks = ["0.0.0.0/0"]', IsCause: true },
                  ],
                },
              },
            },
          ],
        },
      ],
    });
    const [concern] = parseTrivyOutput(stdout);
    expect(concern?.code_snippet).toBe('cidr_blocks = ["0.0.0.0/0"]');
  });

  it("is null when trivy attached no code window", () => {
    const stdout = JSON.stringify({
      Results: [
        {
          Target: "main.tf",
          Misconfigurations: [
            { AVDID: "AVD-AWS-0001", Status: "FAIL", CauseMetadata: { StartLine: 2 } },
          ],
        },
      ],
    });
    expect(parseTrivyOutput(stdout)[0]?.code_snippet ?? null).toBeNull();
  });
});

describe("scanner language tagging (§5.9)", () => {
  it("tags a trivy concern with the IaC language from the result Type", () => {
    const stdout = JSON.stringify({
      Results: [
        {
          Target: "Dockerfile",
          Type: "dockerfile",
          Misconfigurations: [{ AVDID: "DS002", Status: "FAIL", Message: "root user" }],
        },
        {
          Target: "k8s/deploy.yaml",
          Type: "kubernetes",
          Misconfigurations: [{ AVDID: "KSV001", Status: "FAIL", Message: "privileged" }],
        },
      ],
    });
    const concerns = parseTrivyOutput(stdout);
    expect(concerns.find((c) => c.location.file === "Dockerfile")?.language).toBe("dockerfile");
    expect(concerns.find((c) => c.location.file === "k8s/deploy.yaml")?.language).toBe("kubernetes");
  });

  it("leaves language undefined for an unmodelled trivy Type", () => {
    const stdout = JSON.stringify({
      Results: [{ Target: "x.yaml", Type: "rbac", Misconfigurations: [{ ID: "R1", Status: "FAIL" }] }],
    });
    expect(parseTrivyOutput(stdout)[0]?.language).toBeUndefined();
  });

  it("tags a checkov concern with the language from the block check_type", () => {
    const stdout = JSON.stringify([
      {
        check_type: "cloudformation",
        results: {
          failed_checks: [{ check_id: "CKV_AWS_20", file_path: "/t.yaml", file_line_range: [1, 2] }],
        },
      },
      {
        check_type: "kubernetes",
        results: {
          failed_checks: [{ check_id: "CKV_K8S_1", file_path: "/d.yaml", file_line_range: [3, 4] }],
        },
      },
    ]);
    const concerns = parseCheckovOutput(stdout);
    expect(concerns.find((c) => c.location.file === "t.yaml")?.language).toBe("cloudformation");
    expect(concerns.find((c) => c.location.file === "d.yaml")?.language).toBe("kubernetes");
  });
});

describe("parseCheckovOutput code_snippet", () => {
  it("captures the flagged block from code_block, indent-stripped", () => {
    const stdout = JSON.stringify({
      results: {
        failed_checks: [
          {
            check_id: "CKV_AWS_23",
            check_name: "Ensure every security group rule has a description",
            file_path: "/main.tf",
            file_line_range: [20, 22],
            code_block: [
              [20, '  resource "aws_security_group_rule" "x" {\n'],
              [21, '    type = "ingress"\n'],
            ],
            guideline: "https://docs.bridgecrew.io/docs/networking_31",
          },
        ],
      },
    });
    const [concern] = parseCheckovOutput(stdout);
    expect(concern?.code_snippet).toBe(
      'resource "aws_security_group_rule" "x" {\n  type = "ingress"',
    );
  });
});

// The content id (sha1(source|rule|file|line)) is the idempotency key for
// remediate/<id> branches and the ✗→✓ re-scan. `buildConcern` centralises its
// derivation across all five parsers, so pin the exact wire value each parser
// emits — a drift here would silently mismatch open PRs and re-scans.
describe("concern id invariant (source|rule|file|line)", () => {
  it("terraform-fmt hashes the bare rule + null line, and namespaces rule_id", () => {
    const [c] = parseFmtOutput("main.tf\n");
    expect(c?.id).toBe(concernId("terraform-fmt", "unformatted", "main.tf", null));
    expect(c?.rule_id).toBe("terraform-fmt:unformatted");
  });

  it("terraform-validate hashes the summary as the rule", () => {
    const stdout = JSON.stringify({
      diagnostics: [
        {
          severity: "error",
          summary: "Invalid resource type",
          detail: "no such thing",
          range: { filename: "main.tf", start: { line: 7 } },
        },
      ],
    });
    const [c] = parseValidateOutput(stdout);
    expect(c?.id).toBe(concernId("terraform-validate", "Invalid resource type", "main.tf", 7));
    expect(c?.rule_id).toBe("terraform-validate:Invalid resource type");
  });

  it("tflint hashes the rule name", () => {
    const stdout = JSON.stringify({
      issues: [
        {
          rule: { name: "aws_instance_invalid_type", severity: "error" },
          message: "bad",
          range: { filename: "ec2.tf", start: { line: 3 } },
        },
      ],
    });
    const [c] = parseTflintOutput(stdout);
    expect(c?.id).toBe(concernId("tflint", "aws_instance_invalid_type", "ec2.tf", 3));
    expect(c?.rule_id).toBe("tflint:aws_instance_invalid_type");
  });

  it("trivy hashes the AVD id, checkov the check id — both preserving code_snippet order", () => {
    const trivy = parseTrivyOutput(
      JSON.stringify({
        Results: [
          {
            Target: "main.tf",
            Misconfigurations: [{ AVDID: "AVD-AWS-0088", Status: "FAIL", CauseMetadata: { StartLine: 5 } }],
          },
        ],
      }),
    )[0];
    expect(trivy?.id).toBe(concernId("trivy", "AVD-AWS-0088", "main.tf", 5));
    expect(trivy?.rule_id).toBe("trivy:AVD-AWS-0088");

    const checkov = parseCheckovOutput(
      JSON.stringify({
        results: {
          failed_checks: [{ check_id: "CKV_AWS_18", file_path: "/s3.tf", file_line_range: [9, 12] }],
        },
      }),
    )[0];
    expect(checkov?.id).toBe(concernId("checkov", "CKV_AWS_18", "s3.tf", 9));
    expect(checkov?.rule_id).toBe("checkov:CKV_AWS_18");
  });
});

describe("attachSourceSnippets", () => {
  function concern(over: Partial<Concern> = {}): Concern {
    return {
      id: "x",
      source: "terraform-validate",
      rule_id: "terraform-validate:error",
      severity: "high",
      category: "correctness",
      evidence: "bad thing",
      location: { file: "main.tf", line: 2 },
      remediation_hint: null,
      ...over,
    };
  }

  it("reads the flagged line from disk for a concern with no scanner snippet", () => {
    const dir = mkdtempSync(join(tmpdir(), "tmnd-snip-"));
    writeFileSync(join(dir, "main.tf"), 'resource "x" "y" {\n  ami = "ami-123"\n}\n');
    const [out] = attachSourceSnippets([concern()], dir);
    expect(out?.code_snippet).toBe('ami = "ami-123"');
  });

  it("leaves an existing scanner snippet untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "tmnd-snip-"));
    writeFileSync(join(dir, "main.tf"), "line1\nline2\n");
    const [out] = attachSourceSnippets([concern({ code_snippet: "kept" })], dir);
    expect(out?.code_snippet).toBe("kept");
  });

  it("no-ops when the concern has no line or the file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "tmnd-snip-"));
    const [noLine] = attachSourceSnippets(
      [concern({ location: { file: "main.tf", line: null } })],
      dir,
    );
    expect(noLine?.code_snippet ?? null).toBeNull();
    const [noFile] = attachSourceSnippets([concern()], dir);
    expect(noFile?.code_snippet ?? null).toBeNull();
  });
});
describe("scanner output shape validation", () => {
  it("rejects valid-JSON / wrong-shape scanner output instead of trusting it", () => {
    // a scanner version bump that changes a field's TYPE must fail the parse
    // (callers degrade to `skipped`), not feed wrong-typed fields into concerns.
    expect(() => parseTflintOutput(JSON.stringify({ issues: [{ message: 42 }] }))).toThrow(
      /shape mismatch/,
    );
    expect(() => parseValidateOutput(JSON.stringify({ diagnostics: "broken" }))).toThrow(
      /shape mismatch/,
    );
    expect(() =>
      parseTrivyOutput(JSON.stringify({ Results: [{ Target: 7, Misconfigurations: [] }] })),
    ).toThrow(/shape mismatch/);
    expect(() =>
      parseCheckovOutput(JSON.stringify({ results: { failed_checks: [{ check_id: {} }] } })),
    ).toThrow(/shape mismatch/);
  });

  it("still tolerates the null / absent shapes the tools legitimately emit", () => {
    expect(parseTflintOutput(JSON.stringify({ issues: null }))).toEqual([]);
    expect(parseTrivyOutput(JSON.stringify({ Results: null }))).toEqual([]);
    expect(parseValidateOutput("")).toEqual([]);
    expect(parseCheckovOutput(JSON.stringify([{}, { results: {} }]))).toEqual([]);
  });
});
