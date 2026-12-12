import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { coverageGaps } from "#app/mcp/terraform/scanCoverage";
import {
  attachSourceSnippets,
  checkovSkipPaths,
  computeRegressions,
  computeRemediationVerdict,
  mergeVariableRuns,
  parseCheckovOutput,
  parseFmtOutput,
  parseRequiredProviders,
  parseResourceArguments,
  parseTflintOutput,
  parseTrivyOutput,
  parseValidateOutput,
  partitionByKey,
  regressionIdsByKey,
  trivyArgs,
  trivyRuns,
  withVariableRunGap,
} from "#app/mcp/terraform/scanners";
import { treeLayout } from "#app/mcp/terraform/treeLayout";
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
                    {
                      Number: 12,
                      Content: '    cidr_blocks = ["0.0.0.0/0"]',
                      IsCause: true,
                    },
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
            {
              AVDID: "AVD-AWS-0001",
              Status: "FAIL",
              CauseMetadata: { StartLine: 2 },
            },
          ],
        },
      ],
    });
    expect(parseTrivyOutput(stdout)[0]?.code_snippet ?? null).toBeNull();
  });
});

describe("scanner language tagging", () => {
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
    expect(concerns.find((c) => c.location.file === "k8s/deploy.yaml")?.language).toBe(
      "kubernetes",
    );
  });

  it("leaves language undefined for an unmodelled trivy Type", () => {
    const stdout = JSON.stringify({
      Results: [
        {
          Target: "x.yaml",
          Type: "rbac",
          Misconfigurations: [{ ID: "R1", Status: "FAIL" }],
        },
      ],
    });
    expect(parseTrivyOutput(stdout)[0]?.language).toBeUndefined();
  });

  it("tags a checkov concern with the language from the block check_type", () => {
    const stdout = JSON.stringify([
      {
        check_type: "cloudformation",
        results: {
          failed_checks: [
            {
              check_id: "CKV_AWS_20",
              file_path: "/t.yaml",
              file_line_range: [1, 2],
            },
          ],
        },
      },
      {
        check_type: "kubernetes",
        results: {
          failed_checks: [
            {
              check_id: "CKV_K8S_1",
              file_path: "/d.yaml",
              file_line_range: [3, 4],
            },
          ],
        },
      },
    ]);
    const concerns = parseCheckovOutput(stdout);
    expect(concerns.find((c) => c.location.file === "t.yaml")?.language).toBe("cloudformation");
    expect(concerns.find((c) => c.location.file === "d.yaml")?.language).toBe("kubernetes");
  });
});

describe("trivy runs", () => {
  const provider = 'provider "aws" {\n  region = "eu-west-1"\n}\nvariable "x" {}\n';
  const tree = (files: Record<string, string>) => {
    const d = mkdtempSync(join(tmpdir(), "trivy-runs-"));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(d, rel)), { recursive: true });
      writeFileSync(join(d, rel), text);
    }
    return d;
  };

  it("loads a single root's auto-loaded files in the one whole-tree run, in Terraform's order", () => {
    const d = tree({
      "main.tf": provider,
      "b.auto.tfvars": "x = 1\n",
      "terraform.tfvars": "x = 1\n",
      "a.auto.tfvars.json": '{"x": 1}',
    });
    const runs = trivyRuns(treeLayout(d), undefined);
    expect(runs).toHaveLength(1);
    expect(trivyArgs(runs[0] as (typeof runs)[number])).toEqual([
      "config",
      "--format",
      "json",
      "--quiet",
      "--cache-backend",
      "memory",
      "--tf-vars",
      "terraform.tfvars",
      "--tf-vars",
      "a.auto.tfvars.json",
      "--tf-vars",
      "b.auto.tfvars",
      ".",
    ]);
  });

  it("gives each root its own runs, with the other roots skipped", () => {
    const call = 'module "sg" {\n  source = "../../modules/sg"\n}\n';
    const d = tree({
      "modules/sg/main.tf": 'variable "x" {}\n',
      "envs/dev/main.tf": provider + call,
      "envs/dev/terraform.tfvars": "x = 1\n",
      "envs/prod/main.tf": provider + call,
      "envs/prod/vars/prod.tfvars": "x = 2\n",
      "envs/qa/main.tf": provider,
    });
    const runs = trivyRuns(treeLayout(d), undefined);
    expect(runs).toEqual([
      { tfVars: [], skipDirs: [] },
      {
        tfVars: ["envs/dev/terraform.tfvars"],
        skipDirs: ["envs/prod", "envs/qa"],
        keep: ["envs/dev", "modules/sg"],
      },
      {
        tfVars: ["envs/prod/vars/prod.tfvars"],
        skipDirs: ["envs/dev", "envs/qa"],
        keep: ["envs/prod", "modules/sg"],
      },
    ]);
    // a scoped scan runs only the roots it covers, and skips the rest in the whole-tree run
    expect(trivyRuns(treeLayout(d), ["envs/prod", "modules/sg"])).toEqual([
      { tfVars: [], skipDirs: ["envs/dev", "envs/qa"] },
      {
        tfVars: ["envs/prod/vars/prod.tfvars"],
        skipDirs: ["envs/dev", "envs/qa"],
        keep: ["envs/prod", "modules/sg"],
      },
    ]);
  });
});

