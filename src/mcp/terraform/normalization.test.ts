import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceFile } from "#app/mcp/terraform/tree";

// Unwrap the ToolResult envelope so tests assert on the raw object a tool returns.
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import {
  findLegacyBlockAssignments,
  findNormalizationCandidates,
  findRedundantInterpolations,
  scanNormalizationRules,
  scanNormalizations,
} from "#app/mcp/terraform/normalization";
import { NormalizationCandidatesTool } from "#app/mcp/terraform/tools/normalizationCandidates";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-normalize-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe("findRedundantInterpolations", () => {
  it("flags a whole-string interpolation and gives the unwrapped expression", () => {
    const sites = findRedundantInterpolations(`instance_type = "\${var.instance_type}"`);
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      kind: "redundant_interpolation",
      after: "var.instance_type",
    });
    expect(sites[0]?.before).toBe(`"\${var.instance_type}"`);
  });

  it("flags an interpolation inside a list element", () => {
    const sites = findRedundantInterpolations(`security_groups = ["\${aws_security_group.x.id}"]`);
    expect(sites.map((s) => s.after)).toEqual(["aws_security_group.x.id"]);
  });

  it("does NOT flag a partial template (surrounding text or multiple interpolations)", () => {
    expect(findRedundantInterpolations(`name = "\${var.a}-\${var.b}"`)).toEqual([]);
    expect(findRedundantInterpolations(`target = "HTTP:\${var.port}/"`)).toEqual([]);
  });

  it("does NOT flag a plain string or an escaped, non-interpolated $${...}", () => {
    expect(findRedundantInterpolations(`name = "literal"`)).toEqual([]);
    expect(findRedundantInterpolations(`name = "$\${not_interp}"`)).toEqual([]);
  });

  it("handles a nested string inside the interpolation without mis-detecting the end", () => {
    const sites = findRedundantInterpolations(`x = "\${coalesce(var.a, "fallback")}"`);
    expect(sites).toHaveLength(1);
    expect(sites[0]?.after).toBe('coalesce(var.a, "fallback")');
  });

  it("unwraps only the outer wrapper of a nested function-of-template", () => {
    // the real webserver-cluster shape: `"${file("${path.module}/user-data.sh")}"`
    const sites = findRedundantInterpolations(`template = "\${file("\${path.module}/x.sh")}"`);
    expect(sites).toHaveLength(1);
    expect(sites[0]?.after).toBe(`file("\${path.module}/x.sh")`);
  });

  it("ignores interpolations inside comments", () => {
    expect(findRedundantInterpolations(`# was "\${var.x}"\nname = "literal"`)).toEqual([]);
  });

  it("reports 1-based line numbers", () => {
    const sites = findRedundantInterpolations(`a = 1\nb = 2\nc = "\${var.z}"`);
    expect(sites[0]?.line).toBe(3);
  });
});

describe("findLegacyBlockAssignments", () => {
  it("flags legacy config/vars map-argument block syntax", () => {
    const hcl = `data "terraform_remote_state" "db" {\n  config {\n    bucket = "b"\n  }\n}`;
    const sites = findLegacyBlockAssignments(hcl);
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      kind: "legacy_block_assignment",
      after: "config = {",
    });
  });

  it("does NOT flag the modern `= {` form or an unrelated nested block", () => {
    expect(findLegacyBlockAssignments(`  config = {\n`)).toEqual([]);
    expect(findLegacyBlockAssignments(`  lifecycle {\n  }\n`)).toEqual([]);
  });

  it("does NOT flag a genuine `config` BLOCK on a type where it is one", () => {
    // google_composer_environment's `config` is a real nested block, not a map
    // argument — the bare name match used to report it as legacy syntax, and
    // "rewriting" it to `config = {` would break the resource. The enclosing
    // block type is part of the match precisely for this case.
    const hcl = `resource "google_composer_environment" "test" {
  name   = "example"
  config {
    node_count = 3
  }
}`;
    expect(findLegacyBlockAssignments(hcl)).toEqual([]);
  });

  it("requires the enclosing type even for `vars` — a bare match is never enough", () => {
    expect(
      findLegacyBlockAssignments(`resource "unrelated_thing" "x" {\n  vars {\n  }\n}`),
    ).toEqual([]);
    const sites = findLegacyBlockAssignments(
      `data "template_file" "init" {\n  vars {\n    port = 80\n  }\n}`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({ line: 2, after: "vars = {" });
  });
});

