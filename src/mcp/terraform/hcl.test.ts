import { describe, expect, it } from "vitest";
import {
  clearHclParseCache,
  createLineMap,
  isStringLiteral,
  lineMapFor,
  lineOf,
  maskNonCode,
  matchBraceBody,
  parseBlocks,
  stripTrailingComment,
  topLevelAssignments,
  topLevelEntries,
} from "#app/mcp/terraform/hcl";

// This module is the substrate every native rule reads through. A bug here does
// not surface as a parse error — it surfaces as a finding at the wrong line, or a
// finding that should never have fired. The awkward inputs are the point.

describe("matchBraceBody", () => {
  it("matches nested braces", () => {
    const hcl = `{ a = { b = 1 } }`;
    expect(matchBraceBody(hcl, 0)?.text).toBe(" a = { b = 1 } ");
  });

  it("is not closed by a brace inside a string or an interpolation", () => {
    const hcl = `{ name = "a}b" tpl = "\${x}" }`;
    expect(matchBraceBody(hcl, 0)?.end).toBe(hcl.length - 1);
  });

  it("is not closed by a brace inside a comment or a heredoc", () => {
    const hcl = `{\n  # }\n  body = <<EOF\n}\nEOF\n}`;
    expect(matchBraceBody(hcl, 0)?.end).toBe(hcl.length - 1);
  });

  it("returns null when the block never closes, rather than guessing", () => {
    expect(matchBraceBody(`{ a = 1`, 0)).toBeNull();
  });
});

describe("parseBlocks", () => {
  it("reads keyword, labels and 1-based header line", () => {
    const hcl = `# comment\nresource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n`;
    const [block] = parseBlocks(hcl, ["resource"]);
    expect(block).toMatchObject({ keyword: "resource", labels: ["aws_s3_bucket", "b"], line: 2 });
    expect(block?.body).toContain(`bucket = "x"`);
  });

  it("reads labels written as bare identifiers, as the HCL grammar allows", () => {
    // pre-0.12 style, still valid: terragoat's eks.tf is written this way, and
    // a reader that missed it saw a `terraform fmt` that quoted the labels as
    // seven resources being added
    const hcl = `resource aws_vpc "eks_vpc" {\n  cidr_block = "10.0.0.0/16"\n}\ndata aws_iam_policy_document doc {}\nmodule net {\n  source = "./net"\n}\n`;
    expect(
      parseBlocks(hcl, ["resource", "data", "module"]).map((b) => [b.keyword, ...b.labels]),
    ).toEqual([
      ["resource", "aws_vpc", "eks_vpc"],
      ["data", "aws_iam_policy_document", "doc"],
      ["module", "net"],
    ]);
  });

  it("does not treat a NESTED same-keyword block as a second top-level one", () => {
    // Resuming past the closing brace is what prevents the same block being
    // reported twice — and a duplicate finding is indistinguishable from a real
    // second occurrence once it reaches a report.
    const hcl = `resource "a" "b" {\n  x = 1\n}\nresource "c" "d" {\n  y = 2\n}\n`;
    expect(parseBlocks(hcl, ["resource"]).map((b) => b.labels[1])).toEqual(["b", "d"]);
  });

  it("ignores a keyword that appears mid-line or inside a string", () => {
    const hcl = `locals {\n  note = "resource \\"a\\" \\"b\\" {"\n}\n`;
    expect(parseBlocks(hcl, ["resource"])).toEqual([]);
  });

  it("handles a block with no labels and one with three", () => {
    expect(parseBlocks(`lifecycle {\n  x = 1\n}\n`, ["lifecycle"])[0]?.labels).toEqual([]);
    expect(parseBlocks(`list "a" "b" "c" {\n}\n`, ["list"])[0]?.labels).toEqual(["a", "b", "c"]);
  });

  it("returns nothing for an empty keyword set", () => {
    expect(parseBlocks(`resource "a" "b" {}\n`, [])).toEqual([]);
  });

  it("reports header, body-open and closing lines — counted forward, still exact", () => {
    // Line numbers advance with the scan instead of rescanning from byte 0 per
    // block. Several blocks in one file is the case that would expose a drifting
    // cursor, and a wrong line here is a finding pointing at innocent code.
    const hcl = [
      `# 1`,
      `resource "a" "one" {`, // 2
      `  x = 1`, // 3
      `}`, // 4
      ``, // 5
      `resource "b" "two" {`, // 6
      `  y = 2`, // 7
      `}`, // 8
      ``,
    ].join("\n");
    expect(parseBlocks(hcl, ["resource"]).map((b) => [b.line, b.bodyLine, b.endLine])).toEqual([
      [2, 2, 4],
      [6, 6, 8],
    ]);
  });

  it("keeps lines exact when a header spans nothing but the body spans many lines", () => {
    const hcl = `locals {\n  a = 1\n  b = 2\n  c = 3\n}\nlocals {\n  d = 4\n}\n`;
    expect(parseBlocks(hcl, ["locals"]).map((b) => [b.line, b.endLine])).toEqual([
      [1, 5],
      [6, 8],
    ]);
  });
});

