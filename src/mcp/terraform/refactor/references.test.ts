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
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not a JS template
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

  it("blanks every comment form and the moved block without shifting a line", () => {
    const hcl = [
      "// aws_s3_bucket.data moved into module.data",
      "/* the output below used to read",
      "   aws_s3_bucket.data.arn */",
      "moved  {",
      "  from = aws_s3_bucket.data",
      "  to   = module.data.aws_s3_bucket.this",
      "}",
      "# aws_s3_bucket.data is gone",
      'output "arn" {',
      "  value = aws_s3_bucket.data.arn",
      "}",
    ].join("\n");
    expect(staleReferences([{ path: "env/dev/main.tf", hcl }], [BUCKET])).toEqual([
      { file: "env/dev/main.tf", line: 10, address: "aws_s3_bucket.data" },
    ]);
  });

  it("reads a string that opens with a slash or a star — it is not a comment", () => {
    const hcl = [
      'resource "aws_cloudfront_distribution" "cdn" {',
      // biome-ignore-start lint/suspicious/noTemplateCurlyInString: HCL interpolation, not a JS template
      '  origin_path = "/${aws_s3_bucket.data.id}"',
      '  aliases     = ["*.${aws_s3_bucket.data.bucket_domain_name}"]',
      // biome-ignore-end lint/suspicious/noTemplateCurlyInString: see above
      "}",
    ].join("\n");
    expect(
      staleReferences([{ path: "env/dev/main.tf", hcl }], [BUCKET]).map((s) => s.line),
    ).toEqual([2, 3]);
  });

  it("reads a heredoc whole, so a `#` inside it hides nothing", () => {
    const hcl = [
      'resource "aws_instance" "app" {',
      "  user_data = <<-EOF",
      "    #!/bin/bash",
      // biome-ignore-start lint/suspicious/noTemplateCurlyInString: HCL interpolation, not a JS template
      "    # sync ${aws_s3_bucket.data.bucket} on boot",
      '    aws s3 sync "s3://${aws_s3_bucket.data.bucket}" /srv',
      // biome-ignore-end lint/suspicious/noTemplateCurlyInString: see above
      "  EOF",
      "}",
    ].join("\n");
    expect(
      staleReferences([{ path: "env/dev/main.tf", hcl }], [BUCKET]).map((s) => s.line),
    ).toEqual([4, 5]);
  });

  it("leaves relocations inside a module, and data sources, to that module's code", () => {
    // the root can name these only in prose; a relocation below the root
    // changes nothing it can reference.
    const hcl = [
      "locals {",
      '  history = "module.platform.module.legacy held module.legacy.aws_s3_bucket.data"',
      "}",
      'output "arn" { value = data.aws_s3_bucket.data.arn }',
    ].join("\n");
    const moves = [
      move("module.legacy.aws_s3_bucket.data", "module.legacy.aws_s3_bucket.this"),
      move("module.platform.module.legacy", "module.platform.module.storage"),
      move("data.aws_s3_bucket.data", "module.data.data.aws_s3_bucket.data"),
    ];
    expect(staleReferences([{ path: "env/dev/main.tf", hcl }], moves)).toEqual([]);
  });

  it("chases only a two-part resource address, never a longer traversal", () => {
    const hcl = 'output "arn" { value = aws_s3_bucket.data.arn }';
    expect(
      staleReferences(
        [{ path: "env/dev/main.tf", hcl }],
        [move("aws_s3_bucket.data.arn", "module.data.aws_s3_bucket.this")],
      ),
    ).toEqual([]);
  });

  it("leaves a module call that is still declared in ANY of the root's files", () => {
    const files = [
      { path: "env/dev/main.tf", hcl: 'module "app" {\n  source = "../../modules/app"\n}' },
      { path: "env/dev/outputs.tf", hcl: 'output "id" { value = module.app.id }' },
    ];
    expect(staleReferences(files, [move("module.app", "module.platform")])).toEqual([]);
  });

  it("reports a site once when several per-key blocks relocate the same resource", () => {
    const hcl = 'output "arns" { value = [for b in aws_s3_bucket.data : b.arn] }';
    const moves = [
      move('aws_s3_bucket.data["logs"]', 'module.data["logs"].aws_s3_bucket.this'),
      move('aws_s3_bucket.data["docs"]', 'module.data["docs"].aws_s3_bucket.this'),
    ];
    expect(staleReferences([{ path: "env/dev/main.tf", hcl }], moves)).toEqual([
      { file: "env/dev/main.tf", line: 1, address: "aws_s3_bucket.data" },
    ]);
  });

  it("orders the sites by file, then by line, whatever order the moves came in", () => {
    const files = [
      { path: "env/dev/outputs.tf", hcl: 'output "app" { value = module.app.id }' },
      {
        path: "env/dev/main.tf",
        hcl: 'output "b" { value = aws_s3_bucket.data.arn }\n\noutput "a" { value = module.app.id }',
      },
    ];
    expect(staleReferences(files, [move("module.app", "module.platform"), BUCKET])).toEqual([
      { file: "env/dev/main.tf", line: 1, address: "aws_s3_bucket.data" },
      { file: "env/dev/main.tf", line: 3, address: "module.app" },
      { file: "env/dev/outputs.tf", line: 1, address: "module.app" },
    ]);
  });
});

describe("staleReferenceReason", () => {
  it("names every site, and nothing when there are none", () => {
    expect(staleReferenceReason([])).toBeNull();
    expect(
      staleReferenceReason([{ file: "env/dev/main.tf", line: 5, address: "aws_s3_bucket.data" }]),
    ).toContain("env/dev/main.tf:5 (aws_s3_bucket.data)");
  });

  it("is the exact sentence the proof shows", () => {
    expect(
      staleReferenceReason([
        { file: "env/dev/main.tf", line: 5, address: "aws_s3_bucket.data" },
        { file: "env/dev/outputs.tf", line: 2, address: "module.app" },
      ]),
    ).toBe(
      "2 reference(s) still name a relocated address: env/dev/main.tf:5 (aws_s3_bucket.data), " +
        "env/dev/outputs.tf:2 (module.app). The resource now lives in a module — reach it " +
        "through one of the module's outputs.",
    );
  });
});
