// parseExpression reads a Terraform expression into the shape the refactor
// proof compares. A misread here lets a changed value pass as equal, so these
// pin the full structure, not just the kind.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolation is the subject under test, not a JS template
import { describe, expect, it } from "vitest";
import { type Expr, parseExpression, type Step } from "#app/mcp/terraform/refactor/expressions";

const lit = (value: string | number | boolean | null): Expr => ({ kind: "literal", value });
const ref = (text: string, root: string, ...steps: Step[]): Expr => ({
  kind: "traversal",
  root,
  steps,
  text,
});
const v = (name: string): Expr => ref(`var.${name}`, "var", { attr: name });
const raw = (...parts: (string | Expr)[]): Expr => ({ kind: "raw", parts });

describe("parseExpression: literals", () => {
  it("reads an empty or blank expression as empty raw code", () => {
    expect(parseExpression("")).toEqual(raw());
    expect(parseExpression("   ")).toEqual(raw());
  });

  it("reads the keyword literals", () => {
    expect(parseExpression("true")).toEqual(lit(true));
    expect(parseExpression("false")).toEqual(lit(false));
    expect(parseExpression(" null ")).toEqual(lit(null));
  });

  it("reads integers, decimals and exponents as numbers", () => {
    expect(parseExpression("42")).toEqual(lit(42));
    expect(parseExpression("-7")).toEqual(lit(-7));
    expect(parseExpression("3.14")).toEqual(lit(3.14));
    expect(parseExpression("1e3")).toEqual(lit(1000));
    expect(parseExpression("1e-3")).toEqual(lit(0.001));
    expect(parseExpression("2.5E+10")).toEqual(lit(25000000000));
  });

  it("does not read arithmetic that starts or ends with a number as a number", () => {
    expect(parseExpression("count.index + 1")).toEqual(
      raw(ref("count.index", "count", { attr: "index" }), " + 1"),
    );
    expect(parseExpression("2 * var.n")).toEqual(raw("2 * ", v("n")));
  });
});

describe("parseExpression: quoted templates", () => {
  it("reads a string with no interpolation as a literal", () => {
    expect(parseExpression('"acme-logs"')).toEqual(lit("acme-logs"));
    expect(parseExpression('"100%"')).toEqual(lit("100%"));
    expect(parseExpression('"US$5"')).toEqual(lit("US$5"));
    expect(parseExpression('"a{b}"')).toEqual(lit("a{b}"));
  });

  it("splits text from interpolations, with no empty text parts", () => {
    expect(parseExpression('"${var.env}-logs"')).toEqual({
      kind: "template",
      parts: [v("env"), "-logs"],
    });
    expect(parseExpression('"${var.a}"')).toEqual({ kind: "template", parts: [v("a")] });
  });

  it("drops the ~ strip markers but nothing inside the interpolation", () => {
    expect(parseExpression('"${~ var.a ~}"')).toEqual({ kind: "template", parts: [v("a")] });
    expect(parseExpression('"${~ "x~y" ~}"')).toEqual({
      kind: "template",
      parts: [lit("x~y")],
    });
  });

  it("reads $${ and %%{ as escaped literal text", () => {
    expect(parseExpression('"arn:$${aws:username}"')).toEqual(lit("arn:${aws:username}"));
    expect(parseExpression('"%%{literal}"')).toEqual(lit("%{literal}"));
  });

  it("keeps a backslash escape and the character after it as text", () => {
    expect(parseExpression('"\\${x}"')).toEqual(lit("\\${x}"));
    expect(parseExpression('"say \\"hi\\""')).toEqual(lit('say \\"hi\\"'));
  });

  it("reads a nested quote inside an interpolation as part of it", () => {
    expect(parseExpression('"${lookup(var.tags, "Name")}"')).toEqual({
      kind: "template",
      parts: [raw("lookup(", v("tags"), ", ", lit("Name"), ")")],
    });
  });

  it("keeps a template directive or an unclosed interpolation opaque", () => {
    const directive = '"%{ if var.a == "b" }yes%{ endif }"';
    expect(parseExpression(directive)).toEqual({ kind: "opaque", text: directive });
    expect(parseExpression('"${var.a"')).toEqual({ kind: "opaque", text: '"${var.a"' });
  });

  it("reads a string that is only the start of the expression as code", () => {
    expect(parseExpression('"a" == var.b')).toEqual(raw(lit("a"), " == ", v("b")));
    expect(parseExpression('"$" == var.b')).toEqual(raw(lit("$"), " == ", v("b")));
    expect(parseExpression('"x{" == "}"')).toEqual(raw(lit("x{"), " == ", lit("}")));
    expect(parseExpression('"${var.a}-x" == var.b')).toEqual(
      raw({ kind: "template", parts: [v("a"), "-x"] }, " == ", v("b")),
    );
  });
});

