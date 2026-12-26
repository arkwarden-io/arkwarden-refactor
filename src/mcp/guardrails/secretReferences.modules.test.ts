// A secret split between a `module` call and the module it calls, or over a splat. Every value is an
// obviously fake literal, built here so this file is not a finding.
import { describe, expect, it } from "vitest";
import { scanReferencedSecrets } from "#app/mcp/guardrails/secretScan";

// spelled so these are not read as JavaScript templates
const T = "$" + "{";
const HEAD = "AKIA";
const TAIL = "FAKEFAKEFAKE0000";
const ref = (name: string) => `${T}${name}}`;
const block = (body: string) => `locals {\n${body}\n}\n`;
const variable = (name: string, value?: string) =>
  `variable "${name}" {\n${value === undefined ? "" : `  default = "${value}"\n`}}\n`;
const call = (name: string, args: string, source = "../mod") =>
  `module "${name}" {\n  source = "${source}"\n${args}\n}\n`;
const join2 = (a: string, b: string) => `x = "${ref(a)}${ref(b)}"\n`;

type Tree = Record<string, string>;

const dirs = (tree: Tree) => {
  const out = new Map<string, { path: string; hcl: string }[]>();
  for (const [path, hcl] of Object.entries(tree)) {
    const dir = path.split("/").slice(0, -1).join("/") || ".";
    out.set(dir, [...(out.get(dir) ?? []), { path, hcl }]);
  }
  return out;
};
const scan = (after: Tree, before: Tree = {}) => scanReferencedSecrets(dirs(before), dirs(after));
const rules = (after: Tree) => scan(after).map((h) => h.rule);

const pair = { "mod/v.tf": variable("a") + variable("b"), "mod/main.tf": join2("var.a", "var.b") };

