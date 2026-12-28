// Where a `moved {}` block leads, and what a registry module's source must show. No chdir, so that
// the mutation run can use this file; the push gates themselves are in registryMoves.git.test.ts.
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type MovedTarget,
  type ReadDir,
  resolveMovedTarget,
} from "#app/mcp/guardrails/movedTarget";
import { RegistryModules } from "#app/mcp/guardrails/registryModules";
import { tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import type { runTfAsync } from "#app/scan/index";

type Files = Record<string, string>;
type Get = (root: string) => object;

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
  // what the gates read from the commit: JSON arrives as the HCL it stands for
  const readDir: ReadDir = (at) =>
    Object.entries(files)
      .filter(([path]) => posix.dirname(path) === at)
      .map(([path, text]) => {
        const hcl = path.endsWith(".json") ? tfJsonToHcl(text) : text;
        return { path, hcl: hcl ?? "", unreadable: hcl === null };
      });
  const modules = new RegistryModules();
  const resolveIt = () => resolveMovedTarget(readDir, dir, to, "terraform", modules);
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

describe("a call written so that a reader could miss what it sets", () => {
  const S3_SOURCE = "terraform-aws-modules/s3-bucket/aws";
  const OFF = /does not create the resource/;
  const UNSURE = /cannot be read with certainty/;

  it.each([
    ["after a comment on its line", "  /* x */ create_bucket = false\n", OFF],
    ["with a comment before the =", "  create_bucket /* x */ = false\n", OFF],
    ["with a comment before the value", "  create_bucket = /* x */ false\n", OFF],
    ["with a comment behind it", "  create_bucket = false // true\n", OFF],
    [
      "below the same line in a comment",
      "  /*\n  create_bucket = true\n  */\n  create_bucket = false\n",
      OFF,
    ],
    [
      "below the same line in a heredoc",
      "  policy = <<EOT\ncreate_bucket = true\nEOT\n  create_bucket = false\n",
      OFF,
    ],
    ["twice", "  create_bucket = true\n  create_bucket = false\n", UNSURE],
    ["in quotes", '  "create_bucket" = false\n', UNSURE],
    [
      "behind another on one line",
      "  agree = true create_bucket = false\n",
      /cannot be worked out/,
    ],
    ["with a letter outside ASCII before it", "  é = 1\n  create_bucket = false\n", UNSURE],
  ])("sees an input set %s", async (_name, body, why) => {
    expect(await follow(call(body), FIRST)).toMatch(why);
  });

  it("still reads an ordinary call with comments, objects, lists and a heredoc", async () => {
    const body =
      '  # one\n  tags = {\n    source = "x" # two\n    n = "a = b"\n  }\n  list = [\n    1,\n  ]\n' +
      "  policy = <<-EOT\n    a = { \n  EOT\n  create_bucket = (\n    true\n  )\n";
    expect(await follow(call(body), FIRST)).toBe(FOUND);
  });

  it("takes source and version from the call itself, not from an input's value", async () => {
    const decoy = (inner: string, version = "") =>
      `module "logs" {\n  website = {\n    ${inner}\n  }\n  source = "${S3_SOURCE}"\n${version}}\n`;
    // what the engine asks the registry for: the call's own source and version
    const asked = async (root: string) => {
      let written = "";
      const get: Get = (at) => {
        written = readFileSync(join(at, "main.tf"), "utf8");
        return download(S3)(at);
      };
      expect(await follow(root, FIRST, get)).toBe(FOUND);
      return written;
    };
    const versioned = await asked(decoy('version = "4.11.0"', '  version = "1.0.0"\n'));
    expect(versioned).toContain("1.0.0");
    expect(versioned).not.toContain("4.11.0");
    const sourced = await asked(decoy('source = "acme/other/aws"', '  version = "4.11.0"\n'));
    expect(sourced).toContain(S3_SOURCE);
    expect(sourced).not.toContain("acme/other");
    // an input's version does not pin the call
    expect(await follow(decoy('version = "4.11.0"'), FIRST)).toMatch(/not pinned to one exact/);
    // a local module named in an input is not where the call leads
    const local = decoy('source = "./modules/logs"', '  version = "4.11.0"\n');
    const files = { "main.tf": local, "modules/logs/main.tf": PLAIN["main.tf"] ?? "" };
    expect(await follow(files, FIRST)).toBe(FOUND);
  });

  it("does not judge values beside JSON, an override or a file that cannot be read", async () => {
    const json = { source: S3_SOURCE, version: "4.11.0", create_bucket: false };
    const hidden = /JSON, override or unreadable file/;
    const asJson = { "main.tf.json": JSON.stringify({ module: { logs: json } }) };
    expect(await follow(asJson, FIRST)).toMatch(hidden);
    for (const [path, text] of [
      ["more.tf.json", "{}"],
      ["more.tf.json", "{ oops"],
      ["override.tf", ""],
      ["main_override.tf", "module logs {\n  create_bucket = false\n}\n"],
      ["odd.tf", "# a\rlocals {}\n"],
      ["odd.tf", "\uFEFFlocals {}\n"],
    ] as const) {
      expect(await follow({ "main.tf": call(), [path]: text }, FIRST)).toMatch(hidden);
      expect(await follow(call(), FIRST, { ...S3, [path]: text })).not.toBe(FOUND);
    }
  });

  it("does not judge a call or a resource that OpenTofu can switch off", async () => {
    const off = "  lifecycle {\n    enabled = false\n  }\n";
    const switched = /lifecycle block can switch/;
    expect(await follow(call(off), FIRST)).toMatch(switched);
    const resource = `resource "aws_s3_bucket" "this" {\n${off}}\n`;
    expect(await follow(call(), BARE, { "main.tf": resource })).toMatch(switched);
    const kept = resource.replace("enabled = false", "prevent_destroy = true");
    expect(await follow(call(), BARE, { "main.tf": kept })).toBe(FOUND);
  });

  it("does not take a default or a local from a block it cannot read", async () => {
    const odd = (path: string, from: string, to: string) => ({
      ...S3,
      [path]: (S3[path] ?? "").replace(from, to),
    });
    const why = /cannot be worked out/;
    expect(
      await follow(call(), FIRST, odd("variables.tf", "default = true", "default = true é = 1")),
    ).toMatch(why);
    expect(
      await follow(call(), FIRST, odd("main.tf", "locals {\n", 'locals {\n  "a" = 1\n')),
    ).toMatch(why);
    const commented = odd("variables.tf", "default = true", "/* x */ default = false");
    expect(await follow(call(), FIRST, commented)).toMatch(OFF);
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
