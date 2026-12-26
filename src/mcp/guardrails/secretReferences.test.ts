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

describe("secrets reached through an attribute or an index", () => {
  const block = (body: string) => `locals {\n${body}\n}\n`;
  const join2 = (a: string, b: string) => `x = "${ref(a)}${ref(b)}"\n`;
  const pair = `["${HEAD}", "${TAIL}"]`;
  const object = `{ a = "${HEAD}", b = "${TAIL}" }`;

  it.each([
    ["an object attribute", block(`o = ${object}`) + join2("local.o.a", "local.o.b")],
    ["a nested object", block(`o = { in = ${object} }`) + join2("local.o.in.a", "local.o.in.b")],
    [
      "quoted keys",
      block(`o = {\n  "k a": "${HEAD}"\n  "b" = "${TAIL}"\n}`) +
        `x = "${ref('local.o["k a"]')}${ref('local.o["b"]')}"\n`,
    ],
    ["a list index", block(`p = ${pair}`) + join2("local.p[0]", "local.p[1]")],
    ["a legacy list index", block(`p = ${pair}`) + join2("local.p.0", "local.p.1")],
    ["a list of objects", block(`p = [${object}]`) + join2("local.p[0].a", 'local.p[0]["b"]')],
    [
      "an attribute that refers on",
      block(`h = "${HEAD}"\no = { a = local.h }\nq = local.o`) +
        `x = "${ref("local.q.a")}${TAIL}"\n`,
    ],
    ["a list attribute in a join", block(`o = { p = ${pair} }`) + `x = join("", local.o.p)\n`],
    [
      "an object variable default",
      `variable "o" {\n  default = ${object}\n}\n${join2("var.o.a", "var.o.b")}`,
    ],
  ])("refuses: %s", (_name, text) => {
    expect(rules({ "main.tf": text })).toEqual(["aws-access-key-id"]);
  });

  it("reads them from .tf.json", () => {
    const text = JSON.stringify({
      locals: { o: { a: HEAD }, p: [TAIL] },
      output: { x: { value: `${ref("local.o.a")}${ref("local.p[0]")}` } },
    });
    expect(rules({ "main.tf.json": text })).toEqual(["aws-access-key-id"]);
  });

  it("reads each definition of an object", () => {
    const files = {
      "main.tf": block(`o = ${object}`) + join2("local.o.a", "local.o.b"),
      "z.tf": block('o = { a = "dev", b = "dev" }'),
    };
    expect(rules(files)).toEqual(["aws-access-key-id"]);
  });

  it.each([
    [
      "the other member",
      block(`o = { a = "${HEAD}", b = "dev", c = "${TAIL}" }`) + join2("local.o.a", "local.o.b"),
    ],
    [
      "the other index",
      block(`p = ["${HEAD}", "dev", "${TAIL}"]`) + join2("local.p[0]", "local.p[1]"),
    ],
    ["a missing key or index", block(`p = ${pair}`) + join2("local.p[5]", "local.p.nope")],
    ["a key that is not known", block(`o = ${object}`) + `x = "${ref("local.o[var.k]")}"\n`],
    [
      "a for over an object",
      block(`o = ${object}\np = { for k, v in local.o : k => v }`) +
        join2("local.p.a", "local.p.local"),
    ],
  ])("lets through: %s", (_name, text) => {
    expect(scan({ "main.tf": text })).toEqual([]);
  });

  it("lets through an object in two definitions used many times", () => {
    const uses = Array.from({ length: 10 }, () => ref("local.o.a")).join("-");
    const files = {
      "main.tf": `${block('o = { a = "dev" }')}x = "${uses}"\n`,
      "main.tofu": block('o = { a = "prod" }'),
    };
    expect(scan(files)).toEqual([]);
  });

  it("lets through a large object read many times", () => {
    const members = Array.from({ length: 2000 }, (_, i) => `k${i} = "value-${i}"`).join("\n");
    const uses = Array.from({ length: 3000 }, (_, i) => `u${i} = local.o.k${i % 2000}`).join("\n");
    const lists = Array.from({ length: 3000 }, (_, i) => `l${i} = local.all`).join("\n");
    const text = block(`o = {\n${members}\n}\nall = [local.o, local.o]\n${uses}\n${lists}`);
    expect(scan({ "main.tf": text })).toEqual([]);
  });

  it("stays quick when objects double at each step", () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) => `a${i + 1} = { p = local.a${i}, q = local.a${i} }`,
    );
    const start = Date.now();
    scan({
      "main.tf": block(
        ['a0 = { p = "s" }', ...lines, `z = local.a30${".p".repeat(200)}`].join("\n"),
      ),
    });
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("secrets selected from a value that is not a plain reference", () => {
  const object = `locals {\n  o = { a = "${HEAD}", l = ["${HEAD}", "${TAIL}"] }\n}\n`;
  it.each([
    ["a reference in parentheses", `${ref("(local.o).a")}${TAIL}`],
    ["an index after parentheses", `${ref("(local.o.l)[0]")}${TAIL}`],
    ["an object written in place", `${ref(`{ a = "${HEAD}" }.a`)}${TAIL}`],
    ["a list written in place", `${ref(`["x", "${HEAD}"][1]`)}${TAIL}`],
    ["a call's result", `${ref("concat(local.o.l, [])[0]")}${TAIL}`],
  ])("reads %s", (_, value) => {
    expect(rules({ "main.tf": `${object}x = "${value}"\n` })).toHaveLength(1);
  });

  it("lets through the member that is not part of a secret", () => {
    const main = `locals {\n  o = { a = "${HEAD}", b = "ok" }\n}\nx = "${ref("(local.o).b")}${TAIL}"\n`;
    expect(rules({ "main.tf": main })).toEqual([]);
  });
});

describe("secrets completed from a variables file", () => {
  const vars = `variable "a" {}\nvariable "b" {\n  default = "dev"\n}\n`;
  const main = `${vars}x = "${ref("var.a")}${ref("var.b")}"\n`;
  const values = `a = "${HEAD}"\nb = "${TAIL}"\n`;

  it.each([
    ["terraform.tfvars", { "terraform.tfvars": values }],
    ["an .auto.tfvars file", { "x.auto.tfvars": values }],
    ["a named .tfvars file", { "prod.tfvars": values }],
    ["a .tfvars.json file", { "prod.tfvars.json": JSON.stringify({ a: HEAD, b: TAIL }) }],
    [
      "a named file on top of an auto file",
      { "x.auto.tfvars": `a = "${HEAD}"\n`, "prod.tfvars": `b = "${TAIL}"\n` },
    ],
    [
      "one environment among several",
      { "dev.tfvars": 'a = "dev"\n', "prod.tfvars": values, "test.tfvars": 'a = "t"\n' },
    ],
  ])("refuses: %s", (_name, files) => {
    expect(rules({ "main.tf": main, ...files })).toEqual(["aws-access-key-id"]);
  });

  it("reads a list and an object from one", () => {
    const files = {
      "main.tf": `x = "${ref("var.p[0]")}${ref("var.o.b")}"\n`,
      "terraform.tfvars": `p = ["${HEAD}"]\no = { b = "${TAIL}" }\n`,
    };
    expect(rules(files)).toEqual(["aws-access-key-id"]);
  });

  it("is new when only the variables file changed", () => {
    const before = { "main.tf": main, "p.tfvars": `a = "${HEAD}"\n` };
    expect(scan({ ...before, "p.tfvars": values }, before)).toHaveLength(1);
    expect(scan(before, before)).toEqual([]);
  });

  it("loads terraform.tfvars.auto.tfvars after the files before it by name", () => {
    const files = {
      "main.tf": main,
      "a.auto.tfvars": 'a = "x"\nb = "y"\n',
      "prod.tfvars": `b = "${TAIL}"\n`,
      "terraform.tfvars.auto.tfvars": `a = "${HEAD}"\n`,
    };
    expect(rules(files)).toHaveLength(1);
  });

  it("reads an auto-loaded file whose values a later one replaces", () => {
    const files = { "main.tf": main, "a.auto.tfvars": values, "b.auto.tfvars": 'a = "x"\n' };
    expect(rules(files)).toHaveLength(1);
  });

  it("does not join pieces from two environments", () => {
    const files = {
      "main.tf": main,
      "dev.tfvars": `a = "${HEAD}"\n`,
      "prod.tfvars": `b = "${TAIL}"\n`,
    };
    expect(scan(files)).toEqual([]);
  });

  it("lets through many variables set per environment", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const tf =
      names.map((n) => variable(n, "none")).join("") +
      `x = "${names.map((n) => ref(`var.${n}`)).join("-")}"\n`;
    const env = (value: string) => names.map((n) => `${n} = "${value}"`).join("\n");
    const files = { "main.tf": tf, "dev.tfvars": env("dev"), "prod.tfvars": env("prod") };
    expect(scan(files)).toEqual([]);
  });

  it("lets through any number of variables files that set nothing referred to", () => {
    const files = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`e${i}.tfvars`, `unused = "${i}"\n`]),
    );
    expect(scan({ "main.tf": main, ...files })).toEqual([]);
  });

  it("gives up and refuses past the cap on differing variables files", () => {
    const files = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`e${i}.tfvars`, `a = "${i}"\n`]),
    );
    const start = Date.now();
    expect(rules({ "main.tf": main, ...files })).toEqual(["hcl-too-complex-to-scan"]);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("secrets put together by a splat", () => {
  const block = (body: string) => `locals {\n${body}\n}\n`;
  const list = `[{ a = "${HEAD}" }, { a = "${TAIL}" }]`;
  it.each([
    ["a full splat", 'join("", local.l[*].a)'],
    ["a legacy splat", 'join("", local.l.*.a)'],
    ["a splat of a parenthesised list", 'join("", (local.l)[*].a)'],
  ])("refuses: %s", (_name, value) => {
    expect(rules({ "main.tf": `${block(`l = ${list}`)}x = ${value}\n` })).toEqual([
      "aws-access-key-id",
    ]);
  });

  it("splats a nested member", () => {
    const text = `${block(`o = { l = [{ in = { a = "${HEAD}" } }, { in = { a = "${TAIL}" } }] }`)}x = join("", local.o.l[*].in.a)\n`;
    expect(rules({ "main.tf": text })).toEqual(["aws-access-key-id"]);
  });

  it.each([
    ["a computed index", 'join("", local.l[var.i].a)'],
    ["a splat over an object", 'join("", local.o[*].a)'],
  ])("lets through: %s", (_name, value) => {
    const text = `${block(`l = ${list}\no = { a = "dev" }`)}x = ${value}\n`;
    expect(scan({ "main.tf": text })).toEqual([]);
  });

  it("gives up and refuses, quickly, on splats of lists that double", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `a${i + 1} = [local.a${i}, local.a${i}]`);
    const text = block(
      ['a0 = ["s", "t"]', ...lines, `z = local.a30${"[*]".repeat(30)}`].join("\n"),
    );
    const start = Date.now();
    expect(rules({ "main.tf": text })).toContain("hcl-too-complex-to-scan");
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

// checked against `terraform console`
describe("splats as Terraform evaluates them", () => {
  const block = (body: string) => `locals {\n${body}\n}\n`;
  // each item holds the two pieces in an order that tells the two splats apart
  const lists = block(`l = [{ a = ["${HEAD}", "no"] }, { a = ["${TAIL}", "no"] }]`);
  const rows = block(`l = [{ a = ["${HEAD}", "${TAIL}"] }, { a = ["no", "no"] }]`);
  const joined = (value: string) => `x = join("", ${value})\n`;

  it.each([
    ["a full splat then an index, joined", lists + joined("local.l[*].a[0]")],
    ["an index on the list a legacy splat makes", rows + joined("local.l.*.a[0]")],
    ["a legacy numeric step, taken on each item", lists + joined("local.l.*.a.0")],
    [
      "a splat of an object",
      block(`o = { a = "${HEAD}" }`) + `x = "${ref("local.o.*.a[0]")}${TAIL}"\n`,
    ],
    ["a splat of a string", block(`s = "${HEAD}"`) + `x = "${ref("local.s.*[0]")}${TAIL}"\n`],
    [
      "a key spelled like the splat marker",
      block(`o = { "\\u0000*" = "${HEAD}" }`) + `x = "${ref('local.o["\\u0000*"]')}${TAIL}"\n`,
    ],
  ])("refuses: %s", (_name, text) => {
    expect(rules({ "main.tf": text })).toEqual(["aws-access-key-id"]);
  });

  it.each([
    ["the second of the list a legacy splat makes", rows + joined("local.l.*.a[1]")],
    ["a legacy index is not taken on each item", lists + joined("local.l.*.a[0]")],
    ["an unknown value", joined("var.nope[*].a")],
    [
      "a conditional, which is never put together",
      block(`o = { a = "${HEAD}" }`) + `x = "${ref("(var.c ? local.o : {}).*.a[0]")}${TAIL}"\n`,
    ],
  ])("lets through: %s", (_name, text) => {
    expect(scan({ "main.tf": text })).toEqual([]);
  });

  it("keeps a splat and a key spelled like it apart between two definitions", () => {
    const files = {
      "main.tf": `${block('o = { "\\u0000*" = "no" }')}y = "${ref('local.o["\\u0000*"]')}"\nx = "${ref("local.o[*]")}"\nz = "${ref("local.o.*.k[0]")}${TAIL}"\n`,
      "z.tf": block(`o = { k = "${HEAD}" }`),
    };
    expect(rules(files)).toEqual(["aws-access-key-id"]);
  });
});

describe("the cost of a path", () => {
  const block = (body: string) => `locals {\n${body}\n}\n`;
  const objects = (n: number) => `[${Array.from({ length: n }, () => "{}").join(",")}]`;

  it.each([
    ["after a legacy splat", `z = local.l.*${".a".repeat(1000)}`],
    ["of plain names", `z = local.l${".a".repeat(100)}`],
    ["after a full splat", `z = local.l[*]${".a".repeat(100)}`],
    ["of legacy splats", `z = local.l${".*".repeat(100)}`],
  ])("refuses a path too long to follow: %s", (_name, use) => {
    const text = block(`l = [{}]\n${use}`);
    expect(rules({ "main.tf": text })).toContain("hcl-too-complex-to-scan");
  });

  it.each([
    ["a full splat", `local.l[*]${".a".repeat(60)}`],
    ["a legacy splat", `local.l.*${".a".repeat(60)}`],
  ])("charges %s of a large list for every step", (_name, use) => {
    const start = Date.now();
    const text = block(`l = ${objects(5000)}\nz = ${use}`);
    expect(rules({ "main.tf": text })).toContain("hcl-too-complex-to-scan");
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("lets through an ordinary splat of a long list", () => {
    const text = block(`l = ${objects(500)}\nz = local.l[*].a.b`);
    expect(scan({ "main.tf": text })).toEqual([]);
  });
});
