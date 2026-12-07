import { describe, expect, it } from "vitest";
import {
  findInterfaceHygiene,
  scanInterfaceHygiene,
} from "#app/mcp/terraform/moduleInterfaceRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { scanVersionRequirements } from "#app/mcp/terraform/versionRequirements";

const ids = (files: SourceFile[]) =>
  scanInterfaceHygiene(files)
    .map((c) => c.rule_id.replace("arkwarden:", ""))
    .sort();

/** a root: configures a provider, so the documentation rules stay silent on it. */
const ROOT = `terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "eu-west-2"
}`;

/** a module whose interface is fully declared — the silent case. */
const CONFORMING_MODULE = `variable "name" {
  description = "The bucket name"
  type        = string
}

output "arn" {
  description = "The bucket ARN"
  value       = aws_s3_bucket.this.arn
}

resource "aws_s3_bucket" "this" {
  bucket = var.name
}`;

describe("untyped-variable", () => {
  it("says nothing about a module whose interface is fully declared", () => {
    expect(
      ids([
        { path: "main.tf", hcl: ROOT },
        { path: "modules/s3/main.tf", hcl: CONFORMING_MODULE },
      ]),
    ).toEqual([]);
  });

  it("reports a variable with no `type`", () => {
    expect(
      ids([
        { path: "main.tf", hcl: ROOT },
        {
          path: "modules/s3/main.tf",
          hcl: `variable "n" {\n  description = "d"\n}\n${CONFORMING_MODULE}`,
        },
      ]),
    ).toEqual(["untyped-variable"]);
  });

  it("reports a ROOT's untyped variable too, unlike the two documentation rules", () => {
    // deliberate asymmetry: a `type` is a validation contract regardless of
    // whether the value arrives from a caller or from a `.tfvars` file, whereas
    // a `description` exists for a consumer a root does not have.
    expect(ids([{ path: "main.tf", hcl: `${ROOT}\nvariable "env" {}` }])).toEqual([
      "untyped-variable",
    ]);
  });

  it("aggregates a directory's untyped variables into ONE finding", () => {
    // per-variable would emit ten findings for one afternoon's work, which is
    // how a rule teaches people to filter it out.
    const concerns = scanInterfaceHygiene([
      { path: "main.tf", hcl: ROOT },
      { path: "modules/s3/main.tf", hcl: `variable "a" {}\nvariable "b" {}\nvariable "c" {}` },
    ]);
    const untyped = concerns.filter((c) => c.rule_id.endsWith("untyped-variable"));
    expect(untyped).toHaveLength(1);
    expect(untyped[0]?.evidence).toContain("3 variables");
    expect(untyped[0]?.evidence).toContain("`a`, `b`, `c`");
  });

  it("anchors on the first offending declaration, not the file head", () => {
    const [concern] = scanInterfaceHygiene([
      { path: "main.tf", hcl: ROOT },
      {
        path: "modules/s3/main.tf",
        hcl: `# a comment\n\nvariable "typed" {\n  type = string\n}\n\nvariable "a" {}`,
      },
    ]);
    expect(concern?.location).toEqual({ file: "modules/s3/main.tf", line: 7 });
  });
});