describe("topLevelAssignments", () => {
  it("reads depth-0 assignments only", () => {
    const body = `\n  a = 1\n  nested {\n    b = 2\n  }\n  c = 3\n`;
    expect(topLevelAssignments(body).map((x) => x.name)).toEqual(["a", "c"]);
  });

  it("reports body-relative 1-based lines", () => {
    const body = `\n  a = 1\n  b = 2\n`;
    expect(topLevelAssignments(body).map((x) => x.bodyLine)).toEqual([2, 3]);
  });

  it("skips commented-out assignments and heredoc bodies", () => {
    const body = `\n  # a = 1\n  script = <<EOF\nb = 2\nEOF\n  c = 3\n`;
    expect(topLevelAssignments(body).map((x) => x.name)).toEqual(["script", "c"]);
  });

  it("does not read an equality comparison as an assignment", () => {
    expect(topLevelAssignments(`\n  count = x == y ? 1 : 0\n`).map((x) => x.name)).toEqual([
      "count",
    ]);
  });

  it("does not descend into a bracketed list's contents", () => {
    const body = `\n  events = [after_create, after_update]\n  actions = [action.a.b]\n`;
    expect(topLevelAssignments(body).map((x) => x.name)).toEqual(["events", "actions"]);
  });

  it("still truncates a multi-line value at its first line — the contract seven rules rely on", () => {
    // topLevelEntries reads the whole value now; this wrapper must not, or the
    // rules built on it would start asserting on text they never saw before.
    const body = `\n  tags = {\n    Env = "dev"\n  }\n  name = "x"\n`;
    expect(topLevelAssignments(body)).toEqual([
      { name: "tags", value: "{", bodyLine: 2 },
      { name: "name", value: '"x"', bodyLine: 5 },
    ]);
  });

  it("keeps a heredoc opener as the value, not the empty string", () => {
    // the heredoc IS the value; an earlier draft of the shared walker treated it
    // like a comment and ended the value before it, which silently produced
    // `password_wo = ` in a proposed rewrite.
    const body = `\n  data = <<EOF\nsecret\nEOF\n`;
    expect(topLevelAssignments(body)[0]).toEqual({ name: "data", value: "<<EOF", bodyLine: 2 });
  });
});

