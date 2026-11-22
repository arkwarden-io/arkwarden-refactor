import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { runTag, type TagRunners } from "#app/mcp/terraform/tools/tag";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";
import { parseToolSelection } from "#app/utils/prompt/toolSelection";

const sandbox = vi.hoisted(() => ({
  route: "host" as "sandbox" | "host" | "refused",
  calls: [] as { cmd: string; args: string[]; cwd: string }[],
}));

vi.mock("#app/mcp/terraform/treeTools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/treeTools")>();
  return {
    ...actual,
    treeToolRoute: () => sandbox.route,
    runTreeToolSandboxedSync: (cmd: string, args: string[], cwd: string) => {
      sandbox.calls.push({ cmd, args, cwd });
      return { status: 0, stdout: "", stderr: "", missing: false };
    },
  };
});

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
  sandbox.route = "host";
  sandbox.calls.length = 0;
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

  it("does not run terratag on an untrusted tree", () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    try {
      const { runners: r, calls } = runners();
      expect(runTag(makeCtx(), { tags: TAGS }, r)).toMatchObject({
        ok: false,
        code: "tree_untrusted",
      });
      expect(calls).toHaveLength(0);
    } finally {
      resetTreeTrust();
    }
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
    const real = realpathSync(ctx.payload.cwd as string);
    expect(call?.cwd).toBe(real);
    expect(call?.args).toEqual([
      `-dir=${real}`,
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
      // terratag's own selection: `<dir>/*.tf`, not a recursive walk —
      // modules/net is not a module call recorded by init, so it is not touched.
      files_considered: 1,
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

// terratag picks its files itself — `<dir>/*.tf` plus every module directory in
// `.terraform/modules/modules.json`, symlinks resolved — so the pre-check has to
// see the same set, or it validates files that are never written and misses
// the ones that are.
describe("runTag — the files terratag will really write", () => {
  const modulesJson = (cwd: string, dirs: string[]) => {
    mkdirSync(join(cwd, ".terraform", "modules"), { recursive: true });
    const modules = dirs.map((Dir, i) => ({ Key: `m${i}`, Source: "", Dir }));
    writeFileSync(
      join(cwd, ".terraform", "modules", "modules.json"),
      JSON.stringify({ Modules: [{ Key: "", Source: "", Dir: "." }, ...modules] }),
    );
  };

  it("checks a module directory recorded by init against allowed_paths", () => {
    const ctx = makeCtx({ allowedPaths: ["main.tf"] });
    modulesJson(ctx.payload.cwd as string, ["modules/net"]);
    const { runners: r, calls } = runners();
    expect(() => runTag(ctx, { tags: TAGS }, r)).toThrow(/outside the allowed paths[\s\S]*vpc\.tf/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a recorded module directory outside the workspace", () => {
    const ctx = makeCtx();
    const cwd = ctx.payload.cwd as string;
    const shared = makeTmp();
    writeFileSync(join(shared, "s.tf"), 'resource "aws_sqs_queue" "q" {}\n');
    modulesJson(cwd, [relative(cwd, shared)]);
    const { runners: r, calls } = runners();
    expect(() => runTag(ctx, { tags: TAGS }, r)).toThrow(/outside the workspace[\s\S]*s\.tf/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a downloaded module under .terraform/", () => {
    const ctx = makeCtx();
    const cwd = ctx.payload.cwd as string;
    mkdirSync(join(cwd, ".terraform", "modules", "vpc"), { recursive: true });
    writeFileSync(
      join(cwd, ".terraform", "modules", "vpc", "main.tf"),
      'resource "aws_vpc" "v" {}\n',
    );
    modulesJson(cwd, [".terraform/modules/vpc"]);
    const { runners: r, calls } = runners();
    expect(() => runTag(ctx, { tags: TAGS }, r)).toThrow(/inside\s+\.terraform/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a dir that is a symlink out of the workspace", () => {
    const ctx = makeCtx();
    const outside = makeTmp();
    writeFileSync(join(outside, "x.tf"), 'resource "aws_sqs_queue" "q" {}\n');
    // a junction on Windows (no privilege needed); a plain dir symlink elsewhere.
    symlinkSync(outside, join(ctx.payload.cwd as string, "linked"), "junction");
    const { runners: r, calls } = runners();
    expect(() => runTag(ctx, { tags: TAGS, dir: "linked" }, r)).toThrow(
      /must stay inside the workspace/,
    );
    expect(calls).toHaveLength(0);
  });

  it.skipIf(!canSymlinkFiles())("refuses a .tf that is a symlink out of the workspace", () => {
    const ctx = makeCtx();
    const outside = makeTmp();
    writeFileSync(join(outside, "x.tf"), 'resource "aws_sqs_queue" "q" {}\n');
    symlinkSync(join(outside, "x.tf"), join(ctx.payload.cwd as string, "x.tf"));
    const { runners: r, calls } = runners();
    expect(() => runTag(ctx, { tags: TAGS }, r)).toThrow(/outside the workspace[\s\S]*x\.tf/);
    expect(calls).toHaveLength(0);
  });
});

describe("runTag — after terratag exits", () => {
  it("removes the .bak terratag leaves beside every file it rewrote, and only those", () => {
    const ctx = makeCtx();
    const cwd = ctx.payload.cwd as string;
    writeFileSync(join(cwd, "other.tf"), "locals {}\n");
    writeFileSync(join(cwd, "other.tf.bak"), "committed by the repo\n");
    const { runners: r } = runners({}, () => {
      // what terratag does even with -rename=false: rename, then write afresh.
      renameSync(join(cwd, "main.tf"), join(cwd, "main.tf.bak"));
      writeFileSync(join(cwd, "main.tf"), 'resource "aws_s3_bucket" "a" {\n  tags = {}\n}\n');
    });
    expect(runTag(ctx, { tags: TAGS }, r)).toMatchObject({ ok: true, changed_files: ["main.tf"] });
    expect(existsSync(join(cwd, "main.tf.bak"))).toBe(false);
    expect(existsSync(join(cwd, "other.tf.bak"))).toBe(true);
  });

  it("fails a run where terratag logged a per-file error but exited 0", () => {
    // terratag's per-file handler logs and carries on; the process still exits 0.
    const ctx = makeCtx();
    const main = join(ctx.payload.cwd as string, "main.tf");
    const { runners: r } = runners({
      stderr:
        "2026/09/26 10:00:00 [INFO] Processing file main.tf\n" +
        `2026/09/26 10:00:00 [ERROR] failed to process ${main} due to an error\n` +
        "unsupported block\n",
    });
    expect(() => runTag(ctx, { tags: TAGS }, r)).toThrow(
      /terratag failed on 1 file[\s\S]*main\.tf/,
    );
  });
});

function canSymlinkFiles(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-tag-probe-"));
  try {
    writeFileSync(join(dir, "a"), "");
    symlinkSync(join(dir, "a"), join(dir, "b"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("runTag — where terratag runs", () => {
  it("starts it in the sandbox, which has no route out, where one can be given", () => {
    sandbox.route = "sandbox";
    const ctx = makeCtx();
    expect(runTag(ctx, { tags: TAGS })).toMatchObject({ ok: true });
    expect(sandbox.calls).toHaveLength(1);
    expect(sandbox.calls[0]).toMatchObject({ cmd: "terratag", cwd: ctx.payload.cwd });
  });

  it("does not start it at all where CI has no sandbox and an agent can write the tree", () => {
    sandbox.route = "refused";
    const out = runTag(makeCtx(), { tags: TAGS });
    expect(out).toMatchObject({ ok: false, code: "sandbox_unavailable" });
    expect(String((out as { detail: string }).detail)).toMatch(/not run: `terratag`/);
    expect(sandbox.calls).toHaveLength(0);
  });
});