describe("checkovSkipPaths", () => {
  it("anchors each pattern, and drops one that would also match a directory the scan reads", () => {
    expect(checkovSkipPaths(["envs/dev", "envs/prod"], ["envs/prod"])).toEqual([
      "--skip-path",
      "(^|/)envs/prod$",
    ]);
    expect(checkovSkipPaths(["envs/prod", "nested/envs/prod"], ["envs/prod"])).toEqual([]);
    expect(checkovSkipPaths(["a.b", "aXb"], ["a.b"])).toEqual(["--skip-path", "(^|/)a\\.b$"]);
  });
});

describe("parseCheckovOutput null fields", () => {
  // checkov 3 writes `null` for a check without a guideline (and for bc_check_id,
  // details …). One such check in a large scan used to fail the whole parse, and
  // checkov was reported as not run.
  it("keeps every finding when a check carries null fields", () => {
    const stdout = JSON.stringify({
      check_type: "terraform",
      results: {
        failed_checks: [
          {
            check_id: "CKV_AWS_394",
            bc_check_id: null,
            check_name: "Ensure the bucket is encrypted",
            file_path: "/main.tf",
            file_line_range: [1, 3],
            guideline: null,
            severity: null,
            details: [],
          },
          {
            check_id: "CKV_AWS_18",
            check_name: "Ensure the bucket has access logging enabled",
            file_path: "/main.tf",
            file_line_range: [1, 3],
            guideline: "https://docs.example/s3-logging",
          },
        ],
      },
    });
    const concerns = parseCheckovOutput(stdout);
    expect(concerns.map((c) => c.rule_id)).toEqual(["checkov:CKV_AWS_394", "checkov:CKV_AWS_18"]);
    expect(concerns[0]?.remediation_hint).toBeNull();
  });
});

