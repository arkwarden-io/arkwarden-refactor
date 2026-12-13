import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Unwrap the ToolResult envelope so tests assert on the raw object a tool returns.
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import { NormalizationCandidatesTool } from "#app/mcp/terraform/tools/normalizationCandidates";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-normalize-"));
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
