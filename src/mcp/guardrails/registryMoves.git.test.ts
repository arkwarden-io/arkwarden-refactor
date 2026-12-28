// Moving a data-bearing resource into a registry module: the push is let through only when the
// module's own source, read by the engine, shows that the call creates the instance it moves to.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  assertNoBlockedDestroy,
  assertNoUncoveredRename,
  noteWeakenedLifecycleGuards,
  REMEDIATE_MODE,
  readMovedRegistryModules,
} from "#app/mcp/guardrails";
import type { ToolContext } from "#app/mcp/server";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import type { runTfAsync } from "#app/scan/index";

const cwd = process.cwd();
const dirs: string[] = [];
afterEach(() => process.chdir(cwd));
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;

function write(root: string, files: Files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** a repository holding `before` at the run's start and `after` committed on top */
function repo(before: Files, after: Files, mode = REMEDIATE_MODE): ToolContext {
  const dir = mkdtempSync(join(tmpdir(), "registry-moves-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      encoding: "utf-8",
    });
  const commit = (files: Files) => {
    write(dir, files);
    git("add", "-A");
    git("commit", "-qm", "c", "--allow-empty");
  };
  git("init", "-q", "-b", "main");
  commit(before);
  const sha = git("rev-parse", "HEAD").trim();
  for (const path of Object.keys(before)) if (!(path in after)) rmSync(join(dir, path));
  commit(after);
  process.chdir(dir);
  return {
    payload: {},
    toolState: {
      selectedMode: mode,
      initialHead: { kind: "branch", name: "main" },
      initialSha: sha,
      scanSession: {},
    },
    tmpdir: dir,
  } as unknown as ToolContext;
}

const ok = { status: 0, stdout: "", stderr: "", missing: false };

/** `terraform get` that puts `module` where Terraform would: with TF_DATA_DIR set, `Dir` is absolute */
function registry(module: Files) {
  return vi.fn(async (_args: string[], root: string) => {
    write(join(root, ".terraform/modules/target"), module);
    write(root, {
      ".terraform/modules/modules.json": JSON.stringify({
        Modules: [
          { Key: "", Source: "", Dir: "." },
          {
            Key: "target",
            Dir: join(root, ".terraform/modules/target"),
          },
        ],
      }),
    });
    return ok;
  }) as unknown as typeof runTfAsync & ReturnType<typeof vi.fn>;
}

const BUCKET = 'resource "aws_s3_bucket" "logs" {\n  bucket = "logs"\n}\n';
const call = (body = "", source = "terraform-aws-modules/s3-bucket/aws", version = "4.11.0") =>
  `module "logs" {\n  source  = "${source}"\n  version = "${version}"\n  bucket = "logs"\n${body}}\n`;
const moved = (to = "module.logs.aws_s3_bucket.this[0]", from = "aws_s3_bucket.logs") =>
  `moved {\n  from = ${from}\n  to   = ${to}\n}\n`;
const input = (name: string, fallback?: string) =>
  `variable "${name}" {\n  type = bool\n${fallback === undefined ? "" : `  default = ${fallback}\n`}}\n`;
/** the shape of terraform-aws-modules/s3-bucket */
const S3: Files = {
  "main.tf":
    "locals {\n  create_bucket = var.create_bucket && var.agree\n}\n" +
    'resource "aws_s3_bucket" "this" {\n  count = local.create_bucket && !var.is_directory_bucket ? 1 : 0\n}\n',
  "variables.tf":
    input("create_bucket", "true") + input("agree", "true") + input("is_directory_bucket", "false"),
};

async function refusal(
  after: Files,
  module: Files | typeof runTfAsync = S3,
  before: Files = { "main.tf": BUCKET },
  gate = assertNoBlockedDestroy,
): Promise<string> {
  const ctx = repo(before, after);
  await readMovedRegistryModules(ctx, typeof module === "function" ? module : registry(module));
  try {
    gate(ctx);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
}

describe("a bucket moved into a registry module", () => {
  it("is let through when the module's source shows the call creates it", async () => {
    expect(await refusal({ "main.tf": call() + moved() })).toBe("");
    // and as a rename, beside another new resource of its type
    const other = BUCKET.replace('"logs"', '"other"');
    expect(
      await refusal(
        { "main.tf": call() + moved() + other },
        S3,
        undefined,
        assertNoUncoveredRename,
      ),
    ).toBe("");
  });

  it("asks Terraform for the pinned version alone, outside the repository", async () => {
    let asked = "";
    const get = registry(S3);
    const spy = (async (args: string[], root: string, env?: Record<string, string>) => {
      asked = readFileSync(join(root, "main.tf"), "utf-8");
      expect(args).toEqual(["get", "-no-color"]);
      expect(root.startsWith(process.cwd())).toBe(false);
      expect(env?.TF_DATA_DIR).toBe(join(root, ".terraform"));
      return get(args, root);
    }) as unknown as typeof runTfAsync;
    expect(await refusal({ "main.tf": call() + moved() }, spy)).toBe("");
    expect(asked).toBe(
      'module "target" {\n  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "4.11.0"\n}\n',
    );
  });

  it("is refused without the moved block, and then says nothing about the registry", async () => {
    const get = registry(S3);
    const said = await refusal({ "main.tf": call() }, get);
    expect(said).toMatch(/aws_s3_bucket\.logs$/);
    expect(get).not.toHaveBeenCalled();
  });

  it("is refused, with the reason, when the call switches it off", async () => {
    const said = await refusal({ "main.tf": call("  create_bucket = false\n") + moved() });
    expect(said).toMatch(/aws_s3_bucket\.logs \(its moved block is not confirmed/);
    expect(said).toMatch(/does not create the resource/);
  });

  it("is refused when the version is a range, and nothing is downloaded", async () => {
    const get = registry(S3);
    const source = "terraform-aws-modules/s3-bucket/aws";
    expect(await refusal({ "main.tf": call("", source, "~> 4.0") + moved() }, get)).toMatch(
      /not pinned to one exact version/,
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("is refused when the old resource had more than one instance", async () => {
    const many = BUCKET.replace("{\n", "{\n  count = 2\n");
    const before = { "main.tf": many };
    expect(await refusal({ "main.tf": call() + moved() }, S3, before)).toMatch(/has count/);
    expect(
      await refusal({ "main.tf": call() + moved(undefined, "aws_s3_bucket.logs[0]") }, S3, before),
    ).toMatch(/has count/);
  });

  it("does not believe a copy the run left under .terraform", async () => {
    const ctx = repo({ "main.tf": BUCKET }, { "main.tf": call("", "acme/empty/aws") + moved() });
    write(process.cwd(), {
      ".terraform/modules/logs/main.tf": 'resource "aws_s3_bucket" "this" {}\n',
    });
    await readMovedRegistryModules(ctx, registry({ "main.tf": "" }));
    expect(() => assertNoBlockedDestroy(ctx)).toThrow(/does not declare aws_s3_bucket\.this/);
  });
});

describe("a module reached through one in the repository", () => {
  const store = (on: boolean) => ({
    "main.tf": `module "store" {\n  source = "./store"\n}\n${moved("module.store.module.logs.aws_s3_bucket.this[0]")}`,
    "store/main.tf": call(`  create_bucket = ${on}\n`),
  });

  it("is judged as committed, whatever the disk says", async () => {
    expect(await refusal(store(true))).toBe("");
    const ctx = repo({ "main.tf": BUCKET }, store(false));
    // git does not report this change
    execFileSync("git", ["update-index", "--skip-worktree", "store/main.tf"]);
    write(process.cwd(), store(true));
    expect(execFileSync("git", ["status", "--porcelain"], { encoding: "utf-8" })).toBe("");
    await readMovedRegistryModules(ctx, registry(S3));
    expect(() => assertNoBlockedDestroy(ctx)).toThrow(/does not create the resource/);
  });

  it("is not looked for outside the repository", async () => {
    const files = { "main.tf": store(true)["main.tf"].replace("./store", "../store") };
    expect(await refusal(files)).toMatch(/aws_s3_bucket\.logs$/);
  });
});

describe("a module that cannot be downloaded", () => {
  const answers = (result: object) => (async () => result) as unknown as typeof runTfAsync;

  it("is asked for again at the next push, and only then", async () => {
    const ctx = repo({ "main.tf": BUCKET }, { "main.tf": call() + moved() });
    await readMovedRegistryModules(ctx, answers({ ...ok, status: 1 }));
    expect(() => assertNoBlockedDestroy(ctx)).toThrow(/could not be downloaded/);
    const get = registry(S3);
    await readMovedRegistryModules(ctx, get);
    expect(() => assertNoBlockedDestroy(ctx)).not.toThrow();
    await readMovedRegistryModules(ctx, get);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("says that it was not read when no one asked", () => {
    const ctx = repo({ "main.tf": BUCKET }, { "main.tf": call() + moved() });
    expect(() => assertNoBlockedDestroy(ctx)).toThrow(/source of module\.logs was not read/);
  });
});

it("reads nothing in a mode the push gates do not bind", async () => {
  const ctx = repo({ "main.tf": BUCKET }, { "main.tf": call() + moved() }, "Build");
  const get = registry(S3);
  await readMovedRegistryModules(ctx, get);
  expect(get).not.toHaveBeenCalled();
});

it("notes a prevent_destroy guard the module does not carry", async () => {
  const guarded = BUCKET.replace("{\n", "{\n  lifecycle {\n    prevent_destroy = true\n  }\n");
  const ctx = repo({ "main.tf": guarded }, { "main.tf": call() + moved() });
  await readMovedRegistryModules(ctx, registry(S3));
  noteWeakenedLifecycleGuards(ctx);
  expect(scanSessionOf(ctx.toolState).escalation?.guards?.join()).toMatch(
    /moved to module\.logs\.aws_s3_bucket\.this without its prevent_destroy guard/,
  );
});
