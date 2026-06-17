import { describe, expect, it } from "vitest";
import { parseCheckovOutput, parseTrivyOutput } from "#app/mcp/terraform/scanners";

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
