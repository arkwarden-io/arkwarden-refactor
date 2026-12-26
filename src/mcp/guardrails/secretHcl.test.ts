// A secret spelled through HCL expressions: split over templates, folded by join/format, in a
// heredoc. Every value is an obviously fake literal, built here so this file is not a finding.
import { describe, expect, it } from "vitest";
import { scanDiffForSecrets } from "#app/mcp/guardrails/secretScan";

/** the unified diff of a file whose new content is `lines` */
function addDiff(lines: string[], file = "main.tf"): string {
  return (
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n` +
    lines.map((l) => `+${l}`).join("\n") +
    "\n"
  );
}

// spelled so these are not read as JavaScript templates
const T = "$" + "{";
const HEAD = "AKIA";
const TAIL = "FAKEFAKEFAKE0000";
const interp = (s: string) => `${T}"${s}"}`;
const tfJson = JSON.stringify({ locals: { x: `${T}join("", ["${HEAD}", "${TAIL}"])}` } });

const refused: [string, string[], string?][] = [
  ["a key split over two interpolations", [`x = "${interp(HEAD)}${interp(TAIL)}"`]],
  ["a literal then an interpolated literal", [`x = "${HEAD}${interp(TAIL)}"`]],
  ["a string nested inside an interpolation", [`x = "${T}"${HEAD}${interp(TAIL)}"}"`]],
  ["join of literals", [`x = join("", ["${HEAD}", "${TAIL}"])`]],
  ["join over several lines", ['x = join("", [', `  "${HEAD}",`, `  "${TAIL}",`, "])"]],
  ["format of literals", [`x = format("%s%s", "${HEAD}", "${TAIL}")`]],
  ["join of an identity for", [`x = join("", [for v in ["${HEAD}", "${TAIL}"] : v])`]],
  ["join of concat", [`x = join("", concat(["${HEAD}"], ["${TAIL}"]))`]],
  ["a heredoc", ["x = <<EOT", `${HEAD}${interp(TAIL)}`, "EOT"]],
  ["a heredoc inside join", ['x = join("", [chomp(<<EOT', HEAD, "EOT", `), "${TAIL}"])`]],
  ["a unicode escape", [`x = "\\u0041KIA${TAIL}"`]],
  ["a template directive", [`x = "${HEAD}%{if true}${TAIL}%{endif}"`]],
  ["base64decode", [`x = base64decode("${Buffer.from(HEAD + TAIL).toString("base64")}")`]],
  ["tf.json templates", [tfJson], "main.tf.json"],
  ["password from join", ['password = join("", ["hun", "ter2"])']],
  ["password from format", ['password = format("%s%s", "hun", "ter2")']],
  ["password wholly interpolated literal", [`password = "${interp("hunter2")}"`]],
  ["password in parentheses", ['password = ("hunter2")']],
  ["password after a block comment", ['password = /* x */ "hunter2"']],
  ["password on a conditional", ['password = var.prod ? "hunter2" : ""']],
  ["password through sensitive()", ['password = sensitive("hunter2")']],
  ["password heredoc", ["password = <<EOT", "hunter2", "EOT"]],
  ["object member from join", ['environment = { DB_PASSWORD = join("", ["hun", "ter2"]) }']],
  [
    "variable default from join",
    ['variable "db_password" {', '  default = join("", ["hun", "ter2"])', "}"],
  ],
];

const passed: [string, string[], string?][] = [
  ["join with a variable", ['password = join("-", [var.prefix, "token-name"])']],
  ["format of a variable", ['password = format("%s", var.password)']],
  ["a lookup by name", ['password = var.passwords["app1"]']],
  ["an unknown function", ['password = lookup(var.m, "Prod1Key9x")']],
  ["a conditional of references", ["password = var.a ? var.b : null"]],
  ["a heredoc that reads it", ["password = <<EOT", `${T}var.password}`, "EOT"]],
  ["a reference this file does not define", [`x = "${T}var.a}${TAIL}"`]],
  [
    "a for that changes each item",
    [`x = join("", [for v in ["${HEAD}", "${TAIL}"] : lookup(var.m, v)])`],
  ],
  ["an escaped template", [`x = "${HEAD}$${interp(TAIL)}"`]],
  ["a commented-out join", [`# x = join("", ["${HEAD}", "${TAIL}"])`]],
  ["a type constraint", ['variable "db" {', "  type = object({ password = string })", "}"]],
  ["a for expression", ["tokens = { for k, v in var.x : k => v.name }"]],
];

describe("secrets spelled through HCL expressions", () => {
  it.each(refused)("refuses: %s", (_name, lines, file) => {
    expect(scanDiffForSecrets(addDiff(lines, file)).length).toBeGreaterThan(0);
  });
  it.each(passed)("lets through: %s", (_name, lines, file) => {
    expect(scanDiffForSecrets(addDiff(lines, file))).toEqual([]);
  });
});

describe("a folded value that was only re-indented", () => {
  it("is not new", () => {
    const line = 'password = join("", ["hun", "ter2"])';
    const diff = `diff --git a/main.tf b/main.tf\n--- a/main.tf\n+++ b/main.tf\n@@ -1 +1 @@\n-${line}\n+  ${line}\n`;
    expect(scanDiffForSecrets(diff)).toEqual([]);
  });
});

describe("the HCL reading is bounded", () => {
  const rules = (lines: string[]) => scanDiffForSecrets(addDiff(lines)).map((h) => h.rule);

  it("stays linear on large input", () => {
    const start = Date.now();
    rules(["a ".repeat(100_000)]);
    rules([`x = ${'"'.repeat(100_000)}`]);
    rules(["x = <<A ".repeat(20_000)]);
    rules(Array.from({ length: 20_000 }, () => "x = <<EOT"));
    rules([`x = join("", [${'"a", '.repeat(50_000)}])`]);
    rules(["x = [", ...Array.from({ length: 20_000 }, (_, i) => `  "v${i}",`), "]"]);
    rules(["/* ".repeat(50_000)]);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it.each([
    ["parentheses", `x = ${"(".repeat(5000)}1`],
    ["lists", `x = ${"[".repeat(5000)}`],
    ["templates", `x = "${`${T}"`.repeat(5000)}`],
    ["negations", `x = ${"!".repeat(5000)}a`],
    ["conditionals", `x = ${"a ? ".repeat(5000)}b`],
    ["a joined separator that grows", `x = join("${"s".repeat(2000)}", [${'"", '.repeat(2000)}])`],
  ])("refuses what it gives up on: %s", (_name, line) => {
    expect(rules([line])).toContain("hcl-too-complex-to-scan");
  });

  it("keeps the line scan on text it cannot read", () => {
    expect(rules([`x = ${"(".repeat(5000)}`, 'password = "hunter2"'])).toContain(
      "hardcoded-secret-assignment",
    );
    expect(rules(['x = "unterminated', 'password = "hunter2"'])).toContain(
      "hardcoded-secret-assignment",
    );
    expect(rules(["/* never closed", `x = "${HEAD}${TAIL}"`])).toContain("aws-access-key-id");
  });
});
