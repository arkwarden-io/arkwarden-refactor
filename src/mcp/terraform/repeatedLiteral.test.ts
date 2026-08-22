import { describe, expect, it } from "vitest";
import {
  DEFAULT_REPEAT_THRESHOLD,
  findRepeatedLiterals,
  hoistableLiterals,
  scanRepeatedLiterals,
} from "#app/mcp/terraform/repeatedLiteral";
import type { SourceFile } from "#app/mcp/terraform/tree";

/** the literal values a tree reports, at the default threshold. */
const values = (files: SourceFile[], threshold?: number) =>
  findRepeatedLiterals(files, threshold ?? DEFAULT_REPEAT_THRESHOLD).map((r) => r.value);

const three = (value: string) => `resource "aws_s3_bucket" "a" {
  bucket = "${value}"
}
resource "aws_s3_bucket" "b" {
  bucket = "${value}"
}
resource "aws_s3_bucket" "c" {
  bucket = "${value}"
}`;

describe("hoistableLiterals — what counts as a value", () => {
  it("counts the right-hand side of an assignment", () => {
    expect(hoistableLiterals(`region = "eu-west-2"`).map((l) => l.value)).toEqual(["eu-west-2"]);
  });

  it("does NOT count a block label", () => {
    // `resource "aws_s3_bucket" "a"` repeats the type in every repo on earth.
    // It is a name, not a constant, and reporting it would be the fastest way
    // to make this rule unreadable.
    expect(hoistableLiterals(`resource "aws_s3_bucket" "a" {\n}`)).toEqual([]);
  });

  it("does NOT count a map key, but does count its value", () => {
    expect(
      hoistableLiterals(`tags = {\n  "Owner" = "platform-team"\n}`).map((l) => l.value),
    ).toEqual(["platform-team"]);
  });

  it("counts list elements and call arguments", () => {
    expect(hoistableLiterals(`a = ["eu-west-2", "eu-west-1"]`).map((l) => l.value)).toEqual([
      "eu-west-2",
      "eu-west-1",
    ]);
    expect(hoistableLiterals(`b = coalesce(var.x, "fallback-value")`).map((l) => l.value)).toEqual([
      "fallback-value",
    ]);
  });

  it("ignores everything inside a `terraform {}` block", () => {
    // Not taste — Terraform forbids expressions in `required_version`,
    // `required_providers` and `backend` outright, so `version = local.x` does
    // not load. A local proposed here breaks the configuration.
    const hcl = `terraform {
  required_version = ">= 1.9.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
  backend "s3" {
    bucket = "my-state-bucket"
  }
}`;
    expect(hoistableLiterals(hcl)).toEqual([]);
  });

  it("ignores an interpolated string — it is already an expression", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Terraform interpolation fixtures — the very thing under test
    expect(hoistableLiterals('name = "${var.env}-data"')).toEqual([]);
    expect(hoistableLiterals('name = "%{if x}a%{endif}"')).toEqual([]);
  });

  it("ignores comments and heredoc bodies", () => {
    expect(hoistableLiterals(`# a = "eu-west-2"\nb = 1`)).toEqual([]);
    expect(hoistableLiterals(`policy = <<EOT\n  "eu-west-2"\nEOT\n`)).toEqual([]);
  });

  it("ignores strings too short or too generic to be worth a name", () => {
    expect(hoistableLiterals(`a = "ab"\nb = "true"\nc = "/"\nd = ""`)).toEqual([]);
  });

  it("reports the line each occurrence sits on", () => {
    expect(hoistableLiterals(`a = 1\n\nb = "eu-west-2"`)).toEqual([
      { value: "eu-west-2", line: 3 },
    ]);
  });
});

describe("findRepeatedLiterals", () => {
  it("says nothing below the threshold", () => {
    const twice = `a = "eu-west-2"\nb = "eu-west-2"`;
    expect(values([{ path: "main.tf", hcl: twice }])).toEqual([]);
  });

  it("reports a literal at the threshold", () => {
    expect(values([{ path: "main.tf", hcl: three("acme-prod-data") }])).toEqual(["acme-prod-data"]);
  });

  it("honours a caller-supplied threshold", () => {
    const twice = `a = "eu-west-2"\nb = "eu-west-2"`;
    expect(values([{ path: "main.tf", hcl: twice }], 2)).toEqual(["eu-west-2"]);
  });

  it("counts across FILES in one directory", () => {
    // `locals` are per-directory, and splitting `main.tf` from `buckets.tf` is
    // ordinary; a per-file count would miss the repetition that matters most.
    expect(
      values([
        { path: "env/dev/main.tf", hcl: `a = "eu-west-2"\nb = "eu-west-2"` },
        { path: "env/dev/extra.tf", hcl: `c = "eu-west-2"` },
      ]),
    ).toEqual(["eu-west-2"]);
  });

  it("does NOT count across directories", () => {
    // a `local` has one directory's scope. The same value once in each of three
    // environment roots is three one-shot values, and hoisting them needs a
    // shared module — a much bigger suggestion than this rule may make.
    expect(
      values([
        { path: "env/dev/main.tf", hcl: `a = "eu-west-2"` },
        { path: "env/stage/main.tf", hcl: `a = "eu-west-2"` },
        { path: "env/prod/main.tf", hcl: `a = "eu-west-2"` },
      ]),
    ).toEqual([]);
  });

  it("orders findings deterministically", () => {
    const hcl = `${three("zeta-value")}\n${three("alpha-value")}`;
    expect(values([{ path: "main.tf", hcl: hcl }])).toEqual(["alpha-value", "zeta-value"]);
  });
});

describe("the concern", () => {
  it("anchors on the first occurrence and names the count", () => {
    const [concern] = scanRepeatedLiterals([{ path: "main.tf", hcl: three("acme-prod-data") }]);
    expect(concern?.rule_id).toBe("infraweaver:repeated-literal");
    expect(concern?.location).toEqual({ file: "main.tf", line: 2 });
    expect(concern?.evidence).toContain('`"acme-prod-data"` is written 3 times');
    expect(concern?.evidence).toContain("main.tf:2, main.tf:5, main.tf:8");
  });

  it("reports as advisory style, never as a violation", () => {
    const [concern] = scanRepeatedLiterals([{ path: "main.tf", hcl: three("acme-prod-data") }]);
    expect(concern?.severity).toBe("low");
    expect(concern?.category).toBe("style");
  });

  it("truncates a long occurrence list", () => {
    const hcl = Array.from({ length: 9 }, (_, i) => `a${i} = "repeated-value"`).join("\n");
    const [concern] = scanRepeatedLiterals([{ path: "main.tf", hcl: hcl }]);
    expect(concern?.evidence).toContain("and 3 more");
  });
});
