import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Unwrap the ToolResult envelope so tests assert on the raw object a tool returns.
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(
      fn: (params: T) => Promise<R>,
    ): ((params: T) => Promise<R>) => fn,
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import {
  findLegacyBlockAssignments,
  findNormalizationCandidates,
  findRedundantInterpolations,
  NormalizationCandidatesTool,
  scanNormalizations,
} from "#app/mcp/terraform/normalization";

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
    const sites = findRedundantInterpolations(
      `instance_type = "\${var.instance_type}"`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      kind: "redundant_interpolation",
      after: "var.instance_type",
    });
    expect(sites[0]?.before).toBe(`"\${var.instance_type}"`);
  });

  it("flags an interpolation inside a list element", () => {
    const sites = findRedundantInterpolations(
      `security_groups = ["\${aws_security_group.x.id}"]`,
    );
    expect(sites.map((s) => s.after)).toEqual(["aws_security_group.x.id"]);
  });

  it("does NOT flag a partial template (surrounding text or multiple interpolations)", () => {
    expect(findRedundantInterpolations(`name = "\${var.a}-\${var.b}"`)).toEqual(
      [],
    );
    expect(
      findRedundantInterpolations(`target = "HTTP:\${var.port}/"`),
    ).toEqual([]);
  });

  it("does NOT flag a plain string or an escaped, non-interpolated $${...}", () => {
    expect(findRedundantInterpolations(`name = "literal"`)).toEqual([]);
    expect(findRedundantInterpolations(`name = "$\${not_interp}"`)).toEqual([]);
  });

  it("handles a nested string inside the interpolation without mis-detecting the end", () => {
    const sites = findRedundantInterpolations(
      `x = "\${coalesce(var.a, "fallback")}"`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]?.after).toBe('coalesce(var.a, "fallback")');
  });

  it("unwraps only the outer wrapper of a nested function-of-template", () => {
    // the real webserver-cluster shape: `"${file("${path.module}/user-data.sh")}"`
    const sites = findRedundantInterpolations(
      `template = "\${file("\${path.module}/x.sh")}"`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]?.after).toBe(`file("\${path.module}/x.sh")`);
  });

  it("ignores interpolations inside comments", () => {
    expect(
      findRedundantInterpolations(`# was "\${var.x}"\nname = "literal"`),
    ).toEqual([]);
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
});

describe("scanNormalizations", () => {
  it("merges both kinds in line order", () => {
    const hcl = `vars {\n}\nx = "\${var.y}"`;
    const kinds = scanNormalizations(hcl).map((s) => s.kind);
    expect(kinds).toEqual([
      "legacy_block_assignment",
      "redundant_interpolation",
    ]);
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
