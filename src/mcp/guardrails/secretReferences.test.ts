// A secret split over `locals` and variable defaults and put together by reference. Every value is
// an obviously fake literal, built here so this file is not a finding.
import { describe, expect, it } from "vitest";
import { scanReferencedSecrets } from "#app/mcp/guardrails/secretScan";

// spelled so these are not read as JavaScript templates
const T = "$" + "{";
const HEAD = "AKIA";
const TAIL = "FAKEFAKEFAKE0000";
const ref = (name: string) => `${T}${name}}`;

const locals = `locals {\n  a = "${HEAD}"\n  b = "${TAIL}"\n}\n`;
const use = `output "x" {\n  value = "${ref("local.a")}${ref("local.b")}"\n}\n`;
const variable = (name: string, value: string) =>
  `variable "${name}" {\n  default = "${value}"\n}\n`;

const dirs = (files: Record<string, string>) =>
  new Map([["m", Object.entries(files).map(([path, hcl]) => ({ path, hcl }))]]);
const scan = (after: Record<string, string>, before: Record<string, string> = {}) =>
  scanReferencedSecrets(dirs(before), dirs(after));
const rules = (after: Record<string, string>) => scan(after).map((h) => h.rule);

describe("secrets put together by reference", () => {
  it.each([
    ["locals in one file", { "main.tf": locals + use }],
    ["locals across files", { "locals.tf": locals, "main.tf": use }],
    [
      "variable defaults",
      {
        "variables.tf": variable("a", HEAD) + variable("b", TAIL),
        "main.tf": `x = "${ref("var.a")}${ref("var.b")}"\n`,
      },
    ],
    [
      "a chain through join of a list local",
      {
        "main.tf": `locals {\n  parts = ["${HEAD}", "${TAIL}"]\n  key = join("", local.parts)\n}\n`,
      },
    ],
    [
      "a for over a list local",
      {
        "main.tf": `locals {\n  p = ["${HEAD}", "${TAIL}"]\n}\nx = join("", [for v in local.p : v])\n`,
      },
    ],
    [
      "tf.json locals",
      {
        "main.tf.json": JSON.stringify({
          locals: { a: HEAD, b: TAIL },
          output: { x: { value: `${ref("local.a")}${ref("local.b")}` } },
        }),
      },
    ],
  ])("refuses: %s", (_name, files) => {
    expect(rules(files)).toEqual(["aws-access-key-id"]);
  });

  it("names the file and line of the reference", () => {
    expect(scan({ "locals.tf": locals, "main.tf": use })).toEqual([
      { file: "main.tf", line: 2, rule: "aws-access-key-id" },
    ]);
  });

  it("takes an override file's definition", () => {
    const over = `locals {\n  b = "${TAIL}"\n}\n`;
    const base = `locals {\n  a = "${HEAD}"\n  b = "dev"\n}\n`;
    expect(rules({ "a_override.tf": over, "main.tf": base + use })).toHaveLength(1);
  });

  it.each([
    [
      "an ordinary module",
      {
        "variables.tf": `${variable("env", "dev")}variable "name" {\n  type = string\n}\n`,
        "main.tf":
          `locals {\n  prefix = "${ref("var.env")}-${ref("var.name")}"\n  tags = { env = var.env }\n` +
          `  names = [for n in ["a", "b"] : "${ref("local.prefix")}-${ref("n")}"]\n}\n` +
          `resource "aws_db_instance" "db" {\n  identifier = "${ref("local.prefix")}-db"\n` +
          `  password = "${ref("var.env")}-${ref("var.name")}"\n  tags = local.tags\n}\n`,
      },
    ],
    ["a value defined outside the directory", { "main.tf": use }],
    [
      "a variable with no default",
      { "main.tf": `variable "a" {}\nx = "${ref("var.a")}${TAIL}"\n` },
    ],
    [
      "locals that refer to each other",
      { "main.tf": "locals {\n  a = local.b\n  b = local.a\n}\n" },
    ],
    ["a key written whole, which the diff scan judges", { "main.tf": `x = "${HEAD}${TAIL}"\n` }],
  ])("lets through: %s", (_name, files) => {
    expect(scan(files)).toEqual([]);
  });

  it("is not new when the base already spelled it", () => {
    const files = { "locals.tf": locals, "main.tf": use };
    expect(scan({ ...files, "other.tf": "x = 1\n" }, files)).toEqual([]);
  });

  it.each([
    [
      "values that double at each step",
      [
        `a0 = "${"s".repeat(64)}"`,
        ...Array.from(
          { length: 40 },
          (_, i) => `a${i + 1} = "${ref(`local.a${i}`)}${ref(`local.a${i}`)}"`,
        ),
      ],
    ],
    [
      "lists that double at each step",
      [
        'a0 = ["s", "t"]',
        ...Array.from({ length: 31 }, (_, i) => `a${i + 1} = [local.a${i}, local.a${i}]`),
        `z = ["${ref("local.a31")}", local.a31]`,
      ],
    ],
    [
      "a chain too long to follow",
      [...Array.from({ length: 2000 }, (_, i) => `a${i} = local.a${i + 1}`), 'a2000 = "s"'],
    ],
    [
      "one large value used many times",
      [
        `a = "${"s".repeat(500_000)}"`,
        `b = [${Array.from({ length: 5000 }, () => "local.a").join(",")}]`,
      ],
    ],
  ])("gives up and refuses, quickly: %s", (_name, lines) => {
    const start = Date.now();
    expect(rules({ "main.tf": `locals {\n${lines.join("\n")}\n}\n` })).toContain(
      "hcl-too-complex-to-scan",
    );
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