describe("parseExpression: tuples and parentheses", () => {
  it("unwraps parentheses", () => {
    expect(parseExpression("(var.a)")).toEqual(v("a"));
  });

  it("ignores brackets and commas inside strings", () => {
    expect(parseExpression('["a]"]')).toEqual({ kind: "tuple", items: [lit("a]")] });
    expect(parseExpression('["a,b", "c"]')).toEqual({
      kind: "tuple",
      items: [lit("a,b"), lit("c")],
    });
    expect(parseExpression('["${lookup(m, "a]")}"]')).toEqual({
      kind: "tuple",
      items: [
        {
          kind: "template",
          parts: [raw("lookup(", ref("m", "m"), ", ", lit("a]"), ")")],
        },
      ],
    });
  });

  it("splits a tuple only at top-level commas", () => {
    expect(parseExpression("[max(1, 2), 3]")).toEqual({
      kind: "tuple",
      items: [raw("max(1, 2)"), lit(3)],
    });
  });

  it("does not read a tuple compared with something as a tuple", () => {
    expect(parseExpression("[1, 2] == var.l")).toEqual(raw("[1, 2] == ", v("l")));
  });
});

describe("parseExpression: objects", () => {
  it("reads quoted, bare and colon-separated keys", () => {
    expect(parseExpression('{ "Name": "acme", env: var.env }')).toEqual({
      kind: "object",
      entries: [
        { key: "Name", value: lit("acme") },
        { key: "env", value: v("env") },
      ],
    });
    expect(parseExpression('{ "Name" = "acme" }')).toEqual({
      kind: "object",
      entries: [{ key: "Name", value: lit("acme") }],
    });
  });

  it("reads an entry with no spaces, and a value with spaces", () => {
    expect(parseExpression('{Name="x"}')).toEqual({
      kind: "object",
      entries: [{ key: "Name", value: lit("x") }],
    });
    expect(parseExpression('{ Name = "acme logs" }')).toEqual({
      kind: "object",
      entries: [{ key: "Name", value: lit("acme logs") }],
    });
  });

  it("ends an entry at a line comment", () => {
    for (const comment of ["# note", "// note"]) {
      expect(parseExpression(`{\n  a = 1 ${comment}\n  b = 2\n}`)).toEqual({
        kind: "object",
        entries: [
          { key: "a", value: lit(1) },
          { key: "b", value: lit(2) },
        ],
      });
    }
  });

  it("does not end an entry at a block comment or a string starting with a slash", () => {
    expect(parseExpression("{\n  a = /* why */ 1\n}")).toMatchObject({
      kind: "object",
      entries: [{ key: "a" }],
    });
    expect(parseExpression('{\n  path = "/var/log"\n}')).toEqual({
      kind: "object",
      entries: [{ key: "path", value: lit("/var/log") }],
    });
  });

  it("leaves a comment in a nested object to the nested object", () => {
    expect(parseExpression("{\n  tags = {\n    a = 1 # x\n    b = 2\n  }\n}")).toEqual({
      kind: "object",
      entries: [
        {
          key: "tags",
          value: {
            kind: "object",
            entries: [
              { key: "a", value: lit(1) },
              { key: "b", value: lit(2) },
            ],
          },
        },
      ],
    });
  });

  it("keeps an object with an unrecognised key as raw text", () => {
    expect(parseExpression("{ a.b = 1 }")).toEqual(raw("{ a.b = 1 }"));
  });

  it("keeps an object with a computed key raw, lifting the key's references", () => {
    expect(parseExpression("{ (var.k) = 1 }")).toEqual(raw("{ (", v("k"), ") = 1 }"));
  });

  it("keeps an object whose quoted key is a template raw — the key resolves per side", () => {
    // read as the literal key "${var.env}-owner", the same text on both sides
    // of a module boundary compared equal while resolving to different keys
    expect(parseExpression('{ "${var.env}-owner" = "x" }')).toMatchObject({ kind: "raw" });
    expect(parseExpression('{ "%{if var.on}a%{endif}" = "x" }')).toMatchObject({ kind: "raw" });
  });

  it("still reads a key whose `${` is escaped as a literal key", () => {
    expect(parseExpression('{ "$${literal}" = "x" }')).toEqual({
      kind: "object",
      entries: [{ key: "$${literal}", value: lit("x") }],
    });
  });
});

