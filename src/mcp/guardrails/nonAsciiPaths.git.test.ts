// git prints a non-ASCII path quoted and octal-escaped (`"r\303\251seau/main.tf"`) unless told not
// to, so each reader of its output is checked here against a real repository with accented names.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { changedTerraformBlocks, summarizeTerraformResourceDiff } from "#app/mcp/changeSummary";
import { assertNoBlockedDestroy, REMEDIATE_MODE } from "#app/mcp/guardrails";
import { scanDiffForSecrets } from "#app/mcp/guardrails/secretScan";
import type { ToolContext } from "#app/mcp/server";
import { classifyReviewEntry } from "#app/phases/reviewEntry";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { createChangeImpactArtifact } from "#app/utils/prompt/changeImpact";

const cwd = process.cwd();
const dirs: string[] = [];
afterEach(() => process.chdir(cwd));
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;

/** a repository holding `before`, then `after` (and `links`, path to target) committed on top */
function repo(before: Files, after: Files, links: Files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "non-ascii-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      encoding: "utf-8",
    }).trim();
  const commit = (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git("add", "-A");
    git("commit", "-qm", "c", "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "core.quotePath", "true");
  const base = commit(before);
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(dir, path));
  const head = commit(after);
  process.chdir(dir);
  return { dir, base, head, git };
}

const guardCtx = (base: string) =>
  ({
    payload: {},
    toolState: {
      selectedMode: REMEDIATE_MODE,
      initialHead: { kind: "detached", sha: base },
      initialSha: base,
    },
  }) as unknown as ToolContext;

const bucket = 'resource "aws_s3_bucket" "logs" {\n  bucket = "logs"\n}\n';
const database = 'resource "aws_db_instance" "main" {\n  identifier = "main"\n}\n';

describe("a pull request that only renames a Terraform file away", () => {
  it("is reviewed: its resources are gone although no .tf file is listed as new", () => {
    const { dir, base, git } = repo({ "main.tf": bucket }, {});
    git("mv", "main.tf", "main.tf.bak");
    git("commit", "-qm", "c");
    const payload = {
      mode: "TerraformCodeReview",
      cwd: dir,
      pullRequest: { baseSha: base, draft: false, fork: false },
    } as unknown as ResolvedPayload;
    expect(classifyReviewEntry(payload)).toMatchObject({ kind: "review" });
  });
});

describe("non-ASCII paths", () => {
  it("reviews a pull request whose only Terraform is under an accented folder", () => {
    const { dir, base } = repo({ "README.md": "a\n" }, { "réseau/main.tf": bucket });
    const payload = {
      mode: "TerraformCodeReview",
      cwd: dir,
      pullRequest: { baseSha: base, draft: false, fork: false },
    } as unknown as ResolvedPayload;
    expect(classifyReviewEntry(payload)).toMatchObject({ kind: "review" });
  });

  it("reads the file name of a quoted patch header", () => {
    const { base, git } = repo({ "README.md": "a\n" }, { "réseau/a b.tf": bucket });
    const diff = git("diff", base, "HEAD");
    expect(diff).toContain('+++ "b/r\\303\\251seau/a b.tf"');
    expect(summarizeTerraformResourceDiff(diff).files).toEqual(["réseau/a b.tf"]);
    expect(changedTerraformBlocks(diff)).toEqual([
      { address: "aws_s3_bucket.logs", file: "réseau/a b.tf" },
    ]);
  });

  it("reads a secret spelled across expressions in a file under an accented folder", () => {
    const spelled = 'x = join("", ["AKIA", "FAKEFAKEFAKE0000"])\n';
    const { base, git } = repo({ "README.md": "a\n" }, { "réseau/main.tf": spelled });
    expect(scanDiffForSecrets(git("diff", base, "HEAD"))).toMatchObject([
      { file: "réseau/main.tf", rule: "aws-access-key-id" },
    ]);
  });

  it("stops on a symlinked override with an accented name", () => {
    const main = { "réseau/main.tf": database, "réseau/link.txt": "" };
    const { base } = repo(main, {}, { "réseau/données_override.tf": "link.txt" });
    expect(() => assertNoBlockedDestroy(guardCtx(base))).toThrow(
      /données_override\.tf \(a symlink/,
    );
  });

  it("counts a removed module as stateful when its database is in an accented file", () => {
    const module = 'module "db" {\n  source = "./modules/db"\n}\n';
    const { base } = repo(
      {
        "main.tf": module,
        "modules/db/outputs.tf": 'output "a" {\n  value = 1\n}\n',
        "modules/db/données.tf": database,
      },
      { "main.tf": "\n" },
    );
    expect(() => assertNoBlockedDestroy(guardCtx(base))).toThrow(/module\.db/);
  });

  it("names a reference in an accented folder unquoted", () => {
    const declared = 'variable "region" {\n  default = "eu"\n}\n';
    const { dir, base, head } = repo(
      { "réseau/main.tf": 'output "r" {\n  value = var.region\n}\n' },
      { "réseau/variables.tf": declared },
    );
    const artifact = createChangeImpactArtifact({
      files: [
        {
          filename: "réseau/variables.tf",
          status: "added",
          patch: `@@ -0,0 +1,3 @@\n+variable "region" {\n+  default = "eu"\n+}`,
        },
      ],
      tmpdir: dir,
      pullNumber: 1,
      baseSha: base,
      headSha: head,
    } as unknown as Parameters<typeof createChangeImpactArtifact>[0]);
    expect(readFileSync(artifact?.path ?? "", "utf-8")).toContain("- `réseau/main.tf`:2");
  });
});
