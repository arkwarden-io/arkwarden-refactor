import { describe, expect, it } from "vitest";
import { staleReferenceReason, staleReferences } from "#app/mcp/terraform/refactor/references";

const move = (from: string, to: string, root = "env/dev") => ({ from, to, root });
const BUCKET = move("aws_s3_bucket.data", "module.data.aws_s3_bucket.this");

describe("staleReferences", () => {
  it("finds a relocated address still named in an expression or an interpolation", () => {
    const hcl = [
      'module "data" {',
      '  source = "../../modules/s3"',
      "}",
      'resource "aws_iam_policy" "reader" {',
      '  policy = "${aws_s3_bucket.data.arn}/*"',
      "}",
      'output "arn" {',
      "  value = aws_s3_bucket.data.arn",
      "}",
    ].join("\n");
    expect(staleReferences([{ path: "env/dev/main.tf", hcl }], [BUCKET])).toEqual([
      { file: "env/dev/main.tf", line: 5, address: "aws_s3_bucket.data" },
      { file: "env/dev/main.tf", line: 8, address: "aws_s3_bucket.data" },
    ]);
  });

  it("ignores the moved block itself, comments, look-alike addresses and other roots", () => {
    const hcl = [
      "# aws_s3_bucket.data moved into the module",
      "moved {",
      "  from = aws_s3_bucket.data",
      "  to   = module.data.aws_s3_bucket.this",
      "}",
      'output "a" { value = data.aws_s3_bucket.data.arn } // a data source of the same name',
      'output "b" { value = module.data.aws_s3_bucket.data }',
      'output "c" { value = aws_s3_bucket.data_logs.arn }',
    ].join("\n");
    const prod = { path: "env/prod/main.tf", hcl: 'output "x" { value = aws_s3_bucket.data.arn }' };
    expect(staleReferences([{ path: "env/dev/main.tf", hcl }, prod], [BUCKET])).toEqual([]);
  });

  it("finds a relocated address named in depends_on", () => {
    const hcl = 'resource "aws_iam_role" "app" {\n  depends_on = [aws_s3_bucket.data]\n}';
    expect(staleReferences([{ path: "env/dev/main.tf", hcl }], [BUCKET])).toEqual([
      { file: "env/dev/main.tf", line: 2, address: "aws_s3_bucket.data" },
    ]);
  });

  it("leaves an address the change did not actually remove", () => {
    const hcl = 'resource "aws_s3_bucket" "data" {}\noutput "a" { value = aws_s3_bucket.data.arn }';
    expect(staleReferences([{ path: "env/dev/main.tf", hcl }], [BUCKET])).toEqual([]);
  });

  it("follows an instance key and a renamed module call", () => {
    const hcl = [
      'output "logs" { value = aws_s3_bucket.data["logs"].arn }',
      'output "app" { value = module.app.bucket_arn }',
    ].join("\n");
    const moves = [
      move('aws_s3_bucket.data["logs"]', 'module.data["logs"].aws_s3_bucket.this'),
      move("module.app", "module.platform"),
    ];
    expect(
      staleReferences([{ path: "env/dev/main.tf", hcl }], moves).map((s) => s.address),
    ).toEqual(["aws_s3_bucket.data", "module.app"]);
  });

  it("reads the root's own files only, at the top level when the root is '.'", () => {
    const top = { path: "main.tf", hcl: 'output "a" { value = aws_s3_bucket.data.arn }' };
    const nested = {
      path: "modules/x/main.tf",
      hcl: 'output "a" { value = aws_s3_bucket.data.arn }',
    };
    expect(
      staleReferences(
        [top, nested],
        [move("aws_s3_bucket.data", "module.data.aws_s3_bucket.this", ".")],
      ),
    ).toEqual([{ file: "main.tf", line: 1, address: "aws_s3_bucket.data" }]);
  });
});

describe("staleReferenceReason", () => {
  it("names every site, and nothing when there are none", () => {
    expect(staleReferenceReason([])).toBeNull();
    expect(
      staleReferenceReason([{ file: "env/dev/main.tf", line: 5, address: "aws_s3_bucket.data" }]),
    ).toContain("env/dev/main.tf:5 (aws_s3_bucket.data)");
  });
});
