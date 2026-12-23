// Regressions from the 22 Dec review, each against a real repository: what a committed file can
// hide from the secret scan, what a changed repetition destroys, and which reformat was asked for.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal HCL interpolation fixtures
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  assertNoFormattingChurn,
  assertNoSecretsInDiff,
  assertNoUncoveredRename,
  isFormattingOnlyChange,
  REMEDIATE_MODE,
} from "#app/mcp/guardrails";
import { scanDiffForSecrets } from "#app/mcp/guardrails/secretScan";
import type { ToolContext } from "#app/mcp/server";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";

const cwd = process.cwd();
const dirs: string[] = [];
afterEach(() => process.chdir(cwd));
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string | Buffer>;

/** a repository with `before` at the run's start and `after` committed on top; the test sits in it */
function repo(before: Files, after: Files): ToolContext {
  const dir = mkdtempSync(join(tmpdir(), "review-findings-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      encoding: "utf-8",
    });
  const commit = (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git("add", "-A");
    git("commit", "-qm", "c", "--allow-empty");
  };
  git("init", "-q", "-b", "main");
  commit(before);
  const sha = git("rev-parse", "HEAD").trim();
  commit(after);
  process.chdir(dir);
  return {
    payload: {},
    toolState: {
      selectedMode: REMEDIATE_MODE,
      initialHead: { kind: "branch", name: "main" },
      initialSha: sha,
    },
    tmpdir: dir,
  } as unknown as ToolContext;
}

// assembled, so no scanner reads this file as holding a credential
const LITERAL = ["Sup3r", "S3cret"].join("");
const assignment = (value: string, key = "password") => `  ${key} = "${value}"`;
const added = (...lines: string[]) =>
  ["+++ b/main.tf", `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n");
const rules = (...lines: string[]) => scanDiffForSecrets(added(...lines)).map((h) => h.rule);

describe("secret scan over the real diff", () => {
  it.each(["*.tf -diff\n", "*.tf binary\n"])("is not blinded by .gitattributes %j", (attrs) => {
    const ctx = repo(
      { ".gitattributes": attrs, "main.tf": "a = 1\n" },
      { "main.tf": `a = 1\n${assignment(LITERAL)}\n` },
    );
    expect(() => assertNoSecretsInDiff(ctx)).toThrow(/main\.tf:2/);
  });

  it("copes with a genuinely binary file", () => {
    const blob = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < blob.length; i++) blob[i] = (i * 2654435761) >>> 13;
    const ctx = repo({ "main.tf": "a = 1\n" }, { "lambda.zip": blob });
    const started = Date.now();
    expect(() => assertNoSecretsInDiff(ctx)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("sees a heredoc opened far above the change", () => {
    const script = (last: string) =>
      `resource "x" "y" {\n  user_data = <<-EOT\n${"echo a\n".repeat(20)}${last}\nEOT\n}\n`;
    const ctx = repo(
      { "main.tf": script("echo b") },
      { "main.tf": script(`DB_PASSWORD=${LITERAL}`) },
    );
    expect(() => assertNoSecretsInDiff(ctx)).toThrow(/hardcoded-secret-in-heredoc/);
  });

  it("does not read a commented-out heredoc opener as one", () => {
    const ctx = repo(
      { "main.tf": "# user_data = <<EOT\n" },
      { "main.tf": "# user_data = <<EOT\npassword = var.password\n" },
    );
    expect(() => assertNoSecretsInDiff(ctx)).not.toThrow();
  });
});

describe("secret scan: templates and placeholders", () => {
  it.each([
    `{${LITERAL}}`,
    `[${LITERAL}]`,
    `<${LITERAL}>`,
    `$\${${LITERAL}}`,
    `%%{${LITERAL}}`,
    "%{if var.prod}correcthorse%{else}battery%{endif}",
    "%{if var.prod}correcthorse%{else}${var.dev}%{endif}",
    "<correcthorse>",
    `\${var.prod ? "${LITERAL}" : ""}`,
  ])("refuses a literal dressed as a placeholder or template: %j", (value) => {
    expect(rules(assignment(value))).toEqual(["hardcoded-secret-assignment"]);
  });

  it("passes a reference that quotes a key inside its template", () => {
    expect(rules(assignment('${data.aws_x.db2prod.result["password"]}'))).toEqual([]);
  });

  it.each(["<password>", "{db_password}", "[YOUR PASSWORD]", "*****"])(
    "passes the unfilled placeholder %j",
    (value) => {
      expect(rules(assignment(value))).toEqual([]);
    },
  );

  it.each([
    `${LITERAL}-\${var.env}`,
    `\${var.env}-${LITERAL}`,
    `\${lookup(var.m, var.k)}${LITERAL}`,
    `Server=\${var.host};Password=hunterhunter;`,
  ])("refuses literal secret text beside a template: %s", (value) => {
    expect(rules(assignment(value))).toEqual(["hardcoded-secret-assignment"]);
  });

  it.each([
    "${var.prefix}-token-name",
    "${var.prefix}-db-password-${var.env}",
    "Server=db;Password=${var.pw};",
    "${var.org}/oauth2/token",
    "arn:aws:s3:::${var.bucket}/*",
    '${lookup(var.m, "Sup3rKeyName")}',
    "none",
    "None",
    "null",
    "false",
    "<password>",
  ])("allows %s", (value) => {
    expect(rules(assignment(value, "token"))).toEqual([]);
  });
});

describe("secret scan: one very long line", () => {
  const N = 200_000;
  it.each([
    ["letters", "a".repeat(N)],
    ["capitals used as a key", `${"A".repeat(N)} = "x"`],
    ["a URL scheme", `${"a".repeat(N)}://`],
    ["blanks in an export", `export a=x${" ".repeat(N)}y`],
    ["semicolons in an export", `export PASSWORD=x${";".repeat(N)}y`],
    ["semicolons in a URL password", `a://u:x${";".repeat(N)}y@h`],
  ])("is scanned in linear time: %s", (_name, line) => {
    const started = Date.now();
    scanDiffForSecrets(added(line));
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("still finds a secret at the end of a long line", () => {
    expect(rules(`${"a".repeat(N)} postgres://app:${LITERAL}@db/x`)).toContain(
      "credentials-in-url",
    );
    expect(rules(`export PASSWORD=${LITERAL}${" ".repeat(N)}`)).toContain(
      "hardcoded-secret-in-heredoc",
    );
  });
});

