import { describe, expect, it } from "vitest";
import { evaluate, type ModuleScope } from "#app/mcp/guardrails/moduleSwitch";

const root: ModuleScope = { files: ["locals {\n  yes = true\n}\n"], args: null, caller: null };
const scope: ModuleScope = {
  files: [
    'variable "on" {\n  default = true\n}\nvariable "text" {\n  default = "true"\n}\nvariable "nothing" {\n  default = null\n}\nvariable "size" {\n  default = 2\n}\nvariable "required" {}\nvariable "passed" {\n  default = false\n}\nvariable "nulled" {\n  default = true\n}\n',
    "locals {\n  both = var.on && var.passed\n  loop = local.loop\n  twice = 1\n}\nlocals {\n  twice = 2\n}\n",
  ],
  args: new Map([
    ["passed", "local.yes"],
    ["nulled", "null"],
  ]),
  caller: root,
};

describe("evaluate", () => {
  it.each([
    ["1", 1],
    ["true ? 1 : 0", 1],
    ["(var.on) ? 1 : 0", 1],
    ["var.on && !var.passed ? 1 : 0", 0],
    ["local.both ? 1 : 0", 1],
    ["var.text ? 1 : 0", 1],
    ["!var.text ? 1 : 0", 0],
    ["false && var.required", false],
    ["true || var.required", true],
    ["false || false", false],
    ["true && true", true],
    ["var.nothing == null", true],
    ["var.nothing != null ? 1 : 0", 0],
    ["var.on == null", false],
    ["null != var.on", true],
    ["false || true", true],
    ["var.required || true", true],
    ["var.required && false", false],
    ['"false" ? 1 : 0', 0],
    ["var.size > 2", false],
    ["var.size < 2", false],
    ["var.size > 1 ? 1 : 0", 1],
    ["var.size < 1", false],
    ["var.size >= 2", true],
    ["var.size <= 1", false],
    ['var.text == "true"', true],
    ['"a" != "b"', true],
    ["true ? false ? 3 : 4 : 5", 4],
    ["var.on\n  ? 1\n  : 0", 1],
    ['"a \\"b\\""', 'a "b"'],
  ])("reads %s", (text, value) => {
    expect(evaluate(text, scope)).toBe(value);
  });

  it.each([
    "var.required ? 1 : 0",
    "var.unknown",
    "var.nulled ? 1 : 0",
    "local.loop",
    "local.twice",
    "local.both.deep",
    "true && var.required",
    "false || var.required",
    "var.required == 1",
    "1 != var.required",
    "var.required != null",
    "null == var.required",
    "!var.required",
    "var.required || false",
    "var.required && true",
    'var.size == "2"',
    'var.text > "a"',
    "length(var.on)",
    'try(var.on, "x") ? 1 : 0',
    '"$' + '{var.on}"',
    "1 + 1",
    "true ? 1",
    "(true",
    "true true",
    "true &&",
    ")",
    "",
    "/* on */ 1",
    "aws_s3_bucket.this.id",
  ])("has no value for %s", (text) => {
    expect(evaluate(text, scope)).toBeUndefined();
  });

  it("does not know a root's inputs, even with a default", () => {
    const files = ['variable "on" {\n  default = true\n}\n'];
    expect(evaluate("var.on", { files, args: null, caller: null })).toBeUndefined();
  });
});
