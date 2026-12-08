import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});

// Stub the terraform fmt/validate subprocesses so the git-backed tool tests stay
// fast and deterministic (no `terraform init` network/provider dependency). The
// structural equivalence logic under test is independent of these — they only
// affect the `validate_passed`/`fmt_clean` fields, which these tests don't
// assert — except the ones that set `validateStub`.
const validateStub = vi.hoisted(() => ({
  outcome: null as unknown,
  shallow: [] as string[],
  // what a real validate leaves in the checkout: its init output
  writes: null as ((cwd: string) => void) | null,
  // what validate says at the run-start commit, in the throwaway worktree the
  // tool validates it in; clean unless a test says otherwise
  baseline: null as unknown,
  baselineCalls: 0,
}));
vi.mock("#app/mcp/terraform/scanners", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/scanners")>();
  return {
    ...actual,
    scanFmt: async () => ({ source: "terraform-fmt", ran: false, concerns: [] }),
    initFailedRoots: () => validateStub.shallow,
    initFailures: () => validateStub.shallow.map((root) => ({ root, error: "Error: init failed" })),
    scanValidate: async (cwd: string) => {
      if (cwd.includes("iw-baseline-")) {
        validateStub.baselineCalls++;
        return validateStub.baseline ?? { source: "terraform-validate", ran: true, concerns: [] };
      }
      validateStub.writes?.(cwd);
      return (
        validateStub.outcome ?? {
          source: "terraform-validate",
          ran: false,
          concerns: [],
        }
      );
    },
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import { refactorProofForTree } from "#app/mcp/terraform/proofBinding";
import { readWorkingTree, workingTreeFingerprint } from "#app/mcp/terraform/refactor/workspace";
import { TerraformEquivalenceCheckTool } from "#app/mcp/terraform/tools/equivalenceCheck";
import { TerraformGenerateMovedTool } from "#app/mcp/terraform/tools/generateMoved";
import { isUnfingerprintable, proofTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";
import { buildConcern } from "#app/mcp/terraform/types";
import { initToolState } from "#app/toolState";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  validateStub.outcome = null;
  validateStub.shallow = [];
  validateStub.writes = null;
  validateStub.baseline = null;
  validateStub.baselineCalls = 0;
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
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-refactor-"));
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

type ToolFn = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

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
        // the repo's single root — an uncovered move is only actionable if you
        // know WHICH configuration it is uncovered in.
        root: ".",
        from: "aws_s3_bucket_versioning.logs",
        to: "module.storage.aws_s3_bucket_versioning.logs",
      },
    ]);
    // the verdict is recorded for the push-time guardrail.
    expect(ctx.toolState.scanSession?.refactorEquivalence?.equivalent).toBe(false);
    expect(ctx.toolState.scanSession?.refactorEquivalence?.uncovered_moves).toHaveLength(1);
  });

  it("binds the recorded proof to the tree it compared", async () => {
    const { dir, baseSha } = makeRepo({ "main.tf": 'resource "aws_s3_bucket" "logs" {}\n' });
    writeFiles(dir, { "main.tf": 'resource "aws_s3_bucket" "logs" {\n}\n' });
    const ctx = localCtx(dir, baseSha);
    await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});
    const session = ctx.toolState.scanSession ?? {};
    const proof = session.refactorEquivalence;
    expect(proof?.tree_fingerprint).toBe(proofTreeFingerprint(dir));
    // an edit after the proof, even to a lock file, takes the proof out of use
    expect(refactorProofForTree(session, dir)).toBe(proof);
    writeFiles(dir, { ".terraform.lock.hcl": "# changed after the proof\n" });
    expect(refactorProofForTree(session, dir)?.verdict).toBe("unverifiable");
  });

  it("binds no proof to a tree that was edited while the check was running", async () => {
    // a parallel tool call or a subagent edits the tree during validate: a fingerprint taken
    // only at the end would name the edited tree, which the comparison never read
    const { dir, baseSha } = makeRepo({ "main.tf": 'resource "aws_s3_bucket" "logs" {}\n' });
    writeFiles(dir, { "main.tf": 'resource "aws_s3_bucket" "logs" {\n}\n' });
    validateStub.writes = (cwd) =>
      writeFiles(cwd, {
        "main.tf": 'resource "aws_s3_bucket" "logs" {\n  force_destroy = true\n}\n',
      });
    const ctx = localCtx(dir, baseSha);
    await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});
    const session = ctx.toolState.scanSession ?? {};
    expect(isUnfingerprintable(session.refactorEquivalence?.tree_fingerprint)).toBe(true);
    expect(refactorProofForTree(session, dir)?.verdict).toBe("unverifiable");
  });

  it("names the validate errors when validate fails, not only that it did", async () => {
    // the live failure: a module call written `./modules/s3` from env/dev. The
    // proof said "did not pass" and nothing else, and the editor spent four
    // attempts blaming the equivalence check instead of its own source path.
    validateStub.outcome = {
      source: "terraform-validate",
      ran: true,
      concerns: [
        buildConcern({
          source: "terraform-validate",
          rule: "Unreadable module directory",
          file: "env/dev/main.tf",
          line: 9,
          severity: "high",
          category: "correctness",
          evidence: 'module "data" has source "./modules/s3", which resolves to env/dev/modules/s3',
          remediation_hint: null,
        }),
      ],
    };
    const { dir, baseSha } = makeRepo({ "main.tf": 'resource "aws_s3_bucket" "logs" {}\n' });
    const ctx = localCtx(dir, baseSha);
    const out = await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});

    expect(out.validate_passed).toBe(false);
    expect(out.equivalent).toBe(false);
    expect(out.reasons).toContainEqual(
      "`terraform validate` did not pass\n- env/dev/main.tf:9: " +
        'module "data" has source "./modules/s3", which resolves to env/dev/modules/s3',
    );
  });

  it("removes the init output its validate left, and only that", async () => {
    // left behind, init output makes push_branch refuse the tree — live runs
    // spent turns deleting it by hand
    const { dir, baseSha } = makeRepo({
      "main.tf": 'resource "aws_s3_bucket" "logs" {}\n',
      "env/.terraform.lock.hcl": "# committed\n",
    });
    writeFiles(dir, { "stray/.terraform/keep": "already here" });
    validateStub.writes = (cwd) =>
      writeFiles(cwd, {
        ".terraform/modules/modules.json": "{}",
        ".terraform.lock.hcl": "# written by init\n",
        "env/.terraform.lock.hcl": "# committed\n# plus the runner platform hash\n",
      });
    await (TerraformEquivalenceCheckTool(localCtx(dir, baseSha)).execute as unknown as ToolFn)({});

    expect(existsSync(join(dir, ".terraform"))).toBe(false);
    expect(existsSync(join(dir, ".terraform.lock.hcl"))).toBe(false);
    // restored from git, so in the checkout's line endings
    expect(readFileSync(join(dir, "env/.terraform.lock.hcl"), "utf8").trimEnd()).toBe(
      "# committed",
    );
    expect(existsSync(join(dir, "stray/.terraform/keep"))).toBe(true);
  });

  it("does not count validate as passed in a root whose init failed", async () => {
    // init failed → validate says only "Module not installed", dropped as noise,
    // so a clean result checked nothing: the proof is incomplete, not proven
    validateStub.outcome = { source: "terraform-validate", ran: true, concerns: [] };
    validateStub.shallow = ["."];
    const beforeMain = 'resource "aws_s3_bucket" "logs" {}\n';
    const { dir, baseSha } = makeRepo({ "main.tf": beforeMain });
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
`,
      "modules/storage/main.tf": beforeMain,
    });
    const ctx = localCtx(dir, baseSha);
    const out = await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});

    expect(out.validate_passed).toBe(false);
    expect(out.equivalent).toBe(false);
    expect(ctx.toolState.scanSession?.refactorEquivalence?.verdict).toBe("unverifiable");
    expect(out.reasons).toContainEqual(
      expect.stringContaining("`terraform init` did not complete in ."),
    );
    // and init's own error travels with it, rather than being cleared first
    expect(out.reasons).toContainEqual(expect.stringContaining("Error: init failed"));
  });

  it("refuses a relocation whose old address is still referenced", async () => {
    validateStub.outcome = { source: "terraform-validate", ran: true, concerns: [] };
    const bucket = 'resource "aws_s3_bucket" "logs" {}\n';
    const { dir, baseSha } = makeRepo({
      "main.tf": `${bucket}output "arn" { value = aws_s3_bucket.logs.arn }\n`,
    });
    writeFiles(dir, {
      "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
output "arn" { value = aws_s3_bucket.logs.arn }
`,
      "modules/storage/main.tf": bucket,
    });
    const ctx = localCtx(dir, baseSha);
    const out = await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});

    expect(out.resource_set_equivalent).toBe(true);
    expect(out.equivalent).toBe(false);
    expect(out.stale_references).toEqual([
      { file: "main.tf", line: 3, address: "aws_s3_bucket.logs" },
    ]);
    expect(ctx.toolState.scanSession?.refactorEquivalence?.verdict).toBe("declined");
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

  it("BLOCKS a consolidation that swapped two environments' inputs", async () => {
    // The consolidation failure mode nothing else here can see: identical resource set,
    // identical argument names, complete `moved {}` blocks, and — since each
    // root still declares exactly one bucket — a clean plan too. The apply
    // destroys prod.
    const { dir, baseSha } = makeRepo({
      "env/dev/main.tf": `resource "aws_s3_bucket" "logs" { bucket = "acme-dev-logs" }\n`,
      "env/prod/main.tf": `resource "aws_s3_bucket" "logs" { bucket = "acme-prod-logs" }\n`,
    });
    const call = (bucket: string) => `module "logging" {
  source = "../../modules/logging"
  bucket = "${bucket}"
}
moved { from = aws_s3_bucket.logs  to = module.logging.aws_s3_bucket.logs }
`;
    writeFiles(dir, {
      "env/dev/main.tf": call("acme-prod-logs"),
      "env/prod/main.tf": call("acme-dev-logs"),
      "modules/logging/main.tf": `variable "bucket" { type = string }
resource "aws_s3_bucket" "logs" { bucket = var.bucket }
`,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    // every keys-free invariant passes...
    expect(out.resource_set_equivalent).toBe(true);
    expect(out.arg_names_equivalent).toBe(true);
    expect(out.moves_exhaustive).toBe(true);
    // ...and the value check is what refuses it.
    expect(out.values_preserved).toBe(false);
    expect(out.equivalent).toBe(false);
    expect(out.value_mismatches).toHaveLength(2);
    // established, not merely unsettled: both values were read as text.
    expect(ctx.toolState.scanSession?.refactorEquivalence?.verdict).toBe("declined");
    expect((out.reasons as string[]).some((r) => r.includes("the value CHANGED"))).toBe(true);
  });

  it("proves the same consolidation once each root gets its OWN value back", async () => {
    const { dir, baseSha } = makeRepo({
      "env/dev/main.tf": `resource "aws_s3_bucket" "logs" { bucket = "acme-dev-logs" }\n`,
      "env/prod/main.tf": `resource "aws_s3_bucket" "logs" { bucket = "acme-prod-logs" }\n`,
    });
    const call = (bucket: string) => `module "logging" {
  source = "../../modules/logging"
  bucket = "${bucket}"
}
moved { from = aws_s3_bucket.logs  to = module.logging.aws_s3_bucket.logs }
`;
    writeFiles(dir, {
      "env/dev/main.tf": call("acme-dev-logs"),
      "env/prod/main.tf": call("acme-prod-logs"),
      "modules/logging/main.tf": `variable "bucket" { type = string }
resource "aws_s3_bucket" "logs" { bucket = var.bucket }
`,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.values_preserved).toBe(true);
    expect(out.value_mismatches).toEqual([]);
    // ONE module, TWO roots, one proof — the whole point of the shared-module
    // reading of consolidation.
    expect(ctx.toolState.scanSession?.refactorEquivalence?.values_verified).toBe(2);
  });

  it("proves a b.1 relocation into an org-repo git module from what init fetched", async () => {
    const gitSource = "git::https://github.com/acme/terraform-modules.git//s3?ref=abc123";
    const moduleContent = `resource "aws_s3_bucket" "logs" {}
resource "aws_s3_bucket_policy" "logs" {}
`;
    const { dir, baseSha } = makeRepo({ "main.tf": moduleContent });
    // after: the cluster replaced by the git-sourced call, moved blocks written
    // against the MODULE's real leaf names, and the fetched content on disk
    // exactly as `terraform init` leaves it.
    writeFiles(dir, {
      "main.tf": `module "s3" { source = "${gitSource}" }
moved { from = aws_s3_bucket.logs  to = module.s3.aws_s3_bucket.logs }
moved { from = aws_s3_bucket_policy.logs  to = module.s3.aws_s3_bucket_policy.logs }
`,
      ".terraform/modules/modules.json": JSON.stringify({
        Modules: [
          { Key: "", Source: "", Dir: "." },
          { Key: "s3", Source: gitSource, Dir: ".terraform/modules/s3/s3" },
        ],
      }),
      ".terraform/modules/s3/s3/main.tf": moduleContent,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    expect(out.resource_set_equivalent).toBe(true);
    expect(out.arg_names_equivalent).toBe(true);
    expect(out.moves_exhaustive).toBe(true);
    expect(out.moves_detected).toBe(2);
    // the fetched dir is expected to be uncalled in the before tree — it must
    // not be reported as an excluded module of the customer's own repo.
    expect(out.uninstantiated_modules).toEqual([]);
  });

  it("declines the same b.1 relocation when nothing was fetched (init failed / no access)", async () => {
    const gitSource = "git::https://github.com/acme/terraform-modules.git//s3?ref=abc123";
    const { dir, baseSha } = makeRepo({ "main.tf": `resource "aws_s3_bucket" "logs" {}\n` });
    writeFiles(dir, {
      "main.tf": `module "s3" { source = "${gitSource}" }
moved { from = aws_s3_bucket.logs  to = module.s3.aws_s3_bucket.logs }
`,
    });
    const ctx = localCtx(dir, baseSha);
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});

    expect(out.ok).toBe(true);
    // no fetched content → the module is invisible → the cluster reads as
    // removed and the proof declines. Fail-safe, exactly the old behaviour.
    expect(out.resource_set_equivalent).toBe(false);
    expect(out.equivalent).toBe(false);
  });

  describe("plan-pair corroboration (the layer above the keys-free floor)", () => {
    // a complete, statically-proven relocation — the floor says `equivalent`.
    const provenRelocation = () => {
      const beforeMain = `resource "aws_s3_bucket" "logs" {}\n`;
      const { dir, baseSha } = makeRepo({ "main.tf": beforeMain });
      writeFiles(dir, {
        "main.tf": `module "storage" { source = "./modules/storage" }
moved { from = aws_s3_bucket.logs  to = module.storage.aws_s3_bucket.logs }
`,
        "modules/storage/main.tf": beforeMain,
      });
      return { dir, baseSha };
    };

    const emptyPairs = {
      moves: [],
      ambiguous: [],
      unmatchedCreates: [],
      unmatchedDeletes: [],
    };

    it("DECLINES when a real plan of the same tree shows a create the static read missed", async () => {
      const { dir, baseSha } = provenRelocation();
      const ctx = localCtx(dir, baseSha);
      // the plan saw this exact tree, and it says a resource is being created —
      // the static reading cannot see that, which is the whole point of layering.
      ctx.toolState.scanSession = {
        lastPlanPairs: {
          fingerprint: workingTreeFingerprint(readWorkingTree(dir)),
          pairs: { ...emptyPairs, unmatchedCreates: ["aws_s3_bucket.extra"] },
        },
      };
      const out = await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});

      expect(out.plan_corroborated).toBe(true);
      expect(out.equivalent).toBe(false);
      expect(ctx.toolState.scanSession?.refactorEquivalence?.verdict).toBe("declined");
      expect(ctx.toolState.scanSession?.refactorEquivalence?.plan_corroborated).toBe(true);
    });

    it("IGNORES a pairing whose tree fingerprint no longer matches", async () => {
      const { dir, baseSha } = provenRelocation();
      const ctx = localCtx(dir, baseSha);
      // the agent edited after planning: this pairing describes code that is no
      // longer there, and folding it in would decline a refactor on evidence
      // about a different tree.
      ctx.toolState.scanSession = {
        lastPlanPairs: {
          fingerprint: "stale-tree-digest",
          pairs: { ...emptyPairs, unmatchedCreates: ["aws_s3_bucket.extra"] },
        },
      };
      const out = await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});

      expect(out.plan_corroborated).toBe(false);
      // the static floor stands on its own — the relocation is still proven.
      expect(out.resource_set_equivalent).toBe(true);
      expect(out.moves_exhaustive).toBe(true);
    });

    it("reports plan_corroborated: false when no plan ran at all", async () => {
      const { dir, baseSha } = provenRelocation();
      const out = await (
        TerraformEquivalenceCheckTool(localCtx(dir, baseSha)).execute as unknown as ToolFn
      )({});
      expect(out.plan_corroborated).toBe(false);
      expect(out.moves_exhaustive).toBe(true);
    });
  });

  const quotedType = (line: number) =>
    buildConcern({
      source: "terraform-validate",
      rule: "Invalid quoted type constraints",
      file: "consts.tf",
      line,
      severity: "high",
      category: "correctness",
      evidence: 'Remove the quotes around "string".',
      remediation_hint: null,
    });

  it("calls errors the run-start commit already had a stop, not a defect of the change", async () => {
    // terragoat: Terraform 0.11 quoted types in a file the refactor never
    // touched. Declining for them sent the editor re-proving until the run's
    // token budget was gone.
    validateStub.outcome = { source: "terraform-validate", ran: true, concerns: [quotedType(12)] };
    validateStub.baseline = { source: "terraform-validate", ran: true, concerns: [quotedType(11)] };
    const { dir, baseSha } = makeRepo({
      "consts.tf": 'variable "x" { type = "string" }\n',
      "main.tf": `resource "aws_s3_bucket" "logs" {\n  bucket = "\${var.x}"\n}\n`,
    });
    writeFiles(dir, { "main.tf": 'resource "aws_s3_bucket" "logs" {\n  bucket = var.x\n}\n' });
    const ctx = localCtx(dir, baseSha);
    const tool = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await tool({});

    expect(out.equivalent).toBe(false);
    expect(ctx.toolState.scanSession?.refactorEquivalence?.verdict).toBe("unverifiable");
    expect((out.reasons as string[]).join("\n")).toMatch(
      /fails at the run-start commit too, with the same 1 error\(s\)[\s\S]*consts\.tf: Remove the quotes/,
    );
    expect(out.note).toMatch(/^NOT provable here.*Do not re-run this check/);

    // asked again, the starting commit is not validated a second time
    await tool({});
    expect(validateStub.baselineCalls).toBe(1);
  });

  it("still declines an error the change added on top of inherited ones", async () => {
    const added = buildConcern({
      source: "terraform-validate",
      rule: "Reference to undeclared input variable",
      file: "main.tf",
      line: 2,
      severity: "high",
      category: "correctness",
      evidence: 'An input variable with the name "y" has not been declared.',
      remediation_hint: null,
    });
    validateStub.outcome = {
      source: "terraform-validate",
      ran: true,
      concerns: [quotedType(1), added],
    };
    validateStub.baseline = { source: "terraform-validate", ran: true, concerns: [quotedType(1)] };
    const { dir, baseSha } = makeRepo({
      "consts.tf": 'variable "x" { type = "string" }\n',
      "main.tf": 'resource "aws_s3_bucket" "logs" {}\n',
    });
    writeFiles(dir, { "main.tf": 'resource "aws_s3_bucket" "logs" {\n  bucket = var.y\n}\n' });
    const ctx = localCtx(dir, baseSha);
    const out = await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});

    expect(ctx.toolState.scanSession?.refactorEquivalence?.verdict).toBe("declined");
    expect((out.reasons as string[]).join("\n")).toMatch(/`terraform validate` did not pass/);
  });

  it("never proves a registry module version bump — its code is outside the tree", async () => {
    validateStub.outcome = { source: "terraform-validate", ran: true, concerns: [] };
    const call = (version: string) =>
      `module "uploads" {\n  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "${version}"\n  bucket  = "acme"\n}\n`;
    const { dir, baseSha } = makeRepo({ "main.tf": call("3.15.1") });
    writeFiles(dir, { "main.tf": call("4.11.0") });
    const ctx = localCtx(dir, baseSha);
    const out = await (TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn)({});

    expect(out.equivalent).toBe(false);
    expect(ctx.toolState.scanSession?.refactorEquivalence?.verdict).toBe("unverifiable");
    expect((out.reasons as string[]).join("\n")).toMatch(
      /module\.uploads: the module changed from "terraform-aws-modules\/s3-bucket\/aws" @ "3\.15\.1" to "terraform-aws-modules\/s3-bucket\/aws" @ "4\.11\.0"/,
    );
    expect(out.note).toMatch(/^NOT a proof/);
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

  it("holds a pinned RemediateAndRefactor run to the same check without a select_mode call", async () => {
    const { dir, baseSha } = makeRepo({
      "main.tf": `resource "aws_s3_bucket" "logs" {}\n`,
    });
    const ctx = localCtx(dir, baseSha);
    (ctx.payload as { mode?: string }).mode = "RemediateAndRefactor";
    const fn = TerraformEquivalenceCheckTool(ctx).execute as unknown as ToolFn;
    const out = await fn({});
    expect(out.ok).toBe(false);
    expect(out.code).toBe("refactor_uncommitted_required");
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
