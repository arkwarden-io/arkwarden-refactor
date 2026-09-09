import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { runTag, type TagRunners } from "#app/mcp/terraform/tools/tag";
import { parseToolSelection } from "#app/utils/prompt/toolSelection";

// terraform_tag is the one MCP tool that lets an EXTERNAL binary rewrite the
// tree, so what these tests pin is the order of its refusals: licence gate,
// then the allowed-paths policy, both BEFORE the subprocess is spawned. The
// runner is the injected seam — no terratag binary, no child_process mock.

const tempDirs: string[] = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-tag-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(over: Record<string, unknown> = {}): LocalToolContext {
  const cwd = makeTmp();
  writeFileSync(join(cwd, "main.tf"), 'resource "aws_s3_bucket" "a" {}\n');
  mkdirSync(join(cwd, "modules", "net"), { recursive: true });
  writeFileSync(join(cwd, "modules", "net", "vpc.tf"), 'resource "aws_vpc" "v" {}\n');
  return {
    payload: { cwd, toolsEnabled: parseToolSelection("terratag"), ...over },
    toolState: {},
    tmpdir: makeTmp(),
  } as unknown as LocalToolContext;
}

type Call = { cmd: string; args: string[]; cwd: string };

function runners(
  outcome: { status?: number; stderr?: string; missing?: boolean } = {},
  onRun?: (call: Call) => void,
): { runners: TagRunners; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    runners: {
      run: (cmd, args, cwd) => {
        const call = { cmd, args, cwd };
        calls.push(call);
        onRun?.(call);
        return {
          status: outcome.status ?? 0,
          stdout: "",
          stderr: outcome.stderr ?? "",
          missing: outcome.missing ?? false,
        };
      },
    },
  };
}

const TAGS = { Owner: "platform", CostCentre: "1234" };

describe("runTag — gates that fire before any subprocess", () => {
  it("is off until terratag is named in tools_enabled (MPL-2.0 licence gate)", () => {
    const ctx = makeCtx({ toolsEnabled: undefined });
    const { runners: r, calls } = runners();
    const out = runTag(ctx, { tags: TAGS }, r);
    expect(out).toMatchObject({ ok: false, code: "terratag_not_enabled" });
    expect(String((out as { detail: string }).detail)).toMatch(/licence-gated.*Terratag/i);
    expect(calls).toHaveLength(0);
  });

  it("refuses an empty tag set", () => {
    const { runners: r, calls } = runners();
    expect(() => runTag(makeCtx(), { tags: { "": "x" } }, r)).toThrow(/at least one non-empty key/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a dir that escapes the workspace", () => {
    const { runners: r, calls } = runners();
    expect(() => runTag(makeCtx(), { tags: TAGS, dir: "../elsewhere" }, r)).toThrow(
      /must stay inside the workspace/,
    );
    expect(calls).toHaveLength(0);
  });

  it("refuses when any .tf under dir is outside the run's allowed paths", () => {
    // policy narrowed to modules only; the root main.tf would be rewritten too.
    const ctx = makeCtx({ allowedPaths: ["modules/**/*.tf"] });
    const { runners: r, calls } = runners();
    expect(() => runTag(ctx, { tags: TAGS }, r)).toThrow(
      /outside the allowed paths[\s\S]*main\.tf/,
    );
    expect(calls).toHaveLength(0);
  });

  it("runs when dir is narrowed to the allowed subtree", () => {
    const ctx = makeCtx({ allowedPaths: ["modules/**/*.tf"] });
    const { runners: r, calls } = runners();
    const out = runTag(ctx, { tags: TAGS, dir: "modules/net" }, r);
    expect(out).toMatchObject({ ok: true, dir: "modules/net", files_considered: 1 });
    expect(calls).toHaveLength(1);
  });

  it("skips (does not fail) a dir with no Terraform", () => {
    const ctx = makeCtx();
    mkdirSync(join(ctx.payload.cwd as string, "empty"));
    const { runners: r } = runners();
    expect(runTag(ctx, { tags: TAGS, dir: "empty" }, r)).toMatchObject({
      ok: false,
      code: "no_terraform_files",
    });
  });
});

describe("runTag — the terratag invocation", () => {
  it("passes the tag set as JSON, rewrites in place, keeps existing tags by default", () => {
    const ctx = makeCtx();
    const { runners: r, calls } = runners();
    runTag(ctx, { tags: TAGS, filter: "aws_s3_bucket", skip: "^aws_iam_" }, r);
    const call = calls[0];
    expect(call?.cmd).toBe("terratag");
    expect(call?.cwd).toBe(ctx.payload.cwd);
    expect(call?.args).toEqual([
      `-dir=${ctx.payload.cwd}`,
      `-tags=${JSON.stringify(TAGS)}`,
      "-rename=false",
      "-keep-existing-tags=true",
      "-filter=aws_s3_bucket",
      "-skip=^aws_iam_",
    ]);
  });

  it("lets keep_existing=false hand the new value the win", () => {
    const { runners: r, calls } = runners();
    runTag(makeCtx(), { tags: TAGS, keep_existing: false }, r);
    expect(calls[0]?.args).toContain("-keep-existing-tags=false");
  });

  it("reports exactly the files terratag changed, and any file it created", () => {
    const ctx = makeCtx();
    const cwd = ctx.payload.cwd as string;
    const { runners: r } = runners({}, () => {
      // simulate terratag: rewrite one file, leave the other, and (wrongly)
      // leave a twin behind — the tool must surface all three facts.
      writeFileSync(
        join(cwd, "main.tf"),
        'resource "aws_s3_bucket" "a" {\n  tags = local.terratag_added_main\n}\n',
      );
      writeFileSync(join(cwd, "main.terratag.tf"), "locals {}\n");
    });
    const out = runTag(ctx, { tags: TAGS }, r);
    expect(out).toMatchObject({
      ok: true,
      dir: ".",
      files_considered: 2,
      changed_files: ["main.tf"],
      new_files: ["main.terratag.tf"],
    });
  });

  it("degrades to a skip when the binary is absent", () => {
    const { runners: r } = runners({ missing: true });
    expect(runTag(makeCtx(), { tags: TAGS }, r)).toMatchObject({
      ok: false,
      code: "terratag_not_installed",
    });
  });

  it("surfaces a non-zero exit with terratag's own stderr", () => {
    const { runners: r } = runners({ status: 1, stderr: "Error: terraform init required\n" });
    expect(() => runTag(makeCtx(), { tags: TAGS }, r)).toThrow(
      /terratag exited 1:\nError: terraform init required/,
    );
  });
});