describe("parseExpression: traversals", () => {
  it("reads attribute, index and legacy numeric steps", () => {
    expect(parseExpression("each.value.name")).toEqual(
      ref("each.value.name", "each", { attr: "value" }, { attr: "name" }),
    );
    expect(parseExpression('var.list[0].tags["Name"]')).toEqual(
      ref(
        'var.list[0].tags["Name"]',
        "var",
        { attr: "list" },
        { index: lit(0) },
        { attr: "tags" },
        { index: lit("Name") },
      ),
    );
    expect(parseExpression("aws_instance.web.0.id")).toEqual(
      ref(
        "aws_instance.web.0.id",
        "aws_instance",
        { attr: "web" },
        { index: lit(0) },
        { attr: "id" },
      ),
    );
    expect(parseExpression("aws_instance.web.10.id")).toEqual(
      ref(
        "aws_instance.web.10.id",
        "aws_instance",
        { attr: "web" },
        { index: lit(10) },
        { attr: "id" },
      ),
    );
  });

  it("leaves splats to raw code", () => {
    for (const splat of [
      "aws_instance.web.*.id",
      "aws_instance.web[*].id",
      "aws_instance.web[ * ].id",
    ]) {
      expect(parseExpression(splat)).toEqual(raw(splat));
    }
  });

  it("does not read a multiplication as a splat", () => {
    expect(parseExpression("var.a * 2")).toEqual(raw(v("a"), " * 2"));
  });

  it("does not read a malformed or unclosed step", () => {
    expect(parseExpression("var.a.-1")).toEqual(raw(v("a"), ".-1"));
    expect(parseExpression("var.list[0")).toEqual(raw("var.list[0"));
  });
});

describe("parseExpression: raw code", () => {
  it("lifts each reference out of the code around it", () => {
    expect(parseExpression("var.a + 1")).toEqual(raw(v("a"), " + 1"));
    expect(parseExpression("var.a + var.b")).toEqual(raw(v("a"), " + ", v("b")));
    expect(parseExpression("!var.enabled")).toEqual(raw("!", v("enabled")));
  });

  it("keeps function names and object keys as code, and lifts strings", () => {
    expect(parseExpression('upper("x")')).toEqual(raw("upper(", lit("x"), ")"));
    expect(parseExpression("max(var.a, 1)")).toEqual(raw("max(", v("a"), ", 1)"));
    expect(parseExpression('merge(var.tags, { Name = "x" })')).toEqual(
      raw("merge(", v("tags"), ", { Name = ", lit("x"), " })"),
    );
  });

  it("reads the left side of == as a value, not an object key", () => {
    expect(parseExpression('var.env == "prod"')).toEqual(raw(v("env"), " == ", lit("prod")));
  });

  it("keeps the keywords as code", () => {
    expect(parseExpression("var.enabled == true")).toEqual(raw(v("enabled"), " == true"));
    expect(parseExpression("coalesce(var.flag, false)")).toEqual(
      raw("coalesce(", v("flag"), ", false)"),
    );
    expect(parseExpression("var.a != null")).toEqual(raw(v("a"), " != null"));
  });

  it("reads for expressions as code, lifting the iterator and the collection", () => {
    const s = ref("s", "s");
    expect(parseExpression('[for s in var.list : upper(s) if s != ""]')).toEqual(
      raw("[for ", s, " in ", v("list"), " : upper(", s, ") if ", s, " != ", lit(""), "]"),
    );
    expect(parseExpression("[ for s in var.list : s ]")).toEqual(
      raw("[ for ", s, " in ", v("list"), " : ", s, " ]"),
    );
    expect(parseExpression('["built for prod"]')).toEqual({
      kind: "tuple",
      items: [lit("built for prod")],
    });
  });

  it("keeps a heredoc opaque and drops comments", () => {
    expect(parseExpression('jsondecode(<<EOF\n{"a": 1}\nEOF\n)')).toEqual(
      raw("jsondecode(", { kind: "opaque", text: '<<EOF\n{"a": 1}\nEOF' }, "\n)"),
    );
    expect(parseExpression("min(1, 2) # pick")).toEqual(raw("min(1, 2) "));
    expect(parseExpression("max(1, /* floor */ 2)")).toEqual(raw("max(1,  2)"));
  });
});

