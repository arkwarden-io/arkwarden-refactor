// Where a `moved {}` block leads, and what a registry module's source must show. No chdir, so that
// the mutation run can use this file; the push gates themselves are in registryMoves.git.test.ts.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type MovedTarget, resolveMovedTarget } from "#app/mcp/guardrails/movedTarget";
import { RegistryModules } from "#app/mcp/guardrails/registryModules";
import type { runTfAsync } from "#app/scan/index";

type Files = Record<string, string>;
type Get = (root: string) => object;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, files: Files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const ok = { status: 0, stdout: "", stderr: "", missing: false };

/** `terraform get` as it leaves `module`: with TF_DATA_DIR set, the manifest's `Dir` is absolute */
const download =
  (module: Files, dir = ".", absolute = true): Get =>
  (root) => {
    write(join(root, ".terraform/modules/target"), module);
    const Dir = join(absolute ? root : "", ".terraform/modules/target", dir);
    const manifest = {
      Modules: [
        { Key: "", Dir: "." },
        { Key: "target", Dir },
      ],
    };
    write(root, { ".terraform/modules/modules.json": JSON.stringify(manifest) });
    return ok;
  };

const call = (body = "", source = "terraform-aws-modules/s3-bucket/aws", version = "4.11.0") =>
  `module "logs" {\n  source  = "${source}"\n  version = "${version}"\n${body}}\n`;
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
const PLAIN: Files = { "main.tf": 'resource "aws_s3_bucket" "this" {}\n' };
const BARE = "module.logs.aws_s3_bucket.this";
const FIRST = `${BARE}[0]`;
const FOUND = "found";

/** what resolving `to` says once the engine has read what it asks for: {@link FOUND}, null or why not */
async function follow(
  root: string | Files,
  to: string,
  module: Files | Get = S3,
  dir = ".",
): Promise<string | null> {
  const files: Files = typeof root === "string" ? { "main.tf": root } : root;
  const repo = mkdtempSync(join(tmpdir(), "moved-target-"));
  dirs.push(repo);
  write(repo, files);
  const modules = new RegistryModules();
  const resolveIt = () => resolveMovedTarget(repo, dir, to, "terraform", modules);
  resolveIt();
  const get = typeof module === "function" ? module : download(module);
  const temps: string[] = [];
  await modules.fetchWanted({}, (async (_args: string[], at: string) => {
    temps.push(at);
    return get(at);
  }) as unknown as typeof runTfAsync);
  // the download never outlives the reading of it
  expect(temps.filter((at) => existsSync(at))).toEqual([]);
  const target: MovedTarget | string | null = resolveIt();
  if (target === null || typeof target === "string") return target;
  expect(target.leaf).toBe("aws_s3_bucket.this");
  expect(target.files.length).toBeGreaterThan(0);
  return target.registry ? FOUND : "local";
}

describe("a target in the repository", () => {
  const LOCAL = 'module "logs" {\n  source = "./modules/logs"\n}\n';

  it("is found beside the block and through local calls, from the block's directory", async () => {
    expect(await follow(PLAIN, "aws_s3_bucket.this")).toBe("local");
    const files = { "env/main.tf": LOCAL, "env/modules/logs/main.tf": PLAIN["main.tf"] ?? "" };
    expect(await follow(files, BARE, S3, "env")).toBe("local");
    expect(await follow(files, BARE)).toBeNull();
  });

  it("is not there when the call, the resource or a readable file is missing", async () => {
    expect(await follow("", BARE)).toBeNull();
    expect(await follow({ "main.tf": LOCAL, "modules/logs/main.tf": "" }, BARE)).toBeNull();
    expect(await follow({ "main.tf": LOCAL, "modules/logs/a.tf.json": "{ no" }, BARE)).toBeNull();
    expect(await follow(PLAIN, "module.logs")).toBeNull();
  });

  it("is not looked for in a git module", async () => {
    const git = 'module "logs" {\n  source = "git::https://example.com/m.git?ref=v1.0.0"\n}\n';
    expect(await follow(git, FIRST)).toBeNull();
  });
});

