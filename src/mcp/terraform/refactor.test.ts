import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Unwrap the ToolResult envelope so tests assert on the raw object a tool
// returns instead of decoding the encoded MCP text content (mirrors
// moduleExtraction.test.ts).
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(
      fn: (params: T) => Promise<R>,
    ): ((params: T) => Promise<R>) => fn,
  };
});

// Stub the terraform fmt/validate subprocesses so the git-backed tool tests stay
// fast and deterministic (no `terraform init` network/provider dependency). The
// structural equivalence logic under test is independent of these — they only
// affect the `validate_passed`/`fmt_clean` fields, which these tests don't assert.
vi.mock("#app/mcp/terraform/scanners", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("#app/mcp/terraform/scanners")>();
  return {
    ...actual,
    scanFmt: () => ({ source: "terraform-fmt", ran: false, concerns: [] }),
    scanValidate: () => ({
      source: "terraform-validate",
      ran: false,
      concerns: [],
    }),
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import {
  attributeAddresses,
  collectModuleProvenance,
  computeEquivalence,
  generateMovedBlocks,
  parseMovedBlocks,
  PROPOSED_UNPROVEN_BANNER,
  PROPOSED_UNPROVEN_LABEL,
  type ResourceRef,
  type SourceFile,
  TerraformEquivalenceCheckTool,
  TerraformGenerateMovedTool,
} from "#app/mcp/terraform/refactor";
import { initToolState } from "#app/toolState";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const ref = (address: string, argNames: string[] = []): ResourceRef => {
  const key = address
    .replace(/^(?:module\.[^.]+\.)+/, "")
    .replace(/\[[^\]]*\]$/, "");
  const [type = "", name = ""] = key.split(".");
  return { address, key, type, name, argNames };
};

// --- parseMovedBlocks ---------------------------------------------------------

describe("parseMovedBlocks", () => {
  it("parses from/to addresses (root → module)", () => {
    const hcl = `
moved {
  from = aws_s3_bucket.logs
  to   = module.storage.aws_s3_bucket.logs
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
    ]);
  });

  it("parses indexed target addresses and multiple blocks", () => {
    const hcl = `
moved { from = aws_instance.a  to = module.ec2.aws_instance.a }
moved {
  from = module.security_group.aws_security_group.sg
  to   = module.web.aws_security_group.this[0]
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([
      { from: "aws_instance.a", to: "module.ec2.aws_instance.a" },
      {
        from: "module.security_group.aws_security_group.sg",
        to: "module.web.aws_security_group.this[0]",
      },
    ]);
  });

  it("skips an incomplete block (missing to) and ignores commented braces", () => {
    const hcl = `
moved {
  from = aws_s3_bucket.logs
  # to is intentionally missing
}
`;
    expect(parseMovedBlocks(hcl)).toEqual([]);
  });
});

// --- generateMovedBlocks ------------------------------------------------------

describe("generateMovedBlocks", () => {
  it("maps each root address into the target module, exhaustively", () => {
    const { hcl, expected_moves } = generateMovedBlocks(
      ["aws_s3_bucket.logs", "aws_s3_bucket_policy.logs"],
      "storage",
    );
    expect(expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
      {
        from: "aws_s3_bucket_policy.logs",
        to: "module.storage.aws_s3_bucket_policy.logs",
      },
    ]);
    expect(hcl).toContain("from = aws_s3_bucket.logs");
    expect(hcl).toContain("to   = module.storage.aws_s3_bucket.logs");
  });

  it("strips an existing module prefix for module→module relocation", () => {
    const { expected_moves } = generateMovedBlocks(
      ["module.old.aws_vpc.main"],
      "network",
    );
    expect(expected_moves).toEqual([
      { from: "module.old.aws_vpc.main", to: "module.network.aws_vpc.main" },
    ]);
  });
});

// --- attributeAddresses -------------------------------------------------------

describe("attributeAddresses", () => {
  it("prefixes module-dir resources with their single caller, leaves root bare", () => {
    const files: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "storage" { source = "./modules/storage" }`,
      },
      {
        path: "modules/storage/main.tf",
        hcl: `resource "aws_s3_bucket" "logs" {}`,
      },
      { path: "vpc.tf", hcl: `resource "aws_vpc" "main" {}` },
    ];
    const { resources, ambiguous } = attributeAddresses(files);
    expect(ambiguous).toEqual([]);
    expect(resources.map((r) => r.address).sort()).toEqual([
      "aws_vpc.main",
      "module.storage.aws_s3_bucket.logs",
    ]);
  });

  it("flags a multi-instantiated module dir as ambiguous (can't attribute one address)", () => {
    const files: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `module "a" { source = "./m" }\nmodule "b" { source = "./m" }`,
      },
      { path: "m/x.tf", hcl: `resource "aws_x" "y" {}` },
    ];
    const { resources, ambiguous } = attributeAddresses(files);
    expect(resources).toEqual([]);
    expect(ambiguous).toEqual(["m:aws_x.y"]);
  });
});

// --- computeEquivalence (the heart of the proof) ------------------------------

describe("computeEquivalence", () => {
  const before = [
    ref("aws_s3_bucket.logs", ["bucket", "tags"]),
    ref("aws_s3_bucket_policy.logs", ["bucket", "policy"]),
    ref("aws_s3_bucket_versioning.logs", ["bucket"]),
  ];
  const afterMoved = [
    ref("module.storage.aws_s3_bucket.logs", ["bucket", "tags"]),
    ref("module.storage.aws_s3_bucket_policy.logs", ["bucket", "policy"]),
    ref("module.storage.aws_s3_bucket_versioning.logs", ["bucket"]),
  ];
  const fullMoves = [
    { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
    {
      from: "aws_s3_bucket_policy.logs",
      to: "module.storage.aws_s3_bucket_policy.logs",
    },
    {
      from: "aws_s3_bucket_versioning.logs",
      to: "module.storage.aws_s3_bucket_versioning.logs",
    },
  ];

  it("proves equivalence when every relocation has a moved block (the happy path)", () => {
    const r = computeEquivalence(before, afterMoved, fullMoves);
    expect(r.equivalent).toBe(true);
    expect(r.resource_set_equivalent).toBe(true);
    expect(r.arg_names_equivalent).toBe(true);
    expect(r.moves_exhaustive).toBe(true);
    expect(r.moves_detected).toBe(3);
    expect(r.uncovered_moves).toEqual([]);
    expect(r.spurious_moved_blocks).toEqual([]);
  });

  it("HARD-FAILS when a single moved block is missing (the #1 risk: silent destroy/recreate)", () => {
    const r = computeEquivalence(before, afterMoved, fullMoves.slice(0, 2));
    expect(r.moves_exhaustive).toBe(false);
    expect(r.equivalent).toBe(false);
    expect(r.uncovered_moves).toEqual([
      {
        from: "aws_s3_bucket_versioning.logs",
        to: "module.storage.aws_s3_bucket_versioning.logs",
      },
    ]);
    expect(r.reasons.join(" ")).toMatch(/DESTROY and RECREATE/);
  });

  it("flags a moved block whose `to` points at the wrong address as both uncovered and spurious", () => {
    const wrong = [
      fullMoves[0]!,
      fullMoves[1]!,
      {
        from: "aws_s3_bucket_versioning.logs",
        to: "module.WRONG.aws_s3_bucket_versioning.logs",
      },
    ];
    const r = computeEquivalence(before, afterMoved, wrong);
    expect(r.moves_exhaustive).toBe(false);
    expect(r.uncovered_moves[0]?.to).toBe(
      "module.storage.aws_s3_bucket_versioning.logs",
    );
    expect(r.spurious_moved_blocks[0]?.to).toBe(
      "module.WRONG.aws_s3_bucket_versioning.logs",
    );
    expect(r.equivalent).toBe(false);
  });

  it("rejects a refactor that GAINED a resource (b.4 'adopting a module adds a KMS key' is NOT equivalence)", () => {
    const afterPlusKms = [
      ...afterMoved,
      ref("module.storage.aws_kms_key.this", ["description"]),
    ];
    const r = computeEquivalence(before, afterPlusKms, fullMoves);
    expect(r.resource_set_equivalent).toBe(false);
    expect(r.resource_set_diff.added).toEqual(["aws_kms_key.this"]);
    expect(r.equivalent).toBe(false);
  });

  it("rejects a refactor that LOST a resource (finding-laundering by deletion)", () => {
    const r = computeEquivalence(
      before,
      afterMoved.slice(0, 2),
      fullMoves.slice(0, 2),
    );
    expect(r.resource_set_equivalent).toBe(false);
    expect(r.resource_set_diff.removed).toEqual([
      "aws_s3_bucket_versioning.logs",
    ]);
    expect(r.equivalent).toBe(false);
  });

  it("catches per-resource argument drift", () => {
    const afterArgDrift = [
      ref("module.storage.aws_s3_bucket.logs", ["bucket"]), // dropped `tags`
      ref("module.storage.aws_s3_bucket_policy.logs", ["bucket", "policy"]),
      ref("module.storage.aws_s3_bucket_versioning.logs", ["bucket"]),
    ];
    const r = computeEquivalence(before, afterArgDrift, fullMoves);
    expect(r.arg_names_equivalent).toBe(false);
    expect(r.arg_diffs).toContainEqual({
      resource: "aws_s3_bucket.logs",
      added: [],
      removed: ["tags"],
    });
    expect(r.equivalent).toBe(false);
  });

  it("an in-place change with no relocation is vacuously equivalent (no moves, no drift)", () => {
    const r = computeEquivalence(before, before, []);
    expect(r.moves_detected).toBe(0);
    expect(r.moves_exhaustive).toBe(true);
    expect(r.equivalent).toBe(true);
  });

  it("reports ambiguous attribution as incomplete (never a false equivalence claim)", () => {
    const r = computeEquivalence(before, afterMoved, fullMoves, ["m:aws_x.y"]);
    expect(r.equivalent).toBe(false);
    expect(r.ambiguous).toEqual(["m:aws_x.y"]);
  });
});

// --- module provenance (C3) ---------------------------------------------------

describe("collectModuleProvenance", () => {
  it("records external modules with their pin status and skips local modules", () => {
    const files: SourceFile[] = [
      {
        path: "main.tf",
        hcl: `
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.1.2"
}
module "unpinned" {
  source = "terraform-aws-modules/s3-bucket/aws"
}
module "house" {
  source = "./modules/logging"
}
module "gitmod" {
  source = "git::https://github.com/org/mod.git?ref=abc123"
}
`,
      },
    ];
    const prov = collectModuleProvenance(files);
    expect(prov).toEqual([
      {
        name: "vpc",
        source: "terraform-aws-modules/vpc/aws",
        version: "5.1.2",
        kind: "registry",
        pinned: true,
      },
      {
        name: "unpinned",
        source: "terraform-aws-modules/s3-bucket/aws",
        version: null,
        kind: "registry",
        pinned: false,
      },
      {
        name: "gitmod",
        source: "git::https://github.com/org/mod.git?ref=abc123",
        version: "abc123",
        kind: "git",
        pinned: true,
      },
    ]);
  });
});

describe("proposed — unproven primitive (C4)", () => {
  it("exposes a stable label and an unmissable, honest banner", () => {
    expect(PROPOSED_UNPROVEN_LABEL).toBe("proposed-unproven");
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/\[!CAUTION\]/);
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/proposed — unproven/);
    expect(PROPOSED_UNPROVEN_BANNER).toMatch(/review the plan yourself/i);
  });
});

// --- tool integration (git-backed before-tree) -------------------------------

function git(cwd: string, args: string): void {
  try {
    // stderr captured, not discarded: these fixtures are the second of the two
    // blockers parking the Stryker job (see .github/workflows/mutation.yml) —
    // `git add -A` fails inside its sandbox and `stdio: "ignore"` meant the only
    // evidence was "Command failed", with git's own reason thrown away. Whoever
    // picks that up when Stryker supports TS 7 should get the cause, not a
    // debugging session.
    execSync(`git ${args}`, { cwd, stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string }).stderr;
    const detail = stderr ? `: ${String(stderr).trim()}` : "";
    throw new Error(`git ${args} failed in ${cwd}${detail}`);
  }
}

function makeRepo(beforeFiles: Record<string, string>): {
  dir: string;
  baseSha: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-refactor-"));
  tempDirs.push(dir);
  git(dir, "init -q");
  git(dir, "config user.email t@t.t");
  git(dir, "config user.name t");
  git(dir, "config commit.gpgsign false");
  for (const [rel, content] of Object.entries(beforeFiles)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(dir, "add -A");
  git(dir, "commit -q -m before");
  const baseSha = execSync("git rev-parse HEAD", {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  return { dir, baseSha };
}

function writeFiles(dir: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    if (content === null) {
      rmSync(abs, { force: true });
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function localCtx(dir: string, baseSha: string): LocalToolContext {
  return {
    payload: { cwd: dir },
    toolState: {
      ...initToolState({ progressComment: undefined }),
      initialHead: { kind: "detached", sha: baseSha },
    },
    tmpdir: dir,
  } as unknown as LocalToolContext;
}

type ToolFn = (
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

describe("terraform_equivalence_check (tool, git-backed)", () => {
  it("records the verdict and blocks when a moved block is missing (terraform-independent)", async () => {
    // before: three S3 resources at root.
    const beforeMain = `resource "aws_s3_bucket" "logs" {}
resource "aws_s3_bucket_policy" "logs" {}
resource "aws_s3_bucket_versioning" "logs" {}
`;
    const { dir, baseSha } = makeRepo({ "main.tf": beforeMain });
    // after: all three moved into module.storage, but only TWO moved blocks.
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
moved { from = aws_s3_bucket_policy.logs  to = module.storage.aws_s3_bucket_policy.logs }
`,
      "modules/storage/main.tf": beforeMain,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    expect(out.moves_exhaustive).toBe(false);
    expect(out.equivalent).toBe(false);
    expect(out.uncovered_moves).toEqual([
      {
        from: "aws_s3_bucket_versioning.logs",
        to: "module.storage.aws_s3_bucket_versioning.logs",
      },
    ]);
    // the verdict is recorded for the push-time guardrail.
    expect(ctx.toolState.scanSession?.refactorEquivalence?.equivalent).toBe(
      false,
    );
    expect(
      ctx.toolState.scanSession?.refactorEquivalence?.uncovered_moves,
    ).toHaveLength(1);
  });

  it("detects a complete relocation as structurally equivalent (resource set + moves)", async () => {
    const beforeMain = `resource "aws_s3_bucket" "logs" {}
resource "aws_s3_bucket_policy" "logs" {}
`;
    const { dir, baseSha } = makeRepo({ "main.tf": beforeMain });
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
moved { from = aws_s3_bucket_policy.logs  to = module.storage.aws_s3_bucket_policy.logs }
`,
      "modules/storage/main.tf": beforeMain,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    // structural invariants hold regardless of whether terraform is installed.
    expect(out.resource_set_equivalent).toBe(true);
    expect(out.arg_names_equivalent).toBe(true);
    expect(out.moves_exhaustive).toBe(true);
    expect(out.moves_detected).toBe(2);
    expect(ctx.toolState.scanSession?.refactorEquivalence).toBeDefined();
  });

  it("degrades to a no_baseline skip when the run-start commit is unknown", async () => {
    const { dir } = makeRepo({
      "main.tf": `resource "aws_s3_bucket" "logs" {}`,
    });
    const ctx = {
      payload: { cwd: dir },
      toolState: initToolState({ progressComment: undefined }),
      tmpdir: dir,
    } as unknown as LocalToolContext;
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});
    expect(out.ok).toBe(false);
    expect(out.code).toBe("no_baseline");
  });
});

describe("terraform_equivalence_check (combined Remediate+Refactor baseline)", () => {
  it("measures the refactor against the COMMITTED fix, not the run-start commit", async () => {
    // run-start: a single bucket with no encryption.
    const before = `resource "aws_s3_bucket" "logs" {\n  bucket = "x"\n}\n`;
    const { dir, baseSha } = makeRepo({ "main.tf": before });
    // phase 1 — the remediation fix ADDS a resource (encryption), then COMMITS.
    // This committed state is the refactor's baseline; the fix is NOT the
    // refactor's concern.
    const fixed = `resource "aws_s3_bucket" "logs" {\n  bucket = "x"\n}\nresource "aws_s3_bucket_server_side_encryption_configuration" "logs" {\n  bucket = aws_s3_bucket.logs.id\n}\n`;
    writeFiles(dir, { "main.tf": fixed });
    git(dir, "add -A");
    git(dir, "commit -q -m fix");
    // phase 2 — refactor the (fixed) resources into a module, left UNCOMMITTED.
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
moved { from = aws_s3_bucket_server_side_encryption_configuration.logs  to = module.storage.aws_s3_bucket_server_side_encryption_configuration.logs }
`,
      "modules/storage/main.tf": fixed,
    });
    const ctx = localCtx(dir, baseSha);
    ctx.toolState.selectedMode = "RemediateAndRefactor";
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    // Because the baseline is the committed fix, the fix's extra resource is part
    // of `before` — so the refactor is a clean relocation (set + arg names
    // preserved, moves exhaustive). If the baseline had wrongly been the run-start
    // commit, the encryption resource would read as ADDED and this would be false.
    expect(out.resource_set_equivalent).toBe(true);
    expect(out.arg_names_equivalent).toBe(true);
    expect(out.moves_exhaustive).toBe(true);
    expect(out.moves_detected).toBe(2);
  });

  it("refuses a vacuous pass when the refactor edits are not left uncommitted", async () => {
    // committed fix == HEAD, working tree clean: there is nothing to prove yet.
    const { dir, baseSha } = makeRepo({
      "main.tf": `resource "aws_s3_bucket" "logs" {}\n`,
    });
    const ctx = localCtx(dir, baseSha);
    ctx.toolState.selectedMode = "RemediateAndRefactor";
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});
    expect(out.ok).toBe(false);
    expect(out.code).toBe("refactor_uncommitted_required");
  });
});

describe("terraform_generate_moved (tool)", () => {
  it("returns the exhaustive mapping and ready-to-paste HCL", async () => {
    const ctx = {
      payload: {},
      toolState: initToolState({ progressComment: undefined }),
      tmpdir: ".",
    } as unknown as LocalToolContext;
    const fn = TerraformGenerateMovedTool(ctx).execute as unknown as ToolFn;
    const out = await fn({
      resources: ["aws_s3_bucket.logs"],
      to_module: "storage",
    });
    expect(out.ok).toBe(true);
    expect(out.count).toBe(1);
    expect(out.expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" },
    ]);
  });
});
