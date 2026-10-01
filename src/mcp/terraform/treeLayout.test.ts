import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseVarFileMappings,
  scopeFor,
  skipDirsFor,
  treeLayout,
  varFileKeys,
} from "#app/mcp/terraform/treeLayout";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "tree-layout-"));
  dirs.push(d);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), text);
  }
  return d;
}

const ROOT = (vars: string[], extra = "") =>
  `provider "aws" {\n  region = "eu-west-1"\n}\n${vars.map((v) => `variable "${v}" {}\n`).join("")}${extra}`;
const CALL = (source: string) => `module "m" {\n  source = "${source}"\n}\n`;

/** three environment roots sharing one module, with variable files in every usual place */
const ENVS = {
  "modules/sg/main.tf": 'variable "cidr" {}\nmodule "rules" {\n  source = "./rules"\n}\n',
  "modules/sg/rules/main.tf": "locals {}\n",
  "modules/sg/example.tfvars": 'cidr = "10.0.0.0/8"\n',
  "envs/dev/main.tf": ROOT(["cidr"], CALL("../../modules/sg")),
  "envs/dev/terraform.tfvars": 'cidr = "0.0.0.0/0"\n',
  "envs/dev/extra.auto.tfvars": 'cidr = "0.0.0.0/0"\n',
  "envs/prod/main.tf": ROOT(["cidr", "size"], CALL("../../modules/sg")),
  "envs/prod/vars/prod.tfvars": 'cidr = "0.0.0.0/0"\nsize = 3\n',
  "envs/staging/main.tf": ROOT(["cidr"], CALL("../../modules/sg")),
  "config/staging.tfvars": 'cidr = "0.0.0.0/0"\n',
  "config/shared.tfvars": 'cidr = "0.0.0.0/0"\n',
};

describe("treeLayout", () => {
  it("finds each root's module closure and the variable files Terraform loads by itself", () => {
    const layout = treeLayout(tree(ENVS));
    const dev = layout.roots.find((r) => r.dir === "envs/dev");
    expect(dev?.closure).toEqual(["envs/dev", "modules/sg", "modules/sg/rules"]);
    expect(dev?.autoVarFiles).toEqual(["envs/dev/terraform.tfvars", "envs/dev/extra.auto.tfvars"]);
    expect(layout.tfDirs).toEqual([
      "envs/dev",
      "envs/prod",
      "envs/staging",
      "modules/sg",
      "modules/sg/rules",
    ]);
  });

  it("matches a -var-file file in a subfolder, or elsewhere, to the root it belongs to", () => {
    const layout = treeLayout(tree(ENVS));
    const varFiles = Object.fromEntries(layout.roots.map((r) => [r.dir, r.varFiles]));
    expect(varFiles).toEqual({
      // beneath its root
      "envs/prod": ["envs/prod/vars/prod.tfvars"],
      // by name: config/staging.tfvars and envs/staging
      "envs/staging": ["config/staging.tfvars"],
      "envs/dev": [],
    });
    // a module's example values belong to no root, and a file that fits every
    // root is reported rather than guessed
    expect(layout.unmatched).toEqual([
      {
        file: "config/shared.tfvars",
        reason:
          "it fits several root modules (envs/dev, envs/prod, envs/staging) — name its root in var_files",
      },
    ]);
  });

  it("takes var_files as given, and reports one that names no root", () => {
    const layout = treeLayout(tree(ENVS), [
      { root: "envs/dev", file: "config/shared.tfvars" },
      { root: "nowhere", file: "config/staging.tfvars" },
    ]);
    expect(layout.roots.find((r) => r.dir === "envs/dev")?.varFiles).toEqual([
      "config/shared.tfvars",
    ]);
    expect(layout.unmatched.map((u) => u.reason)).toContain(
      "var_files names nowhere, which is not a root module",
    );
  });

  it("does not load a file no root declares the variables of", () => {
    const layout = treeLayout(
      tree({ "main.tf": ROOT(["region"]), "other.tfvars": "unrelated = 1\n" }),
    );
    expect(layout.roots[0]?.varFiles).toEqual([]);
    expect(layout.unmatched).toEqual([
      { file: "other.tfvars", reason: "no root module declares its variables" },
    ]);
  });

  it("reads variables and module calls from JSON configuration", () => {
    const layout = treeLayout(
      tree({
        "app/main.tf.json": JSON.stringify({
          provider: { aws: {} },
          variable: { cidr: {} },
          module: { sg: { source: "../mod" } },
        }),
        "app/main.tf": ROOT([]),
        "mod/main.tf": "locals {}\n",
        "app/env/prod.tfvars.json": '{"cidr": "0.0.0.0/0"}',
      }),
    );
    expect(layout.roots[0]?.closure).toEqual(["app", "mod"]);
    expect(layout.roots[0]?.varFiles).toEqual(["app/env/prod.tfvars.json"]);
  });
});