describe("a target in a registry module", () => {
  it("is found when the call creates it", async () => {
    expect(await follow(call(), FIRST)).toBe(FOUND);
  });

  it.each([
    ["create_bucket = false", /does not create the resource/],
    ["is_directory_bucket = true", /does not create the resource/],
    ["create_bucket = var.on", /cannot be worked out from the call without a plan/],
    ["create_bucket = null", /cannot be worked out/],
  ])("is not confirmed when the call passes %s", async (line, why) => {
    expect(await follow(call(`  ${line}\n`), FIRST)).toMatch(why);
  });

  it("follows a literal local of the root", async () => {
    const root = `locals {\n  on = true\n}\n${call("  create_bucket = local.on\n")}`;
    expect(await follow(root, FIRST)).toBe(FOUND);
    expect(await follow(root.replace("= true", "= false"), FIRST)).toMatch(/does not create/);
  });

  it.each([
    ["no instance key", BARE, /write to = module\.logs\.aws_s3_bucket\.this\[0\]/],
    ["a key past the count", `${BARE}[1]`, /there is no \[1\]/],
    ["a string key", `${BARE}["a"]`, /there is no \["a"\]/],
    ["another resource", "module.logs.aws_s3_bucket.nope[0]", /does not declare/],
    ["a repeated call", "module.logs[0].aws_s3_bucket.this[0]", /count or for_each/],
  ])("is not confirmed with %s", async (_name, to, why) => {
    expect(await follow(call(), to)).toMatch(why);
  });

  it("is not confirmed when the call repeats, or is declared twice", async () => {
    expect(await follow(call("  count = 1\n"), FIRST)).toMatch(/count or for_each/);
    expect(await follow(call() + call(), FIRST)).toMatch(/module\.logs is declared more than once/);
  });

  it("is not confirmed when the module declares it twice", async () => {
    const twice = { ...PLAIN, "again.tf": PLAIN["main.tf"] ?? "" };
    expect(await follow(call(), BARE, twice)).toMatch(
      /declares aws_s3_bucket\.this more than once/,
    );
  });

  it("needs one exact version, and asks for nothing without it", async () => {
    const root = call("", "terraform-aws-modules/s3-bucket/aws", "~> 4.0");
    const get = () => {
      throw new Error("asked");
    };
    expect(await follow(root, FIRST, get)).toMatch(/not pinned to one exact version/);
  });

  it("has no instance key when the module sets no count", async () => {
    expect(await follow(call(), BARE, PLAIN)).toBe(FOUND);
    expect(await follow(call(), FIRST, PLAIN)).toMatch(/has an instance key/);
  });

  it("is not followed through for_each", async () => {
    const each = { "main.tf": 'resource "aws_s3_bucket" "this" {\n  for_each = var.all\n}\n' };
    expect(await follow(call(), FIRST, each)).toMatch(/has for_each/);
  });

  it("is found in a module inside the package, with what it is passed", async () => {
    const nested = (on: string) => ({
      "main.tf": `module "inner" {\n  source = "./modules/inner"\n  create = var.create_inner\n}\n`,
      "variables.tf": input("create_inner", on),
      "modules/inner/main.tf":
        'resource "aws_s3_bucket" "this" {\n  count = var.create ? 1 : 0\n}\n' +
        input("create", "true"),
    });
    const to = "module.logs.module.inner.aws_s3_bucket.this[0]";
    expect(await follow(call(), to, nested("true"))).toBe(FOUND);
    expect(await follow(call(), to, nested("false"))).toMatch(/does not create/);
  });

  it("is not followed into a registry module inside another", async () => {
    const outer = { "main.tf": 'module "inner" {\n  source = "a/b/aws"\n  version = "1.0.0"\n}\n' };
    const to = "module.logs.module.inner.aws_s3_bucket.this[0]";
    expect(await follow(call(), to, outer)).toMatch(/inside another one/);
  });

  it("starts at the submodule the source names", async () => {
    const root = call("", "terraform-aws-modules/s3-bucket/aws//modules/one");
    const files = { "main.tf": "", "modules/one/main.tf": Object.values(S3).join("") };
    expect(await follow(root, FIRST, download(files, "modules/one"))).toBe(FOUND);
  });

  it("is reached through a local module, with what that is passed", async () => {
    const files = (on: boolean) => ({
      "main.tf": `module "store" {\n  source = "./modules/store"\n  on     = ${on}\n}\n`,
      "modules/store/main.tf": call("  create_bucket = var.on\n") + input("on"),
    });
    const to = "module.store.module.logs.aws_s3_bucket.this[0]";
    expect(await follow(files(true), to)).toBe(FOUND);
    expect(await follow(files(false), to)).toMatch(/does not create/);
  });
});

describe("what the download leaves", () => {
  it("is read with relative paths in the manifest too", async () => {
    expect(await follow(call(), FIRST, download(S3, ".", false))).toBe(FOUND);
  });

  it("does not count a directory with a file that cannot be followed", async () => {
    const bad = { ...PLAIN, "more.tf.json": "{ oops" };
    expect(await follow(call(), BARE, bad)).toMatch(/does not declare/);
    const linked: Get = (root) => {
      const result = download(PLAIN)(root);
      symlinkSync("/etc/hostname", join(root, ".terraform/modules/target/link.tf"));
      return result;
    };
    expect(await follow(call(), BARE, linked)).toMatch(/does not declare/);
  });

  it("is not read outside the package", async () => {
    const up = { "main.tf": 'module "up" {\n  source = "../../../.."\n}\n' };
    const to = "module.logs.module.up.aws_s3_bucket.this";
    expect(await follow(call(), to, up)).toMatch(/does not declare/);
    expect(await follow(call(), FIRST, download(S3, "../../.."))).toMatch(/could not be read/);
  });

  it.each([
    ["the registry refuses", { ...ok, status: 1, stderr: "no" }, /could not be downloaded/],
    ["Terraform is missing", { ...ok, status: -1, missing: true }, /is not installed/],
    ["Terraform leaves nothing", ok, /could not be downloaded/],
  ])("is nothing when %s", async (_name, result, why) => {
    expect(await follow(call(), FIRST, () => result)).toMatch(why);
  });
});