describe("topLevelEntries", () => {
  it("reads a multi-line object value in full", () => {
    const body = `\n  tags = {\n    Env = "dev"\n    Team = "core"\n  }\n`;
    const [entry] = topLevelEntries(body);
    expect(entry).toMatchObject({ name: "tags", kind: "attr", complete: true, bodyLine: 2 });
    expect(entry?.value).toBe('{\n    Env = "dev"\n    Team = "core"\n  }');
  });

  it("reads a multi-line list, and a call whose parenthesis spans the lines", () => {
    const body = `\n  a = [\n    1,\n    2,\n  ]\n  b = merge(\n    var.x,\n    { y = 1 },\n  )\n`;
    const entries = topLevelEntries(body);
    expect(entries.map((e) => e.name)).toEqual(["a", "b"]);
    expect(entries[0]?.value).toBe("[\n    1,\n    2,\n  ]");
    expect(entries[1]?.value).toBe("merge(\n    var.x,\n    { y = 1 },\n  )");
    expect(entries.every((e) => e.complete)).toBe(true);
  });

  it("reads a heredoc value whole", () => {
    const body = `\n  script = <<EOF\nline one\nline two\nEOF\n  after = 1\n`;
    const entries = topLevelEntries(body);
    expect(entries.map((e) => e.name)).toEqual(["script", "after"]);
    expect(entries[0]?.value).toBe("<<EOF\nline one\nline two\nEOF");
  });

  it("is not fooled by a closing brace inside a string", () => {
    const body = `\n  tags = {\n    Pattern = "}"\n  }\n  after = 1\n`;
    const entries = topLevelEntries(body);
    expect(entries.map((e) => e.name)).toEqual(["tags", "after"]);
    expect(entries[0]?.value).toBe('{\n    Pattern = "}"\n  }');
  });

  it("stops an attribute value at a trailing comment, but not at one inside brackets", () => {
    expect(topLevelEntries(`\n  a = 1 # why\n`)[0]?.value).toBe("1");
    const nested = topLevelEntries(`\n  a = {\n    b = 1 # why\n  }\n`)[0];
    expect(nested?.value).toBe("{\n    b = 1 # why\n  }");
  });

  it("distinguishes nested blocks and dynamic labels from attributes", () => {
    const body = `\n  bucket = "x"\n  versioning {\n    status = "Enabled"\n  }\n  dynamic "ingress" {\n    for_each = var.rules\n  }\n`;
    expect(topLevelEntries(body).map((e) => [e.name, e.kind])).toEqual([
      ["bucket", "attr"],
      ["versioning", "block"],
      ["ingress", "dynamic"],
    ]);
    expect(topLevelEntries(body)[1]?.value).toBe('\n    status = "Enabled"\n  ');
  });

  it("reports an unterminated value as incomplete rather than guessing", () => {
    const [entry] = topLevelEntries(`\n  tags = {\n    Env = "dev"\n`);
    expect(entry).toMatchObject({ name: "tags", complete: false });
  });

  it("resumes cleanly after a nested block, without counting its way back out", () => {
    const body = `\n  a = 1\n  nested {\n    inner = 2\n    deeper {\n      x = 3\n    }\n  }\n  b = 4\n`;
    expect(topLevelEntries(body).map((e) => e.name)).toEqual(["a", "nested", "b"]);
  });
});

describe("stripTrailingComment", () => {
  it("removes a trailing comment but keeps a `#` inside a string", () => {
    expect(stripTrailingComment(`true # keep prod safe`)).toBe("true");
    expect(stripTrailingComment(`"a#b" // note`)).toBe(`"a#b"`);
  });

  it("keeps a heredoc opener — it is part of the value, not a span to stop at", () => {
    // Treating `<<EOF` as a skippable span truncated the value to "", which then
    // flowed into a proposed edit as `x = ` and produced a broken rewrite.
    expect(stripTrailingComment(`<<EOF`)).toBe("<<EOF");
    expect(stripTrailingComment(`<<-EOT # note`)).toBe("<<-EOT");
  });
});

describe("isStringLiteral", () => {
  it("is true only for a bare quoted string with no interpolation", () => {
    expect(isStringLiteral(`"hunter2"`)).toBe(true);
    expect(isStringLiteral(`"hunter2" # inline note`)).toBe(true);
  });

  it("is false for references, interpolations and concatenations", () => {
    expect(isStringLiteral(`var.password`)).toBe(false);
    expect(isStringLiteral(`"\${var.prefix}-pw"`)).toBe(false);
    expect(isStringLiteral(`"a" == "b"`)).toBe(false);
    expect(isStringLiteral(`""`)).toBe(true);
    expect(isStringLiteral(``)).toBe(false);
  });
});

describe("lineOf", () => {
  it("is 1-based and counts newlines before the index", () => {
    const s = `a\nb\nc`;
    expect(lineOf(s, 0)).toBe(1);
    expect(lineOf(s, 2)).toBe(2);
    expect(lineOf(s, 4)).toBe(3);
  });
});