describe("scanNormalizations", () => {
  it("merges both kinds in line order", () => {
    const hcl = `data "template_file" "a" {\n  vars {\n  }\n  x = "\${var.y}"\n}`;
    const kinds = scanNormalizations(hcl).map((s) => s.kind);
    expect(kinds).toEqual(["legacy_block_assignment", "redundant_interpolation"]);
  });
});

describe("NormalizationCandidatesTool", () => {
  it("summarises the per-file sites and totals for a legacy file", async () => {
    const cwd = makeDir({
      "main.tf": `resource "aws_security_group_rule" "x" {\n  security_group_id = "\${aws_security_group.x.id}"\n  from_port         = "\${var.port}"\n}`,
    });
    const ctx = {
      payload: { cwd },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    const fn = NormalizationCandidatesTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({ ok: true, file_count: 1, total: 2 });
    expect(String(result.note)).toContain("terraform_equivalence_check");
  });

  it("degrades green on an already-idiomatic workspace", async () => {
    const cwd = makeDir({
      "main.tf": `resource "aws_instance" "web" {\n  ami = var.ami\n}`,
    });
    const ctx = {
      payload: { cwd },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    const fn = NormalizationCandidatesTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({ ok: true, file_count: 0, total: 0 });
  });

  it("marks report_only per file: a module repo's own code, not a deployment root in it", async () => {
    const legacy = `resource "aws_vpc" "this" {\n  cidr_block = "\${var.cidr}"\n}\n`;
    const provider = `provider "aws" {\n  region = "eu-west-1"\n}\n`;
    const cwd = makeDir({
      "main.tf": legacy,
      "envs/prod/main.tf": provider + legacy,
      "examples/complete/main.tf": provider + legacy,
    });
    const ctx = {
      payload: { cwd },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    const fn = NormalizationCandidatesTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<{ report_only?: true; files: { file: string; report_only?: true }[] }>;

    const result = await fn({});

    expect(result.report_only).toBeUndefined();
    const byFile = Object.fromEntries(result.files.map((f) => [f.file, f.report_only]));
    expect(byFile).toEqual({ "main.tf": true, "envs/prod/main.tf": undefined });
  });
});

describe("findNormalizationCandidates (workspace)", () => {
  it("walks the tree and returns kind_counts per file", () => {
    const cwd = makeDir({
      "modules/x/main.tf": `name = "\${var.n}"`,
      "clean.tf": `name = var.n`,
    });
    const files = findNormalizationCandidates(cwd);
    expect(files).toHaveLength(1);
    expect(files[0]?.file).toBe("modules/x/main.tf");
    expect(files[0]?.kind_counts.redundant_interpolation).toBe(1);
  });
});

describe("legacy-interpolation / legacy-block-assignment (the native rules)", () => {
  const ids = (files: SourceFile[]) =>
    scanNormalizationRules(files)
      .map((c) => c.rule_id.replace("infraweaver:", ""))
      .sort();

  /** an interpolation inside a map literal — a position `terraform fmt` leaves. */
  const inMap = (body = `a = "\${var.x}"`) => `resource "r" "n" {\n  tags = {\n    ${body}\n  }\n}`;

  it("says nothing about idiomatic HCL2", () => {
    expect(
      ids([{ path: "main.tf", hcl: `resource "aws_s3_bucket" "b" {\n  bucket = var.name\n}` }]),
    ).toEqual([]);
  });

  it("reports a wrapper in a position `terraform fmt` does not reach", () => {
    expect(ids([{ path: "main.tf", hcl: inMap() }])).toEqual(["legacy-interpolation"]);
  });

  it("reports the legacy map-argument block form", () => {
    expect(
      ids([{ path: "main.tf", hcl: `data "template_file" "x" {\n  vars {\n    a = 1\n  }\n}` }]),
    ).toEqual(["legacy-block-assignment"]);
  });

  describe("what `terraform fmt` already fixes is NOT reported", () => {
    // Verified against Terraform 1.15.8, not assumed. Reporting these would
    // claim credit for the formatter's work and inflate the violation count the
    // standards report renders — the reason `md-01` excludes them, and the same
    // principle that descoped block ordering to fmt.
    it.each([
      ["a top-level attribute", `resource "r" "n" {\n  bucket = "\${var.name}"\n}`],
      [
        "an attribute in a nested block",
        `resource "r" "n" {\n  inner {\n    v = "\${var.x}"\n  }\n}`,
      ],
    ])("%s", (_label, hcl) => {
      expect(ids([{ path: "main.tf", hcl: hcl }])).toEqual([]);
      // the DETECTOR still sees it — the Refactor verb proposes the whole
      // cleanup in one pass. Only the RULE stays quiet.
      expect(scanNormalizations(hcl)).toHaveLength(1);
      expect(scanNormalizations(hcl)[0]?.position).toBe("fmt-rewrites");
    });

    it.each([
      ["a map literal value", inMap()],
      ["a list element", `resource "r" "n" {\n  v = ["\${var.x}"]\n}`],
      ["a call argument", `resource "r" "n" {\n  v = length("\${var.x}")\n}`],
      ["a conditional branch", `resource "r" "n" {\n  v = var.c ? "\${var.x}" : "y"\n}`],
    ])("but %s IS reported", (_label, hcl) => {
      expect(ids([{ path: "main.tf", hcl: hcl }])).toEqual(["legacy-interpolation"]);
      expect(scanNormalizations(hcl)[0]?.position).toBe("fmt-leaves");
    });

    it("does not mistake a comparison's operand for an assignment", () => {
      // `==` ends in `=`; treating it as an assignment would silence a site the
      // rule should report, since fmt leaves comparison operands alone.
      const hcl = `resource "r" "n" {\n  v = var.a == "\${var.b}"\n}`;
      expect(scanNormalizations(hcl)[0]?.position).toBe("fmt-leaves");
    });
  });

  it("emits one concern PER SITE, like every other rule in the pack", () => {
    const rows = Array.from({ length: 4 }, (_, i) => `a${i} = "\${var.v${i}}"`).join("\n    ");
    const concerns = scanNormalizationRules([{ path: "main.tf", hcl: inMap(rows) }]);
    expect(concerns).toHaveLength(4);
    expect(concerns.map((c) => c.location.line)).toEqual([3, 4, 5, 6]);
  });

  it("names the offending text and its rewrite in the evidence", () => {
    const [concern] = scanNormalizationRules([{ path: "main.tf", hcl: inMap() }]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal Terraform interpolation the evidence is required to quote back
    expect(concern?.evidence).toContain('`"${var.x}"`');
    expect(concern?.evidence).toContain("`var.x`");
  });

  it("reports the two kinds separately, so either can be suppressed alone", () => {
    // "individually addressable and independently suppressible" is the point of
    // promoting a detector to a rule; one id covering both would defeat it.
    expect(
      ids([
        {
          path: "main.tf",
          hcl: `${inMap()}\ndata "template_file" "p" {\n  vars {\n    b = 1\n  }\n}`,
        },
      ]),
    ).toEqual(["legacy-block-assignment", "legacy-interpolation"]);
  });

  it("emits in a fixed order regardless of which site appears first", () => {
    const block = `data "template_file" "p" {\n  vars {\n    b = 1\n  }\n}`;
    const first = scanNormalizationRules([{ path: "main.tf", hcl: `${block}\n${inMap()}` }]);
    const second = scanNormalizationRules([{ path: "main.tf", hcl: `${inMap()}\n${block}` }]);
    expect(first.map((c) => c.rule_id)).toEqual(second.map((c) => c.rule_id));
  });

  it("reports as advisory, not as a violation", () => {
    // `"${expr}"` has never stopped working and has no deprecation date. A
    // `medium` here would gate a push on a style preference.
    const [concern] = scanNormalizationRules([{ path: "main.tf", hcl: inMap() }]);
    expect(concern?.severity).toBe("low");
    expect(concern?.category).toBe("style");
  });
});