const bucket = (body: string) => `resource "aws_s3_bucket" "a" {\n${body}\n}\n`;
const moved = (from: string, to: string) =>
  `moved {\n  from = aws_s3_bucket.a${from}\n  to = aws_s3_bucket.a${to}\n}\n`;

describe("repetition and rename in the state guardrail", () => {
  const counted = bucket("  count = 2");
  const keyed = bucket('  for_each = toset(["x", "y"])');

  it("refuses count to for_each over new keys without moved blocks", () => {
    const ctx = repo({ "main.tf": counted }, { "main.tf": keyed });
    expect(() => assertNoUncoveredRename(ctx)).toThrow(/instance \[0\], \[1\]/);
  });

  it("allows it once every old instance has a moved block", () => {
    const ctx = repo(
      { "main.tf": counted },
      { "main.tf": keyed + moved("[0]", '["x"]') + moved("[1]", '["y"]') },
    );
    expect(() => assertNoUncoveredRename(ctx)).not.toThrow();
  });

  it("allows a scale-down of the same kind", () => {
    const ctx = repo({ "main.tf": counted }, { "main.tf": bucket("  count = 1") });
    expect(() => assertNoUncoveredRename(ctx)).not.toThrow();
  });

  const json = (name: string, body: object) =>
    JSON.stringify({ resource: { aws_s3_bucket: { [name]: body } } });

  it("refuses a rename in .tf.json", () => {
    const ctx = repo({ "main.tf.json": json("a", {}) }, { "main.tf.json": json("b", {}) });
    expect(() => assertNoUncoveredRename(ctx)).toThrow(/aws_s3_bucket\.a disappeared/);
  });

  it("refuses a rekey in .tf.json", () => {
    const ctx = repo(
      { "main.tf.json": json("a", { count: 2 }) },
      { "main.tf.json": json("a", { for_each: ["x", "y"] }) },
    );
    expect(() => assertNoUncoveredRename(ctx)).toThrow(/between `count` and `for_each`/);
  });

  it("accepts a rename covered by a moved block in .tf.json", () => {
    const after = JSON.stringify({
      resource: { aws_s3_bucket: { b: {} } },
      moved: [{ from: "aws_s3_bucket.a", to: "aws_s3_bucket.b" }],
    });
    const ctx = repo({ "main.tf.json": json("a", {}) }, { "main.tf.json": after });
    expect(() => assertNoUncoveredRename(ctx)).not.toThrow();
  });

  it("fails closed on a .tf.json it cannot read", () => {
    const ctx = repo({ "main.tf.json": json("a", {}) }, { "main.tf.json": "{" });
    expect(() => assertNoUncoveredRename(ctx)).toThrow(/could not be read/);
  });
});

describe("formatting guardrail: a requested terraform-fmt fix", () => {
  const before = 'locals {\n    a="1"\n}\n';
  const after = 'locals {\n  a = "1"\n}\n';

  function run(concernSource: string, branch = "remediate/g1") {
    const ctx = repo({ "infra/main.tf": before }, { "infra/main.tf": after });
    const session = scanSessionOf(ctx.toolState);
    session.baselineFmtDriftFiles = ["infra/main.tf"];
    session.concernsById = new Map([
      ["c1", { id: "c1", source: concernSource, location: { file: "infra/main.tf" } } as never],
    ]);
    session.remediationGroups = [{ id: "g1", branch: "remediate/g1", concern_ids: ["c1"] }];
    return () => assertNoFormattingChurn(ctx, () => branch);
  }

  it("allows the file the branch was asked to format", () => {
    expect(run("terraform-fmt")).not.toThrow();
  });

  it("refuses it on a branch asked to fix something else", () => {
    expect(run("checkov")).toThrow(/formatting guardrail/);
    expect(run("terraform-fmt", "remediate/other")).toThrow(/formatting guardrail/);
  });
});

describe("formatting-only comparison keeps literals", () => {
  it.each([
    ['name = "a  b"', 'name = "a b"'],
    ['name = "${f("a  b")}"', 'name = "${f("a b")}"'],
    ["x = <<EOT\na  b\nEOT", "x = <<EOT\na b\nEOT"],
    ["x = <<EOT\n  a\nEOT", "x = <<EOT\na\nEOT"],
    ["x = <<EOT\na\n\nb\nEOT", "x = <<EOT\na\nb\nEOT"],
  ])("%j is a real change from %j", (was, now) => {
    expect(isFormattingOnlyChange(was, now)).toBe(false);
  });
});