describe("varFileKeys", () => {
  it("names only top-level assignments", () => {
    const text = [
      "# region = ignored",
      'name = "a = b"',
      "tags = {",
      '  owner = "x"',
      "}",
      "list = [",
      "  { inner = 1 },",
      "]",
      "doc = <<EOT",
      "fake = 1",
      "EOT",
      "/* hidden = 1 */",
      "flag=true",
    ].join("\n");
    expect(varFileKeys(text, false)).toEqual(["name", "tags", "list", "doc", "flag"]);
    expect(varFileKeys('{"a": 1, "b": {"c": 2}}', true)).toEqual(["a", "b"]);
    expect(varFileKeys("not json", true)).toEqual([]);
  });
});

describe("parseVarFileMappings", () => {
  it("reads root=file lines, and reports the rest", () => {
    expect(parseVarFileMappings("envs/prod=config/prod.tfvars\n.=base.tfvars, bad")).toEqual({
      mappings: [
        { root: "envs/prod", file: "config/prod.tfvars" },
        { root: "", file: "base.tfvars" },
      ],
      invalid: ["bad"],
    });
  });
});

describe("scopeFor", () => {
  const layout = () => treeLayout(tree(ENVS));

  it("keeps the closures of the roots a change reaches", () => {
    expect(scopeFor([layout()], ["envs/dev/main.tf"])).toEqual([
      "envs/dev",
      "modules/sg",
      "modules/sg/rules",
    ]);
    // a variable file reaches its root
    expect(scopeFor([layout()], ["config/staging.tfvars"])).toEqual([
      "envs/staging",
      "modules/sg",
      "modules/sg/rules",
    ]);
  });

  it("reaches one example of a module kept at the top of the tree", () => {
    // the terraform-aws-modules layout: the module at the root, examples beneath it
    const l = treeLayout(
      tree({
        "main.tf": 'variable "name" {}\nresource "aws_vpc" "this" {}\n',
        "examples/simple/main.tf": ROOT([], CALL("../../")),
        "examples/complete/main.tf": ROOT([], CALL("../../")),
      }),
    );
    expect(scopeFor([l], ["examples/simple/main.tf"])).toEqual(["", "examples/simple"]);
    expect(scopeFor([l], ["main.tf"])).toEqual(["", "examples/complete", "examples/simple"]);
  });

  it("reaches every root that calls a changed module", () => {
    expect(scopeFor([layout()], ["modules/sg/rules/main.tf"])).toEqual([
      "envs/dev",
      "envs/prod",
      "envs/staging",
      "modules/sg",
      "modules/sg/rules",
    ]);
  });

  it("reaches a root through a file its configuration reads by name", () => {
    const l = treeLayout(
      tree({
        "a/main.tf": ROOT([], 'locals {\n  p = file("../policies/bucket.json")\n}\n'),
        "b/main.tf": ROOT([]),
      }),
    );
    expect(scopeFor([l], ["policies/bucket.json", "README.md"])).toEqual(["a"]);
  });

  it("scans everything when a scanner setting changed, and nothing for unrelated files", () => {
    expect(scopeFor([layout()], ["docs/x.md", ".checkov.yaml"])).toBeNull();
    expect(scopeFor([layout()], ["app/server.go"])).toEqual([]);
  });

  it("keeps a configuration directory no root calls, and roots that exist only on one side", () => {
    const head = layout();
    const base = treeLayout(tree({ ...ENVS, "envs/old/main.tf": ROOT([]) }));
    expect(scopeFor([head, base], ["stray/main.tf", "envs/old/main.tf"])).toEqual(["envs/old"]);
    const withStray = treeLayout(tree({ ...ENVS, "stray/main.tf": "locals {}\n" }));
    expect(scopeFor([withStray], ["stray/main.tf"])).toEqual(["stray"]);
  });
});

describe("skipDirsFor", () => {
  it("skips the topmost directories that hold nothing kept", () => {
    expect(
      skipDirsFor(
        ["", "envs/dev", "envs/dev/inner", "envs/prod", "envs/prod/inner", "modules/sg"],
        ["envs/dev/inner", "modules/sg"],
      ),
    ).toEqual(["envs/prod"]);
  });
});
