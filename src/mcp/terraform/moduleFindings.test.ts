import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isFetchedModulePath } from "#app/mcp/terraform/moduleFindings";
import { parseCheckovOutput, parseTrivyOutput } from "#app/mcp/terraform/scanners";

// The shapes below are what trivy 0.74.0 and checkov 3.3.22 report on a Linux
// runner for a root that calls terraform-aws-modules/s3-bucket/aws 4.1.2 at
// env/dev/main.tf:24 with every public-access block turned off.
const REGISTRY_TARGET =
  "terraform-aws-modules/s3-bucket/aws/env/dev/.terraform/modules/uploads/main.tf";

function trivyFinding(id: string, startLine: number, occurrences: object[]) {
  return {
    ID: id,
    Severity: "HIGH",
    Message: `${id} message`,
    Status: "FAIL",
    CauseMetadata: { Resource: "module.uploads", StartLine: startLine, Occurrences: occurrences },
  };
}
const inModule = {
  Resource: "aws_s3_bucket_public_access_block.this[0]",
  Filename: REGISTRY_TARGET,
  Location: { StartLine: 912 },
};
const atCall = {
  Resource: "module.uploads",
  Filename: "env/dev/main.tf",
  Location: { StartLine: 24 },
};

const trivy = (target: string, misconfigurations: object[]) =>
  JSON.stringify({
    Results: [{ Target: target, Type: "terraform", Misconfigurations: misconfigurations }],
  });

describe("parseTrivyOutput — findings inside a fetched module", () => {
  it("reports a registry module's finding on the call that instantiates it", () => {
    const [c] = parseTrivyOutput(
      trivy(REGISTRY_TARGET, [trivyFinding("AWS-0086", 917, [inModule, atCall])]),
    );
    expect(c?.location).toEqual({ file: "env/dev/main.tf", line: 24 });
    expect(c?.rule_id).toBe("trivy:AWS-0086");
    expect(c?.evidence).toBe(
      "AWS-0086 message — inside the module: module.uploads.aws_s3_bucket_public_access_block.this[0] (main.tf:917)",
    );
    // the module's code is not where the reader is pointed
    expect(c?.code_snippet).toBeNull();
  });

  it("names the module itself when trivy traces the finding only to the call", () => {
    const [c] = parseTrivyOutput(trivy(REGISTRY_TARGET, [trivyFinding("AWS-0089", 25, [atCall])]));
    expect(c?.location).toEqual({ file: "env/dev/main.tf", line: 24 });
    expect(c?.evidence).toContain("inside the module: module.uploads (main.tf:25)");
  });

  it("merges one rule failing on several of the module's resources into one concern naming each", () => {
    const other = { ...inModule, Resource: "aws_s3_bucket_public_access_block.log[0]" };
    const out = parseTrivyOutput(
      trivy(REGISTRY_TARGET, [
        trivyFinding("AWS-0086", 917, [inModule, atCall]),
        trivyFinding("AWS-0086", 940, [other, atCall]),
      ]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.evidence).toContain(
      "this[0] (main.tf:917), module.uploads.aws_s3_bucket_public_access_block.log[0] (main.tf:940)",
    );
  });

  it("leaves the repository's own local module where trivy found it", () => {
    const local = { ...inModule, Filename: "modules/s3/main.tf" };
    const [c] = parseTrivyOutput(
      trivy("modules/s3/main.tf", [trivyFinding("AWS-0086", 5, [local, atCall])]),
    );
    expect(c?.location).toEqual({ file: "modules/s3/main.tf", line: 5 });
  });
});

describe("parseCheckovOutput — findings inside a fetched module", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "iw-modfind-"));
    mkdirSync(join(cwd, "env/dev"), { recursive: true });
    writeFileSync(
      join(cwd, "env/dev/main.tf"),
      'provider "aws" {}\n\nmodule "uploads" {\n  source = "terraform-aws-modules/s3-bucket/aws"\n}\n',
    );
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  // checkov reports a downloaded file relative to the directory it scanned
  const downloadDir = "/runner/_temp/iw-checkov-modules-x";
  const moduleFile =
    "/../../../_temp/iw-checkov-modules-x/github.com/terraform-aws-modules/terraform-aws-s3-bucket/8a0b697/main.tf";
  const check = (over: object) =>
    JSON.stringify({
      check_type: "terraform",
      results: {
        failed_checks: [
          {
            check_id: "CKV_AWS_53",
            check_name: "Ensure S3 bucket has block public ACLS enabled",
            file_path: moduleFile,
            file_line_range: [912, 921],
            ...over,
          },
        ],
      },
    });

  it("reports an input-driven finding on the caller checkov names", () => {
    const [c] = parseCheckovOutput(
      check({
        resource: "module.uploads.aws_s3_bucket_public_access_block.this[0]",
        caller_file_path: "/env/dev/main.tf",
        caller_file_line_range: [24, 34],
      }),
      "/runner/work/repo/infra",
      downloadDir,
    );
    expect(c?.location).toEqual({ file: "env/dev/main.tf", line: 24 });
    expect(c?.evidence).toBe(
      "Ensure S3 bucket has block public ACLS enabled — inside the module: module.uploads.aws_s3_bucket_public_access_block.this[0] (main.tf:912)",
    );
  });

  it("finds the call by name when checkov names only the calling file", () => {
    const [c] = parseCheckovOutput(
      check({
        resource: "module.uploads.aws_s3_bucket.this",
        caller_file_path: null,
        breadcrumbs: { source_module_: [{ path: join(cwd, "env/dev/main.tf") }] },
      }),
      cwd,
      join(cwd, "..", "..", "..", "_temp", "iw-checkov-modules-x"),
    );
    expect(c?.location).toEqual({ file: "env/dev/main.tf", line: 3 });
  });

  it("leaves a local module reached from a single root's scan alone", () => {
    const [c] = parseCheckovOutput(
      check({
        file_path: "/../../modules/s3/main.tf",
        resource: "module.data.aws_s3_bucket.this",
        caller_file_path: "/main.tf",
        caller_file_line_range: [3, 6],
      }),
      join(cwd, "env/dev"),
      downloadDir,
    );
    expect(c?.location).toEqual({ file: "../../modules/s3/main.tf", line: 912 });
  });
});

describe("isFetchedModulePath", () => {
  it("knows terraform's and checkov's module directories in the tree", () => {
    expect(isFetchedModulePath("env/dev/.terraform/modules/x/main.tf")).toBe(true);
    expect(isFetchedModulePath(".external_modules/github.com/o/r/main.tf")).toBe(true);
    expect(isFetchedModulePath("../../modules/s3/main.tf")).toBe(false);
  });
});