// `createLineMap` exists only to answer the same question as `lineOf` faster, so
// the property worth testing is not that it computes some line number — it is
// that it computes the SAME one, everywhere, including off the ends. A divergence
// here would not throw; it would quietly shift the anchor of every finding a
// per-site rule reports, which is the kind of defect that reaches a pull-request
// comment before it reaches a test.
describe("createLineMap agrees with lineOf", () => {
  const CASES: Record<string, string> = {
    empty: "",
    "no trailing newline": 'resource "a" "b" {}',
    "trailing newline": "a\nb\nc\n",
    "leading newline": "\na\n",
    "consecutive blank lines": "a\n\n\n\nb",
    "crlf line endings": "a\r\nb\r\nc\r\n",
    "newlines only": "\n\n\n",
    "many lines": Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n"),
  };

  for (const [name, hcl] of Object.entries(CASES)) {
    it(`matches at every index — ${name}`, () => {
      const map = createLineMap(hcl);
      // past both ends on purpose: callers pass indices from regex matches and
      // the two must agree on out-of-range rather than each guessing.
      const disagreements: string[] = [];
      for (let i = -3; i <= hcl.length + 3; i++) {
        const fast = map.lineAt(i);
        const slow = lineOf(hcl, i);
        if (fast !== slow) disagreements.push(`index ${i}: lineAt=${fast} lineOf=${slow}`);
      }
      expect(disagreements).toEqual([]);
    });
  }
});

// The memo is meant to be invisible: it must not change what a caller sees, only
// how often the text is walked. These pin the parts of "invisible" that a wrong
// cache would break — a stale answer after an edit, and a collision between two
// keyword sets asked of the same text.
describe("parseBlocks memoisation", () => {
  const hcl = `resource "aws_s3_bucket" "a" {\n  bucket = "x"\n}\n\nvariable "v" {\n  type = string\n}\n`;

  it("returns the same blocks on a repeat call", () => {
    const first = parseBlocks(hcl, ["resource"]);
    const second = parseBlocks(hcl, ["resource"]);
    expect(second).toEqual(first);
    expect(second[0]?.labels).toEqual(["aws_s3_bucket", "a"]);
  });

  it("keeps different keyword sets apart on the same text", () => {
    expect(parseBlocks(hcl, ["resource"]).map((b) => b.keyword)).toEqual(["resource"]);
    expect(parseBlocks(hcl, ["variable"]).map((b) => b.keyword)).toEqual(["variable"]);
    expect(parseBlocks(hcl, ["resource", "variable"]).map((b) => b.keyword)).toEqual([
      "resource",
      "variable",
    ]);
  });

  it("does not serve an edited file the previous file's blocks", () => {
    const before = parseBlocks(hcl, ["resource"]);
    const edited = hcl.replace('"a"', '"b"');
    const after = parseBlocks(edited, ["resource"]);
    expect(before[0]?.labels[1]).toBe("a");
    expect(after[0]?.labels[1]).toBe("b");
  });

  it("re-parses to the same answer after the cache is dropped", () => {
    const warm = parseBlocks(hcl, ["resource"]);
    clearHclParseCache();
    expect(parseBlocks(hcl, ["resource"])).toEqual(warm);
  });

  it("parses nested bodies consistently whether or not the outer parse was cached", () => {
    const nested = `resource "aws_db_instance" "d" {\n  lifecycle {\n    prevent_destroy = var.p\n  }\n}\n`;
    clearHclParseCache();
    const cold = parseBlocks(parseBlocks(nested, ["resource"])[0]!.body, ["lifecycle"]);
    const warm = parseBlocks(parseBlocks(nested, ["resource"])[0]!.body, ["lifecycle"]);
    expect(warm).toEqual(cold);
    expect(warm[0]?.keyword).toBe("lifecycle");
  });
});

// `lineMapFor` replaced a forward newline counter inside `parseBlocks` and two
// independent `createLineMap` calls in the rule modules. All three answered the
// same question, so the memo is only safe while it keeps answering it the same
// way — including for the awkward inputs the forward counter handled by accident.
describe("lineMapFor agrees with the line counters it replaced", () => {
  const texts = [
    "a\nb\nc\n",
    '\n\n\nresource "x" "y" {\n}\n',
    "no trailing newline",
    "",
    "crlf\r\nlines\r\nhere\r\n",
    'resource "a" "b" {\n  x = <<EOT\nheredoc } line\nEOT\n}\n',
  ];

  it("returns the same line as lineOf and createLineMap at every index", () => {
    for (const text of texts) {
      clearHclParseCache();
      const memoised = lineMapFor(text);
      const fresh = createLineMap(text);
      for (let i = 0; i <= text.length; i++) {
        expect(memoised.lineAt(i), `index ${i} of ${JSON.stringify(text)}`).toBe(lineOf(text, i));
        expect(fresh.lineAt(i)).toBe(lineOf(text, i));
      }
    }
  });

  it("clamps out-of-range indices the way lineOf does", () => {
    clearHclParseCache();
    const map = lineMapFor("a\nb\n");
    expect(map.lineAt(-5)).toBe(lineOf("a\nb\n", -5));
    expect(map.lineAt(9999)).toBe(lineOf("a\nb\n", 9999));
  });

  it("returns the same index object for the same text, and a new one after an edit", () => {
    clearHclParseCache();
    const text = "a\nb\n";
    expect(lineMapFor(text)).toBe(lineMapFor(text));
    expect(lineMapFor(`${text}c\n`)).not.toBe(lineMapFor(text));
  });

  it("reports block lines identically whether or not the index was pre-built", () => {
    const hcl = '# lead\n\nresource "aws_s3_bucket" "a" {\n  bucket = "x"\n}\n';
    clearHclParseCache();
    const cold = parseBlocks(hcl, ["resource"]).map((b) => [b.line, b.bodyLine, b.endLine]);
    clearHclParseCache();
    lineMapFor(hcl); // index built first, by a different consumer
    const warm = parseBlocks(hcl, ["resource"]).map((b) => [b.line, b.bodyLine, b.endLine]);
    expect(warm).toEqual(cold);
    expect(cold).toEqual([[3, 3, 5]]);
  });
});