describe("parseCheckovOutput severity", () => {
  const failed = (check_id: string, severity?: string) =>
    JSON.stringify({
      check_type: "terraform",
      results: {
        failed_checks: [
          { check_id, check_name: "x", file_path: "/main.tf", file_line_range: [1, 3], severity },
        ],
      },
    });

  it("rates a check checkov leaves unrated from the engine's table", () => {
    // SSH open to the internet: rated as trivy rates the same misconfiguration
    expect(parseCheckovOutput(failed("CKV_AWS_24"))[0]?.severity).toBe("high");
    // a hard-coded provider key
    expect(parseCheckovOutput(failed("CKV_AWS_41"))[0]?.severity).toBe("critical");
    // a check newer than the table
    expect(parseCheckovOutput(failed("CKV_AWS_99999"))[0]?.severity).toBe("medium");
  });

  it("keeps the severity checkov reports when it has one", () => {
    expect(parseCheckovOutput(failed("CKV_AWS_24", "LOW"))[0]?.severity).toBe("low");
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
            Misconfigurations: [
              {
                AVDID: "AVD-AWS-0088",
                Status: "FAIL",
                CauseMetadata: { StartLine: 5 },
              },
            ],
          },
        ],
      }),
    )[0];
    expect(trivy?.id).toBe(concernId("trivy", "AVD-AWS-0088", "main.tf", 5));
    expect(trivy?.rule_id).toBe("trivy:AVD-AWS-0088");

    const checkov = parseCheckovOutput(
      JSON.stringify({
        results: {
          failed_checks: [
            {
              check_id: "CKV_AWS_18",
              file_path: "/s3.tf",
              file_line_range: [9, 12],
            },
          ],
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
    const dir = mkdtempSync(join(tmpdir(), "akw-snip-"));
    writeFileSync(join(dir, "main.tf"), 'resource "x" "y" {\n  ami = "ami-123"\n}\n');
    const [out] = attachSourceSnippets([concern()], dir);
    expect(out?.code_snippet).toBe('ami = "ami-123"');
  });

  it("leaves an existing scanner snippet untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "akw-snip-"));
    writeFileSync(join(dir, "main.tf"), "line1\nline2\n");
    const [out] = attachSourceSnippets([concern({ code_snippet: "kept" })], dir);
    expect(out?.code_snippet).toBe("kept");
  });

  it("no-ops when the concern has no line or the file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "akw-snip-"));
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

describe("parseFmtOutput", () => {
  it("emits one low-severity style concern per unformatted file", () => {
    const concerns = parseFmtOutput("main.tf\nmodules/net/vpc.tf\n");
    expect(concerns).toHaveLength(2);
    expect(concerns[0]).toMatchObject({
      source: "terraform-fmt",
      rule_id: "terraform-fmt:unformatted",
      severity: "low",
      category: "style",
      location: { file: "main.tf", line: null },
    });
    expect(concerns[1]!.location.file).toBe("modules/net/vpc.tf");
  });

  it("returns nothing for empty output", () => {
    expect(parseFmtOutput("\n  \n")).toEqual([]);
  });
});

describe("parseTrivyOutput", () => {
  const sample = JSON.stringify({
    Results: [
      {
        Target: "main.tf",
        Class: "config",
        Type: "terraform",
        Misconfigurations: [
          {
            ID: "AVD-AWS-0088",
            AVDID: "AVD-AWS-0088",
            Title: "S3 Data should be encrypted",
            Description: "S3 encryption should be enabled for buckets at rest.",
            Message: "Bucket does not have encryption enabled",
            Resolution: "Enable server-side encryption",
            Severity: "CRITICAL",
            References: ["https://avd.aquasec.com/misconfig/avd-aws-0088"],
            Status: "FAIL",
            CauseMetadata: { StartLine: 1, EndLine: 1 },
          },
        ],
      },
    ],
  });

  it("maps a trivy misconfiguration to a security concern with lowercased severity", () => {
    const [concern] = parseTrivyOutput(sample);
    expect(concern).toMatchObject({
      source: "trivy",
      rule_id: "trivy:AVD-AWS-0088",
      severity: "critical",
      category: "security",
      // the instance-specific Message is preferred over the generic Description
      evidence: "Bucket does not have encryption enabled",
      remediation_hint: "Enable server-side encryption",
      location: { file: "main.tf", line: 1 },
    });
  });

  it("drops Status: PASS misconfigurations (defensive against --include-non-failures)", () => {
    const withPass = JSON.stringify({
      Results: [
        {
          Target: "main.tf",
          Misconfigurations: [
            {
              AVDID: "AVD-AWS-0001",
              Severity: "HIGH",
              Status: "PASS",
              CauseMetadata: { StartLine: 4 },
            },
            {
              AVDID: "AVD-AWS-0002",
              Severity: "HIGH",
              Status: "FAIL",
              CauseMetadata: { StartLine: 9 },
            },
          ],
        },
      ],
    });
    const concerns = parseTrivyOutput(withPass);
    expect(concerns).toHaveLength(1);
    expect(concerns[0]!.rule_id).toBe("trivy:AVD-AWS-0002");
  });

  it("treats a zero/absent StartLine as a null line", () => {
    const noLine = JSON.stringify({
      Results: [
        {
          Target: "main.tf",
          Misconfigurations: [{ AVDID: "AVD-X", Severity: "LOW" }],
        },
      ],
    });
    expect(parseTrivyOutput(noLine)[0]!.location.line).toBeNull();
  });

  it("tolerates a null/empty Results array", () => {
    expect(parseTrivyOutput(JSON.stringify({ Results: null }))).toEqual([]);
    expect(parseTrivyOutput("{}")).toEqual([]);
  });
});

describe("parseCheckovOutput", () => {
  const single = JSON.stringify({
    results: {
      failed_checks: [
        {
          check_id: "CKV_AWS_18",
          check_name: "Ensure the S3 bucket has access logging enabled",
          severity: "HIGH",
          file_path: "main.tf",
          file_line_range: [3, 7],
          guideline: "https://docs.example/s3-logging",
        },
      ],
    },
  });

  it("maps a failed check to a concern using the range start line", () => {
    const [concern] = parseCheckovOutput(single);
    expect(concern).toMatchObject({
      source: "checkov",
      rule_id: "checkov:CKV_AWS_18",
      severity: "high",
      category: "security",
      location: { file: "main.tf", line: 3 },
      remediation_hint: "https://docs.example/s3-logging",
    });
  });

  it("handles checkov's multi-framework array form", () => {
    const arr = `[${single},${single}]`;
    expect(parseCheckovOutput(arr)).toHaveLength(2);
  });

  it("defaults missing severity to medium", () => {
    const noSev = JSON.stringify({
      results: { failed_checks: [{ check_id: "CKV_X", file_path: "a.tf" }] },
    });
    expect(parseCheckovOutput(noSev)[0]!.severity).toBe("medium");
  });

  it("normalizes a 0 start line to null (matches the reviewer, so the id is stable)", () => {
    const zeroLine = JSON.stringify({
      results: {
        failed_checks: [{ check_id: "CKV_X", file_path: "a.tf", file_line_range: [0, 0] }],
      },
    });
    expect(parseCheckovOutput(zeroLine)[0]!.location.line).toBeNull();
  });
});

describe("parseTflintOutput", () => {
  it("maps tflint severities to the concern scale", () => {
    const sample = JSON.stringify({
      issues: [
        {
          rule: {
            name: "terraform_unused_declarations",
            severity: "warning",
            link: "https://x",
          },
          message: 'variable "unused" is declared but not used',
          range: { filename: "main.tf", start: { line: 9 } },
        },
      ],
    });
    const [concern] = parseTflintOutput(sample);
    expect(concern).toMatchObject({
      source: "tflint",
      rule_id: "tflint:terraform_unused_declarations",
      severity: "medium",
      category: "style",
      location: { file: "main.tf", line: 9 },
    });
  });
});

describe("parseValidateOutput", () => {
  it("keeps real errors as high-severity correctness concerns", () => {
    const sample = JSON.stringify({
      diagnostics: [
        {
          severity: "error",
          summary: "Reference to undeclared resource",
          detail: "A managed resource has not been declared.",
          range: { filename: "main.tf", start: { line: 12 } },
        },
      ],
    });
    const [concern] = parseValidateOutput(sample);
    expect(concern).toMatchObject({
      source: "terraform-validate",
      severity: "high",
      category: "correctness",
      location: { file: "main.tf", line: 12 },
    });
  });

  it("drops uninitialized-directory noise (not a real best-practice issue)", () => {
    const sample = JSON.stringify({
      diagnostics: [
        {
          severity: "error",
          summary: "Missing required provider",
          detail: "please run terraform init",
        },
      ],
    });
    expect(parseValidateOutput(sample)).toEqual([]);
  });

  it("ignores warning-level diagnostics", () => {
    const sample = JSON.stringify({
      diagnostics: [{ severity: "warning", summary: "Deprecated attribute" }],
    });
    expect(parseValidateOutput(sample)).toEqual([]);
  });

  it("drops environmental plugin-load errors (Bug 3 — not a best-practice defect)", () => {
    // after `terraform init`, a crashed/absent provider plugin surfaces as an
    // error diagnostic; it must not become a false-positive correctness concern.
    const sample = JSON.stringify({
      diagnostics: [
        {
          severity: "error",
          summary: "Failed to load plugin schemas",
          detail: "plugin did not respond",
        },
      ],
    });
    expect(parseValidateOutput(sample)).toEqual([]);
  });
});

describe("parseRequiredProviders", () => {
  it("ignores the WORD in a comment — it matches the block, not the substring", () => {
    // Regression, and a live one: `fixtures/terraform-bad` says "missing
    // required_providers (tflint)" in a header comment. The old substring scan
    // hit that, then brace-matched from the next `{` in the file — an
    // `aws_s3_bucket` resource — and reported providers named `bucket` and
    // `acl`. Every consumer inherited it, including a registry lookup for a
    // provider called `bucket`.
    const hcl = `# an unused variable + missing required_providers (tflint)

resource "aws_s3_bucket" "data" {
  bucket = "example-fixture"
  acl    = "public-read"
}`;
    expect(parseRequiredProviders(hcl)).toEqual([]);
  });

  it("ignores a header that is itself commented out", () => {
    expect(parseRequiredProviders(`# required_providers {\nresource "a" "b" { x = "y" }`)).toEqual(
      [],
    );
  });

  it("still finds the block written on one line", () => {
    // the stricter match must not cost a real declaration: here the header is
    // preceded by `{ ` rather than a newline.
    expect(parseRequiredProviders(`terraform { required_providers { aws = "~> 4.0" } }`)).toEqual([
      { name: "aws", source: null, version: "~> 4.0", major: 4 },
    ]);
  });

  it("finds every block in a file, not just the first", () => {
    const hcl = `terraform {
  required_providers {
    aws = "~> 5.0"
  }
}
terraform {
  required_providers {
    azurerm = "~> 3.0"
  }
}`;
    expect(parseRequiredProviders(hcl).map((r) => r.name)).toEqual(["aws", "azurerm"]);
  });

  it("parses the object form with source + version and resolves the major", () => {
    const hcl = `
      terraform {
        required_providers {
          aws = {
            source  = "hashicorp/aws"
            version = "~> 5.0"
          }
          random = {
            source  = "hashicorp/random"
            version = ">= 3.1, < 4.0"
          }
        }
      }`;
    expect(parseRequiredProviders(hcl)).toEqual([
      { name: "aws", source: "hashicorp/aws", version: "~> 5.0", major: 5 },
      {
        name: "random",
        source: "hashicorp/random",
        version: ">= 3.1, < 4.0",
        major: 3,
      },
    ]);
  });

  it("parses the legacy string form", () => {
    const hcl = `required_providers { aws = "~> 4.0" }`;
    expect(parseRequiredProviders(hcl)).toEqual([
      { name: "aws", source: null, version: "~> 4.0", major: 4 },
    ]);
  });

  it("does not mistake an object's inner source/version lines for providers", () => {
    const hcl = `required_providers { aws = { source = "hashicorp/aws", version = "~> 5.0" } }`;
    const out = parseRequiredProviders(hcl);
    expect(out.map((p) => p.name)).toEqual(["aws"]);
  });

  it("returns nothing when there is no required_providers block", () => {
    expect(parseRequiredProviders('resource "aws_s3_bucket" "b" {}')).toEqual([]);
  });

  it("dedups a provider declared in more than one block (first wins)", () => {
    const hcl = `
      required_providers { aws = { version = "~> 5.0" } }
      required_providers { aws = { version = "~> 4.0" } }`;
    const out = parseRequiredProviders(hcl);
    expect(out).toHaveLength(1);
    expect(out[0]!.major).toBe(5);
  });
});

describe("computeRemediationVerdict (independently re-verifiable ✗→✓)", () => {
  it("verifies when every original concern id is gone from the re-scan", () => {
    const verdict = computeRemediationVerdict(["a", "b", "c"], new Set(["x", "y"]));
    expect(verdict).toEqual({
      verified: true,
      resolved: ["a", "b", "c"],
      remaining: [],
    });
  });

  it("does NOT verify when a concern is still present — the claim can't outrun the re-scan", () => {
    // the core C2 regression: even if the agent asserts success, a concern still
    // present in the fresh scan lands in `remaining` and `verified` is false.
    const verdict = computeRemediationVerdict(["a", "b"], new Set(["b"]));
    expect(verdict.verified).toBe(false);
    expect(verdict.resolved).toEqual(["a"]);
    expect(verdict.remaining).toEqual(["b"]);
  });

  it("reports all remaining when nothing was fixed", () => {
    const verdict = computeRemediationVerdict(["a", "b"], new Set(["a", "b", "c"]));
    expect(verdict.verified).toBe(false);
    expect(verdict.remaining).toEqual(["a", "b"]);
    expect(verdict.resolved).toEqual([]);
  });

  it("verifies vacuously for an empty concern set", () => {
    expect(computeRemediationVerdict([], new Set(["a"]))).toEqual({
      verified: true,
      resolved: [],
      remaining: [],
    });
  });
});

describe("computeRegressions", () => {
  it("returns ids present now but absent from the baseline (current − baseline)", () => {
    expect(computeRegressions(["a", "b"], ["b", "c", "d"])).toEqual(["c", "d"]);
  });

  it("is empty when the fix introduced nothing new (even if it didn't resolve everything)", () => {
    expect(computeRegressions(["a", "b", "c"], ["a", "b"])).toEqual([]);
  });

  it("sorts and de-dups its output for a stable PR body", () => {
    expect(computeRegressions(new Set(["a"]), ["z", "c", "c", "m"])).toEqual(["c", "m", "z"]);
  });

  it("treats an empty baseline as everything-new", () => {
    expect(computeRegressions([], ["a", "b"])).toEqual(["a", "b"]);
  });
});

describe("partitionByKey (✗→✓ on line-independent keys)", () => {
  it("marks a concern RESOLVED only when its key is gone from the re-scan", () => {
    const v = partitionByKey(
      [
        { id: "id-imds", key: "k-imds" },
        { id: "id-cidr", key: "k-cidr" },
      ],
      new Set(["k-cidr"]), // imds key gone (fixed), cidr key still present
    );
    expect(v.resolved).toEqual(["id-imds"]);
    expect(v.remaining).toEqual(["id-cidr"]);
    expect(v.verified).toBe(false);
  });

  it("the regression-bug scenario: a line-SHIFTED unfixed concern is NOT falsely resolved", () => {
    // The fix added lines above an unfixed concern, so its id changed (line 76 →
    // 95) but its KEY (source|rule|file) is stable. Requesting the old id with the
    // old key, and the re-scan still carrying that key, must report it REMAINING.
    const v = partitionByKey([{ id: "id-line76", key: "k-cidr" }], new Set(["k-cidr"]));
    expect(v.resolved).toEqual([]);
    expect(v.remaining).toEqual(["id-line76"]);
  });
});

describe("regressionIdsByKey (on line-independent keys)", () => {
  it("does NOT flag a pre-existing concern that merely shifted lines", () => {
    // baseline had key k-cidr; after the fix it's still present (at a new line/id)
    // — same key, so NOT a regression (the raw-id diff would have flagged it).
    const regressions = regressionIdsByKey(
      [{ id: "id-line95", key: "k-cidr" }],
      new Set(["k-cidr"]),
    );
    expect(regressions).toEqual([]);
  });

  it("flags a genuinely new (rule, file) defect the fix introduced", () => {
    const regressions = regressionIdsByKey(
      [
        { id: "id-old", key: "k-old" },
        { id: "id-new", key: "k-new" },
      ],
      new Set(["k-old"]),
    );
    expect(regressions).toEqual(["id-new"]);
  });

  it("returns one representative id per new key (dedups by key) and sorts", () => {
    const regressions = regressionIdsByKey(
      [
        { id: "id-b", key: "k-new" },
        { id: "id-a", key: "k-new" },
        { id: "id-z", key: "k-other" },
      ],
      new Set<string>(),
    );
    // one id per new key, sorted; k-new keeps its FIRST-seen id (id-b)
    expect(regressions).toEqual(["id-b", "id-z"]);
  });
});

describe("parseResourceArguments", () => {
  it("extracts top-level attribute + nested-block names, excluding meta-args", () => {
    const hcl = `
      resource "aws_s3_bucket" "b" {
        bucket = "my-bucket"
        count  = 2
        tags   = { Env = "prod" }
        versioning {
          enabled = true
        }
        lifecycle {
          prevent_destroy = true
        }
      }`;
    const r = parseResourceArguments(hcl)[0]!;
    expect(r.resourceType).toBe("aws_s3_bucket");
    expect(r.name).toBe("b");
    expect([...r.args].sort()).toEqual(["bucket", "tags", "versioning"]);
    // count + lifecycle are meta-arguments, never schema args.
    expect(r.args).not.toContain("count");
    expect(r.args).not.toContain("lifecycle");
  });

  it("reads a dynamic block's label as the generated block name", () => {
    const hcl = `
      resource "aws_security_group" "sg" {
        name = "sg"
        dynamic "ingress" {
          for_each = var.rules
          content { from_port = ingress.value.port }
        }
      }`;
    const r = parseResourceArguments(hcl)[0]!;
    expect(r.args).toContain("ingress");
    expect(r.args).toContain("name");
    expect(r.args).not.toContain("dynamic");
  });

  it("is not fooled by interpolation braces or commented lines", () => {
    const hcl = `
      resource "aws_instance" "i" {
        ami           = "\${data.aws_ami.x.id}"
        # bogus = "commented out"
        instance_type = "t3.micro"
      }`;
    const r = parseResourceArguments(hcl)[0]!;
    expect([...r.args].sort()).toEqual(["ami", "instance_type"]);
    expect(r.args).not.toContain("bogus");
  });

  it("does not pick up nested-block attributes as top-level args", () => {
    const hcl = `
      resource "aws_s3_bucket" "b" {
        bucket = "x"
        server_side_encryption_configuration {
          rule {
            apply_server_side_encryption_by_default {
              sse_algorithm = "aws:kms"
            }
          }
        }
      }`;
    const r = parseResourceArguments(hcl)[0]!;
    expect(r.args).toContain("bucket");
    expect(r.args).toContain("server_side_encryption_configuration");
    expect(r.args).not.toContain("sse_algorithm");
    expect(r.args).not.toContain("rule");
  });

  it("handles multiple resources and ignores non-resource blocks", () => {
    const hcl = `
      variable "x" { type = string }
      resource "aws_s3_bucket" "a" { bucket = "a" }
      resource "aws_s3_bucket" "b" { bucket = "b" }`;
    const rs = parseResourceArguments(hcl);
    expect(rs.map((r) => r.name)).toEqual(["a", "b"]);
  });

  it("is not fooled by an escaped quote inside a string value", () => {
    const hcl = `
      resource "aws_iam_role" "r" {
        description = "a \\"quoted\\" word { not a block"
        name        = "r"
      }`;
    const r = parseResourceArguments(hcl)[0]!;
    expect([...r.args].sort()).toEqual(["description", "name"]);
  });

  it("skips a heredoc body (no fabricated args, no brace corruption)", () => {
    const hcl = `
      resource "aws_iam_role" "r" {
        name               = "r"
        assume_role_policy = <<-EOT
          {
            "Version": "2012-10-17",
            "fake_arg": "should not be parsed"
          }
        EOT
        tags = { Env = "prod" }
      }`;
    const r = parseResourceArguments(hcl)[0]!;
    expect([...r.args].sort()).toEqual(["assume_role_policy", "name", "tags"]);
    expect(r.args).not.toContain("fake_arg");
    expect(r.args).not.toContain("Version");
  });
});

describe("parseRequiredProviders (constraint edge cases)", () => {
  it("yields a null major for an unconstrained provider", () => {
    const hcl = `required_providers { aws = { source = "hashicorp/aws" } }`;
    expect(parseRequiredProviders(hcl)).toEqual([
      { name: "aws", source: "hashicorp/aws", version: null, major: null },
    ]);
  });

  it("reads a bare integer constraint's major", () => {
    const hcl = `required_providers { aws = { version = "5" } }`;
    expect(parseRequiredProviders(hcl)[0]).toMatchObject({ major: 5 });
  });
});

describe("parseTflintOutput (severity + fallbacks)", () => {
  const issue = (rule: Record<string, unknown> | undefined, message?: string) =>
    JSON.stringify({
      issues: [{ rule, message, range: { filename: "a.tf" } }],
    });

  it("maps error to high and an unknown severity to low", () => {
    const [error] = parseTflintOutput(issue({ name: "r", severity: "error" }));
    expect(error).toMatchObject({ severity: "high" });
    const [notice] = parseTflintOutput(issue({ name: "r", severity: "notice" }));
    expect(notice).toMatchObject({ severity: "low" });
  });

  it("falls back to 'issue' for a missing rule name and a null line", () => {
    const [c] = parseTflintOutput(issue(undefined));
    expect(c).toMatchObject({
      rule_id: "tflint:issue",
      evidence: "issue",
      location: { file: "a.tf", line: null },
    });
  });
});

describe("parseCheckovOutput (missing check id)", () => {
  it("falls back to 'issue' for the rule and evidence", () => {
    const json = JSON.stringify({
      results: { failed_checks: [{ file_path: "a.tf" }] },
    });
    const [c] = parseCheckovOutput(json);
    expect(c).toMatchObject({ rule_id: "checkov:issue", evidence: "issue" });
  });
});

describe("withVariableRunGap", () => {
  const outcome = { source: "trivy" as const, ran: true, concerns: [] };

  it("leaves an outcome alone when every variable-file run ran", () => {
    expect(withVariableRunGap(outcome, [])).toBe(outcome);
  });

  it("marks a scanner whose per-variable-file run did not run as partly unread", () => {
    const marked = withVariableRunGap(outcome, ["envs/prod.tfvars"]);

    expect(marked.ran).toBe(true);
    // the gate reads it as a coverage gap, so a zero count is not taken for clean
    expect(coverageGaps([marked])).toEqual([
      expect.stringContaining("trivy did not run with 1 variable file(s) (envs/prod.tfvars)"),
    ]);
  });

  it("names the first few files and counts the rest", () => {
    const marked = withVariableRunGap(outcome, ["a.tfvars", "b.tfvars", "c.tfvars", "d.tfvars"]);
    expect(marked.partial?.[0]?.reason).toContain("(a.tfvars; b.tfvars; c.tfvars (and 1 more))");
  });
});

describe("mergeVariableRuns", () => {
  const finding = (file: string) => concern("trivy", "AVD-AWS-0001", file, 1, "high");
  function concern(
    source: "trivy",
    rule: string,
    file: string,
    line: number,
    severity: "high",
  ): Concern {
    return {
      id: concernId(source, rule, file, line),
      source,
      rule_id: rule,
      severity,
      category: "security",
      evidence: "open",
      location: { file, line },
      remediation_hint: null,
    } as Concern;
  }

  it("runs the variable-file runs together but attributes by input order, not finish order", async () => {
    const shared = finding("env/main.tf");
    const runs = [
      { tfVars: ["slow.tfvars"], keep: ["env"] },
      { tfVars: ["fast.tfvars"], keep: ["env"] },
    ];
    let running = 0;
    let peak = 0;
    const merged = await mergeVariableRuns([], runs, async (run) => {
      running++;
      peak = Math.max(peak, running);
      // the first run finishes LAST
      await new Promise((resolve) => setTimeout(resolve, run.tfVars[0] === "slow.tfvars" ? 30 : 1));
      running--;
      return [shared];
    });

    expect(peak).toBe(2);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.evidence).toContain("slow.tfvars");
  });
});

describe("parseResourceArguments over comments", () => {
  const HIDDEN_HCL = [
    '/* c */ resource "aws_db_instance" "inline" {',
    '  identifier = "inline"',
    "}",
    "/*",
    'resource "aws_db_instance" "commented" {',
    '  identifier = "commented"',
    "}",
    "*/",
    '# resource "aws_s3_bucket" "hashed" {}',
    'resource "aws_s3_bucket" "real" { # { a stray brace in a comment',
    '  bucket = "real"',
    "}",
  ].join("\n");

  it("reads a header after an inline comment, skips a commented one, and finds the header's own brace", () => {
    expect(parseResourceArguments(HIDDEN_HCL)).toEqual([
      { resourceType: "aws_db_instance", name: "inline", args: ["identifier"] },
      { resourceType: "aws_s3_bucket", name: "real", args: ["bucket"] },
    ]);
  });
});