describe("parseExpression: conditionals", () => {
  it("splits at the top-level ? and its :", () => {
    expect(parseExpression("length(var.l) > 0 ? var.l[0] : null")).toEqual({
      kind: "conditional",
      cond: raw("length(", v("l"), ") > 0"),
      whenTrue: ref("var.l[0]", "var", { attr: "l" }, { index: lit(0) }),
      whenFalse: lit(null),
    });
    expect(parseExpression("var.l[0] == 1 ? 1 : 2")).toMatchObject({ kind: "conditional" });
    expect(parseExpression("var.m == {} ? 1 : 2")).toMatchObject({ kind: "conditional" });
  });

  it("nests a conditional in the true branch", () => {
    expect(parseExpression("var.a ? var.b ? 1 : 2 : 3")).toEqual({
      kind: "conditional",
      cond: v("a"),
      whenTrue: { kind: "conditional", cond: v("b"), whenTrue: lit(1), whenFalse: lit(2) },
      whenFalse: lit(3),
    });
  });

  it("does not split at a ? or : inside brackets or strings", () => {
    expect(parseExpression("max(var.a ? 1 : 2, 3)")).toEqual(raw("max(", v("a"), " ? 1 : 2, 3)"));
    expect(parseExpression("[var.a ? 1 : 2]")).toEqual({
      kind: "tuple",
      items: [{ kind: "conditional", cond: v("a"), whenTrue: lit(1), whenFalse: lit(2) }],
    });
    expect(parseExpression("{ a = var.b ? 1 : 2 }")).toEqual({
      kind: "object",
      entries: [
        {
          key: "a",
          value: { kind: "conditional", cond: v("b"), whenTrue: lit(1), whenFalse: lit(2) },
        },
      ],
    });
    expect(parseExpression('"a ? b : c"')).toEqual(lit("a ? b : c"));
    expect(parseExpression('var.a ? { "x": 1 } : {}')).toEqual({
      kind: "conditional",
      cond: v("a"),
      whenTrue: { kind: "object", entries: [{ key: "x", value: lit(1) }] },
      whenFalse: { kind: "object", entries: [] },
    });
  });

  it("splits at the top-level ? after a bracketed one", () => {
    expect(parseExpression('lookup(var.m, var.k ? "a" : "b") == "x" ? 1 : 2')).toEqual({
      kind: "conditional",
      cond: raw(
        "lookup(",
        v("m"),
        ", ",
        v("k"),
        " ? ",
        lit("a"),
        " : ",
        lit("b"),
        ") == ",
        lit("x"),
      ),
      whenTrue: lit(1),
      whenFalse: lit(2),
    });
  });

  it("does not read a : with no ? before it as a conditional", () => {
    expect(parseExpression("provider::aws::arn_parse(var.arn)")).toMatchObject({ kind: "raw" });
  });
});