describe("undocumented-variable / undocumented-output", () => {
  it("reports both for a module that documents neither", () => {
    expect(
      ids([
        { path: "main.tf", hcl: ROOT },
        {
          path: "modules/s3/main.tf",
          hcl: `variable "n" {\n  type = string\n}\noutput "arn" {\n  value = aws_s3_bucket.this.arn\n}`,
        },
      ]),
    ).toEqual(["undocumented-output", "undocumented-variable"]);
  });

  it("stays silent about a ROOT module's undocumented interface", () => {
    // nothing consumes a root's variables or outputs, so a description there is
    // prose nobody opens. `untyped-variable` is absent as well: both are typed.
    expect(
      ids([
        {
          path: "main.tf",
          hcl: `${ROOT}\nvariable "env" {\n  type = string\n}\noutput "url" {\n  value = "x"\n}`,
        },
      ]),
    ).toEqual([]);
  });

  it("sees a module whose provider-less-ness is split across files", () => {
    // splitting `variables.tf` from `main.tf` is the common module layout; a
    // per-file scan would call the variables file a module and the main file a
    // root, or vice versa.
    expect(
      ids([
        { path: "main.tf", hcl: ROOT },
        { path: "modules/s3/variables.tf", hcl: `variable "n" {\n  type = string\n}` },
        {
          path: "modules/s3/main.tf",
          hcl: `resource "aws_s3_bucket" "this" {\n  bucket = var.n\n}`,
        },
      ]),
    ).toEqual(["undocumented-variable"]);
  });

  it("truncates a long name list rather than writing a paragraph", () => {
    const vars = Array.from({ length: 11 }, (_, i) => `variable "v${i}" {\n  type = string\n}`);
    const [concern] = scanInterfaceHygiene([
      { path: "main.tf", hcl: ROOT },
      { path: "modules/s3/main.tf", hcl: vars.join("\n") },
    ]);
    expect(concern?.evidence).toContain("and 3 more");
    expect(concern?.evidence).not.toContain("`v8`");
  });
});

describe("root/module classification is shared, not re-derived", () => {
  // The regression this guards is a real one: the interface rules first decided
  // "module" by testing for the ABSENCE of a provider config, which called
  // `fixtures/terraform-bad` a module at the same moment the version rules
  // called it a root. Both tests were defensible; having two was the defect.
  const contradictions = (files: SourceFile[]) => {
    const roots = new Set(
      scanVersionRequirements(files).map((c) => {
        const f = c.location.file;
        const i = f.lastIndexOf("/");
        return i === -1 ? "" : f.slice(0, i);
      }),
    );
    return findInterfaceHygiene(files)
      .filter((d) => d.isModule && roots.has(d.dir))
      .map((d) => d.dir);
  };

  it("never calls a directory a module while the version rules call it a root", () => {
    // the shape that broke it: resources, no provider block, no `terraform {}`.
    expect(
      contradictions([
        { path: "main.tf", hcl: `variable "n" {}\nresource "aws_s3_bucket" "a" {}` },
      ]),
    ).toEqual([]);
  });

  it("holds for a tree that does declare a provider", () => {
    expect(
      contradictions([
        { path: "env/dev/main.tf", hcl: `provider "aws" {}\nvariable "env" {}` },
        { path: "modules/s3/main.tf", hcl: `variable "n" {}\nresource "aws_s3_bucket" "this" {}` },
      ]),
    ).toEqual([]);
  });

  it("treats the no-root-found tree's own directory as a root, so only the version rules speak", () => {
    const files: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `variable "n" {}\nresource "aws_s3_bucket" "a" {\n  bucket = var.n\n}`,
      },
    ];
    expect(findInterfaceHygiene(files)[0]?.isModule).toBe(false);
    // `untyped-variable` still fires — it is not scoped to modules.
    expect(ids(files)).toEqual(["untyped-variable"]);
  });
});

describe("findInterfaceHygiene", () => {
  it("skips a directory that declares no interface at all", () => {
    expect(
      findInterfaceHygiene([{ path: "main.tf", hcl: `resource "aws_s3_bucket" "a" {}` }]),
    ).toEqual([]);
  });

  it("reports sites in file order, so two runs anchor on the same declaration", () => {
    const files: SourceFile[] = [
      { path: "modules/s3/z.tf", hcl: `variable "z" {}` },
      { path: "modules/s3/a.tf", hcl: `variable "a" {}` },
    ];
    expect(findInterfaceHygiene(files)[0]?.untyped.map((s) => s.file)).toEqual([
      "modules/s3/a.tf",
      "modules/s3/z.tf",
    ]);
  });
  it("quotes a hostile variable label as a code span", () => {
    const [c] = scanInterfaceHygiene([
      { path: "main.tf", hcl: `${ROOT}\n\nvariable "v\`@octocat [a](http://e.example)" {}\n` },
    ]);
    expect(c?.evidence).toContain("`v @octocat [a](http://e.example)`");
    expect(c?.evidence).not.toContain("v`@");
  });
});