describe("block comments", () => {
  // HCL2 has `/* … */` and this scanner used not to know it, so a brace inside
  // one was counted as real. That is not a parse error — it is a block that
  // closes early, and every rule reading through here then reports at a line
  // that is not the line of the problem.
  const OPEN = "/*";
  const CLOSE = "*/";
  const names = (body: string) => topLevelAssignments(body).map((x) => x.name);

  it("does not let a brace inside a block comment close the block", () => {
    const hcl = `{\n  ${OPEN} } ${CLOSE}\n  a = 1\n}`;
    const matched = matchBraceBody(hcl, 0);
    expect(matched?.end).toBe(hcl.length - 1);
    expect(matched?.text).toContain("a = 1");
  });

  it("reads an argument that a commented-out brace used to hide", () => {
    const body = `\n  ${OPEN} old_block { ${CLOSE}\n  region = "eu-west-2"\n`;
    expect(names(body)).toEqual(["region"]);
  });

  it("skips a multi-line block comment whole", () => {
    const body = `\n  ${OPEN}\n  bucket = "not-real"\n  ${CLOSE}\n  bucket = "real"\n`;
    expect(topLevelAssignments(body)).toEqual([{ name: "bucket", value: '"real"', bodyLine: 5 }]);
  });

  it("treats an unterminated block comment as running to end of file", () => {
    // The alternative — resuming inside the comment — invents arguments out of
    // prose, which is worse than seeing nothing.
    const body = `\n  name = "a"\n  ${OPEN} bucket = "b"\n`;
    expect(names(body)).toEqual(["name"]);
  });
});

describe("maskNonCode", () => {
  it("blanks comments and heredoc bodies, keeps strings and every offset", () => {
    const hcl = `# resource "a" "b" {\n/* resource "c" "d" {} */ resource "e" "f" {}\nx = <<EOF\nresource "g" "h" {\nEOF\ny = "# not a comment"\n`;
    const masked = maskNonCode(hcl);
    expect(masked).toHaveLength(hcl.length);
    expect(masked.split("\n")).toHaveLength(hcl.split("\n").length);
    expect(masked).not.toContain('"a"');
    expect(masked).not.toContain('"c"');
    expect(masked).not.toContain('"g"');
    expect(masked).toContain('resource "e" "f" {}');
    expect(masked).toContain('"# not a comment"');
  });
});

describe("parseBlocks over comments", () => {
  const HIDDEN_HCL = [
    '/* c */ resource "aws_db_instance" "inline" {',
    '  identifier = "inline"',
    "}",
    "/*",
    'resource "aws_db_instance" "commented" {',
    '  identifier = "commented"',
    "}",
    "*/",
    '# resource "aws_s3_bucket" "hashed" {}',
    'resource "aws_s3_bucket" "real" { # { a stray brace in a comment',
    '  bucket = "real"',
    "}",
  ].join("\n");

  it("finds a header after an inline comment and skips one inside a block comment", () => {
    clearHclParseCache();
    expect(parseBlocks(HIDDEN_HCL, ["resource"]).map((b) => b.labels.join("."))).toEqual([
      "aws_db_instance.inline",
      "aws_s3_bucket.real",
    ]);
  });
});