describe("secrets put together through a module call", () => {
  it.each<[string, Tree]>([
    ["two arguments", { ...pair, "env/main.tf": call("m", `a = "${HEAD}"\nb = "${TAIL}"`) }],
    [
      "an argument and a default",
      {
        "mod/v.tf": variable("a") + variable("b", TAIL),
        "mod/main.tf": join2("var.a", "var.b"),
        "env/main.tf": call("m", `a = "${HEAD}"`),
      },
    ],
    [
      "arguments from the caller's locals",
      {
        ...pair,
        "env/main.tf":
          block(`h = "${HEAD}"\nt = "${TAIL}"`) + call("m", "a = local.h\nb = local.t"),
      },
    ],
    [
      "arguments from the caller's variables file",
      {
        ...pair,
        "env/main.tf": variable("h") + variable("t") + call("m", "a = var.h\nb = var.t"),
        "env/prod.tfvars": `h = "${HEAD}"\nt = "${TAIL}"\n`,
      },
    ],
    [
      "an object argument",
      {
        "mod/main.tf": `variable "o" {}\n${join2("var.o.a", "var.o.b")}`,
        "env/main.tf": call("m", `o = { a = "${HEAD}", b = "${TAIL}" }`),
      },
    ],
    [
      "a module inside a module",
      {
        "inner/main.tf": pair["mod/v.tf"] + pair["mod/main.tf"],
        "mod/main.tf": variable("h") + call("i", `a = var.h\nb = "${TAIL}"`, "../inner"),
        "env/main.tf": call("m", `h = "${HEAD}"`),
      },
    ],
    [
      "a null argument, which leaves the default",
      {
        "mod/main.tf": `${variable("a")}${variable("b", TAIL)}${join2("var.a", "var.b")}`,
        "env/main.tf": call("m", `a = "${HEAD}"\nb = null`),
      },
    ],
    [
      "an override file's argument",
      {
        ...pair,
        "env/main.tf": call("m", `a = "dev"\nb = "${TAIL}"`),
        "env/main_override.tf": `module "m" {\n  a = "${HEAD}"\n}\n`,
      },
    ],
    [
      "a module output",
      {
        "mod/main.tf": `output "h" {\n  value = "${HEAD}"\n}\n`,
        "env/main.tf": `${call("m", "")}x = "${ref("module.m.h")}${TAIL}"\n`,
      },
    ],
    [
      "an argument handed back as an output",
      {
        "mod/main.tf": `${variable("a")}output "o" {\n  value = var.a\n}\n`,
        "env/main.tf": `${call("m", `a = "${HEAD}"`)}x = "${ref("module.m.o")}${TAIL}"\n`,
      },
    ],
    [
      "tf.json on both sides",
      {
        "mod/main.tf.json": JSON.stringify({
          variable: { a: {}, b: {} },
          output: { x: { value: `${ref("var.a")}${ref("var.b")}` } },
        }),
        "env/main.tf.json": JSON.stringify({
          module: { m: { source: "../mod", a: HEAD, b: TAIL } },
        }),
      },
    ],
  ])("refuses: %s", (_name, tree) => {
    expect(rules(tree)).toEqual(["aws-access-key-id"]);
  });

  it.each<[string, Tree]>([
    [
      "pieces from two calls",
      {
        ...pair,
        "env/main.tf": call("m", `a = "${HEAD}"\nb = "x"`) + call("n", `a = "x"\nb = "${TAIL}"`),
      },
    ],
    [
      "pieces from two callers",
      {
        ...pair,
        "dev/main.tf": call("m", `a = "${HEAD}"\nb = "x"`),
        "prod/main.tf": call("m", `a = "x"\nb = "${TAIL}"`),
      },
    ],
    [
      "pieces from two environments of one caller",
      {
        ...pair,
        "env/main.tf": variable("h", "x") + variable("t", "x") + call("m", "a = var.h\nb = var.t"),
        "env/dev.tfvars": `h = "${HEAD}"\n`,
        "env/prod.tfvars": `t = "${TAIL}"\n`,
      },
    ],
    [
      "a default that every argument replaces",
      {
        "mod/main.tf": `${variable("b", TAIL)}x = "${HEAD.slice(0, 2)}${ref("var.b")}"\n`,
        "env/main.tf": call("m", 'b = "dev"'),
      },
    ],
    [
      "a registry module",
      { ...pair, "env/main.tf": call("m", `a = "${HEAD}"\nb = "${TAIL}"`, "org/mod/aws") },
    ],
    [
      "modules that call each other",
      {
        "a/main.tf": variable("x") + call("b", "x = var.x", "../b"),
        "b/main.tf": variable("x") + call("a", "x = var.x", "../a"),
      },
    ],
  ])("lets through: %s", (_name, tree) => {
    expect(scan(tree)).toEqual([]);
  });

  it("names the line in the module that joins the pieces", () => {
    const tree = { ...pair, "env/main.tf": call("m", `a = "${HEAD}"\nb = "${TAIL}"`) };
    expect(scan(tree)).toEqual([{ file: "mod/main.tf", line: 1, rule: "aws-access-key-id" }]);
  });

  it("is new when only the caller or only the module changed, and not when neither did", () => {
    const caller = { "env/main.tf": call("m", `a = "${HEAD}"\nb = "${TAIL}"`) };
    const tree = { ...pair, ...caller };
    expect(scan(tree, { ...pair, "env/main.tf": call("m", 'a = "d"\nb = "e"') })).toHaveLength(1);
    expect(scan(tree, { ...tree, "mod/main.tf": "y = 1\n" })).toHaveLength(1);
    expect(scan(tree, tree)).toEqual([]);
  });

  it("lets through one module called from several environments", () => {
    const names = ["env", "region", "name", "size", "owner", "zone", "tier"];
    const tree: Tree = {
      "modules/app/variables.tf": names.map((n) => variable(n, "none")).join(""),
      "modules/app/main.tf":
        block(`prefix = "${names.map((n) => ref(`var.${n}`)).join("-")}"`) +
        call("net", "name = local.prefix", "../net") +
        `output "id" {\n  value = "${ref("local.prefix")}-${ref("module.net.id")}"\n}\n`,
      "modules/net/main.tf": `${variable("name")}output "id" {\n  value = "${ref("var.name")}-net"\n}\n`,
    };
    for (let i = 0; i < 40; i++) {
      tree[`envs/e${i}/main.tf`] =
        names.map((n) => variable(n)).join("") +
        call("app", names.map((n) => `${n} = var.${n}`).join("\n"), "../../modules/app") +
        call("two", `env = "e${i}"`, "../../modules/app") +
        `output "ids" {\n  value = "${ref("module.app.id")},${ref("module.two.id")}"\n}\n`;
      for (const stage of ["dev", "test", "prod"]) {
        tree[`envs/e${i}/${stage}.tfvars`] = names.map((n) => `${n} = "${stage}-${i}"`).join("\n");
      }
    }
    const start = Date.now();
    expect(scan(tree)).toEqual([]);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it.each<[string, () => Tree]>([
    [
      "modules that fan out at every depth with differing arguments",
      () => {
        const tree: Tree = {};
        const filler = Array.from({ length: 300 }, (_, i) => `f${i} = "v"`).join("\n");
        for (let d = 0; d < 6; d++) {
          const calls = Array.from({ length: 30 }, (_, i) =>
            call(`c${i}`, `p = "${ref("var.p")}${i}"`, `../d${d + 1}`),
          );
          tree[`d${d}/main.tf`] = variable("p", "r") + calls.join("") + block(filler);
        }
        return tree;
      },
    ],
    [
      "one large argument passed many times",
      () => ({
        "mod/main.tf": `${variable("a")}x = [${Array(2000).fill("var.a").join(",")}]\n`,
        "env/main.tf":
          block(`big = "${"s".repeat(500_000)}"`) +
          Array.from({ length: 200 }, (_, i) => call(`c${i}`, `a = local.big\nn = ${i}`)).join(""),
      }),
    ],
  ])("gives up and refuses, quickly: %s", (_name, make) => {
    const tree = make();
    const start = Date.now();
    expect(rules(tree)).toContain("hcl-too-complex-to-scan");
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe("what a module tree does not excuse or break on", () => {
  const whole = `w = "${HEAD}${TAIL}"\n`;

  it("still refuses a split key that an unrelated directory writes whole", () => {
    const before = { "other/a.tf": whole };
    const split = { "env/main.tf": block(`a = "${HEAD}"`) + `x = "${ref("local.a")}${TAIL}"\n` };
    expect(scan({ ...before, ...split }, before)).toHaveLength(1);
  });

  it.each<[string, Tree]>([
    [
      "an argument",
      {
        "mod/main.tf": `${variable("a")}x = var.a\ny = "${ref("var.a")}"\n`,
        "env/main.tf": call("m", `a = "${HEAD}${TAIL}"`),
      },
    ],
    [
      "an output",
      {
        "mod/main.tf": `output "o" {\n  value = "${HEAD}${TAIL}"\n}\n`,
        "env/main.tf": `${call("m", "")}x = "${ref("module.m.o")}"\n`,
      },
    ],
  ])("leaves a key written whole and carried by %s to the diff scan", (_name, tree) => {
    expect(scan(tree)).toEqual([]);
  });

  it("refuses rather than overflows on deep expressions chained through modules", () => {
    const tree: Tree = {};
    const wrap = (v: string) => `${"[".repeat(55)}${v}${"]".repeat(55)}`;
    for (let d = 0; d < 6; d++) {
      const chain = Array.from(
        { length: 30 },
        (_, i) => `a${i} = ${wrap(i === 29 ? "var.p" : `local.a${i + 1}`)}`,
      );
      tree[`d${d}/main.tf`] =
        variable("p", "r") + block(chain.join("\n")) + call("c", "p = local.a0", `../d${d + 1}`);
    }
    tree["d6/main.tf"] = `${variable("p")}x = var.p\n`;
    const start = Date.now();
    expect(() => scan(tree)).not.toThrow();
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe("module outputs that are not simply there", () => {
  const parts = { "env/main.tf": call("m", `a = "${HEAD}"\nb = "${TAIL}"`) };
  const vars = variable("a") + variable("b");
  const x = (after: string) => `x = "${ref("var.a")}${ref("var.b")}${after}"\n`;

  it.each<[string, Tree]>([
    [
      "a module that is not there",
      { "mod/main.tf": vars + call("g", "", "../gone") + x(ref("module.g.id")) },
    ],
    [
      "one of two sources that is not there",
      {
        "mod/main.tf": vars + call("g", "", "../there") + x(ref("module.g.id")),
        "mod/main.tofu": vars + call("g", "", "../gone") + x(ref("module.g.id")),
        "there/main.tf": `output "id" {\n  value = "zzz"\n}\n`,
      },
    ],
  ])("keeps the text around an output of %s", (_name, tree) => {
    expect(rules({ ...tree, ...parts })).toEqual(["aws-access-key-id"]);
  });

  const out = { "mod/main.tf": `output "h" {\n  value = "${HEAD}"\n}\n` };
  const env = (meta: string, value: string) => ({
    ...out,
    "env/main.tf": `${call("m", meta)}x = ${value}\n`,
  });
  const text = (value: string) => `"${ref(value)}${TAIL}"`;

  it.each<[string, Tree]>([
    ["a counted instance", env("count = 2", text("module.m[0].h"))],
    ["a legacy instance index", env("count = 2", text("module.m.0.h"))],
    ["a keyed instance", env('for_each = toset(["k"])', text('module.m["k"].h'))],
    ["a splat over a count", env("count = 1", `join("", module.m[*].h, ["${TAIL}"])`)],
    ["a legacy splat", env("count = 1", `join("", module.m.*.h, ["${TAIL}"])`)],
    ["a legacy splat then an index", env("count = 2", text("module.m.*.h[1]"))],
    ["a splat of a single module", env("", text("module.m.*.h[0]"))],
  ])("follows %s", (_name, tree) => {
    expect(rules(tree)).toEqual(["aws-access-key-id"]);
  });

  it.each<[string, Tree]>([
    [
      "a splat over a count that is not known",
      env("count = var.n", `join("", module.m[*].h, ["${TAIL}"])`),
    ],
    ["a computed instance", env("count = 2", text("module.m[var.i].h"))],
    ["an index past the count of a splat", env("count = 1", text("module.m.*.h[1]"))],
  ])("leaves a hole for %s", (_name, tree) => {
    expect(scan(tree)).toEqual([]);
  });
});
