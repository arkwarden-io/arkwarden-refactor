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
      "a list local named in quotes",
      {
        "main.tf": `locals {\n  p = ["${HEAD}", "${TAIL}"]\n  q = "${ref("local.p")}"\n}\nx = join("", local.q)\n`,
      },
    ],
    [
      "a list local named by another in .tf.json",
      {
        "main.tf.json": JSON.stringify({
          locals: { p: [HEAD, TAIL], q: ref("local.p"), x: ref('join("", local.q)') },
        }),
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

  // the override is not the only definition judged: see "definitions a reference can take"
  it("reads an override file's definition", () => {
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

describe("definitions a reference can take", () => {
  const block = (body: string) => `locals {\n${body}\n}\n`;
  const real = block(`a = "${HEAD}"\nb = "${TAIL}"`) + use;
  const mask = block('b = "dev"');

  it("reads a variable whose label is not quoted", () => {
    const files = {
      "variables.tf": `variable a {\n  default = "${HEAD}"\n}\n${variable("b", TAIL)}`,
      "main.tf": `x = "${ref("var.a")}${ref("var.b")}"\n`,
    };
    expect(rules(files)).toEqual(["aws-access-key-id"]);
  });

  it("names nothing after a variable block without a label", () => {
    const files = {
      "main.tf": `variable {\n  default = "${HEAD}"\n}\nx = "${ref("var.null")}${TAIL}"\n`,
    };
    expect(scan(files)).toEqual([]);
  });

  const escaped = JSON.stringify(`${T}join("", ["AK", "IA"])}`);
  const jsonUse = `"output":{"x":{"value":"${ref("local.a")}${ref("local.b")}"}}`;
  it.each([
    ["quoted arguments in a template", `{"locals":{"a":${escaped},"b":"${TAIL}"},${jsonUse}}`],
    ["a repeated locals key", `{"locals":{"a":"${HEAD}"},"locals":{"b":"${TAIL}"},${jsonUse}}`],
    [
      "a repeated variable key",
      `{"variable":{"a":{"default":"${HEAD}"}},"variable":[{"b":{"default":"${TAIL}"}}],` +
        `"output":{"x":{"value":"${ref("var.a")}${ref("var.b")}"}}}`,
    ],
  ])("reads .tf.json: %s", (_name, text) => {
    expect(rules({ "main.tf.json": text })).toEqual(["aws-access-key-id"]);
  });

  it.each([
    ["an override file", { "main.tf": real, "main_override.tf": mask }],
    ["a .tofu file beside a .tf file", { "main.tf": real, "main.tofu": mask }],
    ["a repeated name", { "main.tf": real + mask }],
    ["a repeated name, the real one last", { "a.tf": mask, "main.tf": real }],
    [
      "one of two lists",
      {
        "main.tf": `${block(`p = ["${HEAD}", "${TAIL}"]`)}x = join("", local.p)\n`,
        "z.tf": block('p = ["dev"]'),
      },
    ],
    [
      "a list wrapped in flatten",
      {
        "main.tf": `${block(`p = ["${HEAD}", "${TAIL}"]`)}x = join("", flatten([local.p]))\n`,
        "z.tf": block('p = ["dev"]'),
      },
    ],
    [
      "one of two lists spread as arguments",
      {
        "main.tf": `${block(`p = ["${HEAD}", "${TAIL}"]`)}x = format("%s%s", local.p...)\n`,
        "z.tf": block('p = ["dev"]'),
      },
    ],
    [
      "one of two lists nested inside another",
      {
        "main.tf": `${block(`p = [["${HEAD}"], [["${TAIL}"]]]`)}x = join("", flatten([[local.p]]))\n`,
        "z.tf": block('p = ["dev"]'),
      },
    ],
    [
      "a list that holds another name with two definitions",
      {
        "main.tf": `${block(`q = ["${HEAD}", "${TAIL}"]\np = [local.q]`)}x = join("", flatten(local.p))\n`,
        "z.tf": block('q = ["dev"]\np = ["dev"]'),
      },
    ],
  ])("is not masked by %s", (_name, files) => {
    expect(rules(files)).toEqual(["aws-access-key-id"]);
  });

  it("is not hidden by a cycle that only an overridden definition closes", () => {
    const files = {
      // `first` reads `a`, which reads `b` while `a` is still open: `b` must not be kept without it
      "main.tf": `first = local.a\n${block("a = local.b\nb = local.a")}x = "${ref("local.b")}${TAIL}"\n`,
      "main_override.tf": block(`a = "${HEAD}"`),
    };
    expect(rules(files)).not.toEqual([]);
  });

  it("lets through a plain cycle, which Terraform rejects", () => {
    expect(scan({ "main.tf": block("a = local.b\nb = local.a") })).toEqual([]);
  });

  const names = ["a", "b", "c", "d", "e", "f", "g"];
  const each = (value: string) => block(names.map((n) => `${n} = "${value}"`).join("\n"));
  const all = `x = "${names.map((n) => ref(`local.${n}`)).join("")}"\n`;

  it("gives up and refuses when the candidates multiply past the cap", () => {
    const files = { "main.tf": each("dev") + all, "main.tofu": each("prod") };
    expect(rules(files)).toContain("hcl-too-complex-to-scan");
  });

  it("lets through a configuration kept in both .tf and .tofu", () => {
    expect(scan({ "main.tf": each("dev") + all, "main.tofu": each("dev") })).toEqual([]);
  });

  it("takes one definition of a name for each place it is used in a value", () => {
    const x = `x = "${names.map(() => ref("local.a")).join("-")}"\n`;
    expect(scan({ "main.tf": block('a = "dev"') + x, "o_override.tf": block('a = "p"') })).toEqual(
      [],
    );
  });
});

describe("a secret known only by its header", () => {
  const BEGIN = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  const END = ["-----END", "PRIVATE KEY-----"].join(" ");
  const whole = (body: string) => `k = <<EOT\n${BEGIN}\n${body}\n${END}\nEOT\n`;
  const split = (body: string) =>
    `locals {\n  head = "-----BEGIN"\n}\nj = "${ref("local.head")} PRIVATE KEY-----\\n${body}\\n${END}"\n`;

  it("is new when another key is already there", () => {
    const before = { "old.tf": whole("OLDFAKEBODY") };
    expect(scan({ ...before, "new.tf": split("NEWFAKEBODY") }, before).map((h) => h.file)).toEqual([
      "new.tf",
    ]);
  });

  it("is not new when the same key moves within the directory", () => {
    expect(scan({ "b.tf": split("OLDFAKEBODY") }, { "a.tf": split("OLDFAKEBODY") })).toEqual([]);
  });

  it("is new in a directory that did not hold it", () => {
    const at = (dir: string) =>
      [dir, [{ path: `${dir}/a.tf`, hcl: split("OLDFAKEBODY") }]] as const;
    const hits = scanReferencedSecrets(new Map([at("m")]), new Map([at("m"), at("n")]));
    expect(hits.map((h) => h.file)).toEqual(["n/a.tf"]);
  });
});
