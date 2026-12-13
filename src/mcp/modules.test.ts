import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyModuleSource,
  classifyRef,
  collectModuleGraph,
  collectModuleInterface,
  dependencyOrderedModuleDirs,
  isExactVersion,
  isInHouseModule,
  type ModuleGraph,
  moduleDirExists,
  parseModuleBlocks,
  parseModuleCatalogue,
  parseModuleInterface,
  parseOrgSources,
  readTextCapped,
  readTextWithinCwd,
  splitModuleSource,
  walkFilesBySuffixDetailed,
  walkTfFiles,
} from "#app/mcp/modules";
import type { ToolContext } from "#app/mcp/server";
import {
  ListModulesTool,
  TerraformModuleGraphTool,
  TerraformModuleInterfaceTool,
} from "#app/mcp/terraform/tools/modules";

type ToolResultShape = { content: [{ type: "text"; text: string }]; isError?: boolean };

async function runTool(t: { execute?: unknown }, params: unknown): Promise<ToolResultShape> {
  const exec = t.execute as (p: unknown, c: unknown) => Promise<ToolResultShape>;
  return exec(params, {});
}

function makeCtx(payload: { cwd?: string; moduleCatalogue?: string }): ToolContext {
  return { payload } as unknown as ToolContext;
}

// representative source strings for a private git module library — these are
// the patterns the parser MUST handle.
const PRIVATE_GIT = "git::https://github.com/acme/tf-modules.git//aws/kms?ref=kms-v0.1.0";
const REGISTRY_SUBMODULE = "terraform-aws-modules/cloudwatch/aws//modules/log-group";

describe("splitModuleSource", () => {
  it("splits a git source into base, subdir, and ref (the version pin)", () => {
    expect(splitModuleSource(PRIVATE_GIT)).toEqual({
      raw: PRIVATE_GIT,
      base: "git::https://github.com/acme/tf-modules.git",
      subdir: "aws/kms",
      ref: "kms-v0.1.0",
      refKind: "tag",
      kind: "git",
    });
  });

  it("splits a registry submodule path without mistaking // for the scheme", () => {
    expect(splitModuleSource(REGISTRY_SUBMODULE)).toMatchObject({
      base: "terraform-aws-modules/cloudwatch/aws",
      subdir: "modules/log-group",
      ref: null,
      kind: "registry",
    });
  });

  it("leaves a plain local/registry source untouched", () => {
    expect(splitModuleSource("./modules/cloudwatch_logs")).toMatchObject({
      base: "./modules/cloudwatch_logs",
      subdir: null,
      ref: null,
      kind: "local",
    });
    expect(splitModuleSource("terraform-aws-modules/vpc/aws")).toMatchObject({
      kind: "registry",
      subdir: null,
    });
  });
});

describe("classifyModuleSource (real-world sources)", () => {
  it("classifies the private git library source as git", () => {
    expect(classifyModuleSource(PRIVATE_GIT)).toBe("git");
  });

  it("classifies a registry submodule path as registry (was previously 'unknown')", () => {
    expect(classifyModuleSource(REGISTRY_SUBMODULE)).toBe("registry");
  });

  it("classifies local, plain registry, git, and remote", () => {
    expect(classifyModuleSource("./modules/vpc")).toBe("local");
    expect(classifyModuleSource("../shared/net")).toBe("local");
    expect(classifyModuleSource("terraform-aws-modules/vpc/aws")).toBe("registry");
    expect(classifyModuleSource("git@github.com:acme/mod.git")).toBe("git");
    expect(classifyModuleSource("s3::https://bucket.s3.amazonaws.com/mod.zip")).toBe("remote");
  });

  it("returns unknown for an unparseable source", () => {
    expect(classifyModuleSource("")).toBe("unknown");
    expect(classifyModuleSource("just-a-name")).toBe("unknown");
  });
});

describe("parseModuleCatalogue (real-world sources)", () => {
  it("parses a git library entry — name from the subdir, version from the ref", () => {
    const [m] = parseModuleCatalogue(PRIVATE_GIT);
    expect(m).toEqual({ name: "kms", source: PRIVATE_GIT, version: "kms-v0.1.0", kind: "git" });
  });

  it("parses name=source version and a registry shorthand", () => {
    expect(parseModuleCatalogue("vpc=terraform-aws-modules/vpc/aws ~> 5.0")).toEqual([
      { name: "vpc", source: "terraform-aws-modules/vpc/aws", version: "~> 5.0", kind: "registry" },
    ]);
    const [s3] = parseModuleCatalogue("terraform-aws-modules/s3-bucket/aws");
    expect(s3).toMatchObject({ name: "s3-bucket", version: null, kind: "registry" });
  });

  it("derives a registry-submodule name from its subdir", () => {
    expect(parseModuleCatalogue(REGISTRY_SUBMODULE)[0]!.name).toBe("log-group");
  });

  it("handles local paths, newline/comma splitting, and dedup", () => {
    const out = parseModuleCatalogue(
      "./modules/networking\nterraform-aws-modules/vpc/aws, ./modules/networking",
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      source: "./modules/networking",
      kind: "local",
      name: "networking",
    });
  });

  it("returns nothing for empty input", () => {
    expect(parseModuleCatalogue(undefined)).toEqual([]);
    expect(parseModuleCatalogue("  \n , ")).toEqual([]);
  });
});

describe("parseModuleBlocks (real-world)", () => {
  it("extracts a git module's ref as its version (no version attribute)", () => {
    const hcl = `module "kms_uploads" {
      source   = "${PRIVATE_GIT}"
      for_each = local.upload_buckets
    }`;
    expect(parseModuleBlocks(hcl)).toEqual([
      {
        name: "kms_uploads",
        source: PRIVATE_GIT,
        version: "kms-v0.1.0",
        subdir: "aws/kms",
        refKind: "tag",
        kind: "git",
        declaredIn: "",
      },
    ]);
  });

  it("prefers an explicit version attribute over a ref", () => {
    const hcl = `module "vpc" {
      source  = "terraform-aws-modules/vpc/aws"
      version = "~> 5.0"
    }`;
    expect(parseModuleBlocks(hcl)[0]).toMatchObject({
      version: "~> 5.0",
      kind: "registry",
      subdir: null,
    });
  });

  it("parses a local module and brace-matches a nested map", () => {
    const hcl = `module "a" {
      source    = "./modules/cloudwatch_logs"
      providers = { aws = aws.useast1 }
    }`;
    expect(parseModuleBlocks(hcl)[0]).toMatchObject({
      name: "a",
      source: "./modules/cloudwatch_logs",
      kind: "local",
    });
  });

  it("returns nothing when there are no module blocks", () => {
    expect(parseModuleBlocks('resource "aws_s3_bucket" "b" {}')).toEqual([]);
  });

  it("degrades a NON-literal source to an explicit dynamic entry — never silently drops it (TF 1.15)", () => {
    // `source` may be a const-variable expression since Terraform 1.15
    // (OpenTofu since 1.8). The block used to vanish from the graph entirely;
    // now it is stated as unresolved, carrying the expression text.
    const hcl = `module "shared" {
      source  = var.module_registry_base
      version = "1.2.0"
    }`;
    expect(parseModuleBlocks(hcl)).toEqual([
      {
        name: "shared",
        source: "var.module_registry_base",
        version: "1.2.0",
        subdir: null,
        refKind: "none",
        kind: "dynamic",
        declaredIn: "",
      },
    ]);
  });

  it("a dynamic source is never matched as local or counted external in the graph", () => {
    // it could resolve to EITHER — guessing would mis-route a fix. The entry is
    // visible in `modules` with kind "dynamic" and influences neither bucket.
    const blocks = parseModuleBlocks(`module "a" { source = local.src }`);
    expect(blocks[0]?.kind).toBe("dynamic");
  });
});

describe("isInHouseModule", () => {
  const graph: ModuleGraph = {
    modules: [],
    localModuleDirs: [{ dir: "modules/net", callers: ["main.tf"] }],
    houseModuleDirs: ["modules/net", "modules/uncalled"],
    externalCount: 1,
  };

  it("matches a file inside a house module dir (exact prefix, not substring)", () => {
    expect(isInHouseModule("modules/net/vpc.tf", graph)?.dir).toBe("modules/net");
    expect(isInHouseModule("./modules/net/vpc.tf", graph)?.dir).toBe("modules/net");
    expect(isInHouseModule("modules/network/vpc.tf", graph)).toBeNull();
    expect(isInHouseModule("main.tf", graph)).toBeNull();
  });

  it("matches a module nothing calls yet, with an empty caller list", () => {
    const hit = isInHouseModule("modules/uncalled/main.tf", graph);
    expect(hit?.dir).toBe("modules/uncalled");
    expect(hit?.callers).toEqual([]);
  });

  it("attributes a nested module's file to the nested dir, not its parent", () => {
    const nested: ModuleGraph = {
      ...graph,
      houseModuleDirs: ["modules/net", "modules/net/subnet"],
    };
    expect(isInHouseModule("modules/net/subnet/main.tf", nested)?.dir).toBe("modules/net/subnet");
  });
});

describe("parseModuleInterface", () => {
  it("parses variables (type, description, required) and outputs", () => {
    const hcl = `
      variable "bucket_name" {
        description = "The bucket name"
        type        = string
      }
      variable "tags" {
        type    = map(string)
        default = {}
      }
      variable "retention_in_days" {
        type = number
        default = 30
        validation {
          condition     = var.retention_in_days > 0
          error_message = "must be positive"
        }
      }
      output "arn" {
        description = "The bucket ARN"
        value       = aws_s3_bucket.this.arn
      }`;
    const iface = parseModuleInterface(hcl);
    expect(iface.variables).toEqual([
      { name: "bucket_name", type: "string", description: "The bucket name", required: true },
      { name: "tags", type: "map(string)", description: null, required: false },
      { name: "retention_in_days", type: "number", description: null, required: false },
    ]);
    expect(iface.outputs).toEqual([{ name: "arn", description: "The bucket ARN" }]);
  });

  it("brace-matches a variable with a nested validation/object type", () => {
    const hcl = `variable "cfg" {
      type = object({ name = string, size = number })
      default = { name = "x", size = 1 }
    }`;
    const iface = parseModuleInterface(hcl);
    expect(iface.variables).toHaveLength(1);
    expect(iface.variables[0]).toMatchObject({ name: "cfg", required: false });
    expect(iface.variables[0]!.type).toContain("object(");
  });

  it("returns empty for HCL with no variables/outputs", () => {
    expect(parseModuleInterface('resource "aws_s3_bucket" "b" {}')).toEqual({
      variables: [],
      outputs: [],
    });
  });

  it("keeps a variable REQUIRED when only a nested object field is named `default`", () => {
    // regression: a `default = string` FIELD inside `object({…})` must not be
    // mistaken for the variable's `default` attribute (which would mark it optional).
    const hcl = `variable "x" {
      type = object({
        enabled = bool
        default = string
      })
    }`;
    expect(parseModuleInterface(hcl).variables[0]).toMatchObject({ name: "x", required: true });
  });

  it("still detects a real top-level default (including an empty object)", () => {
    const hcl = `variable "tags" {
      type    = map(string)
      default = {}
    }`;
    expect(parseModuleInterface(hcl).variables[0]!.required).toBe(false);
  });
});

describe("walkTfFiles + collectModuleGraph (recursive, multi-root)", () => {
  let root: string;

  beforeAll(() => {
    // mimic a multi-root layout: a `terraform/` root with a `core/` subdir root
    // and a `modules/cloudwatch_logs` house module.
    root = mkdtempSync(join(tmpdir(), "tf-modgraph-"));
    mkdirSync(join(root, "core"), { recursive: true });
    mkdirSync(join(root, "modules", "cloudwatch_logs"), { recursive: true });
    mkdirSync(join(root, ".terraform", "modules"), { recursive: true });
    writeFileSync(
      join(root, "api_gateway.tf"),
      `module "api_gateway_logs" { source = "./modules/cloudwatch_logs" }`,
    );
    writeFileSync(
      join(root, "core", "main.tf"),
      `module "bootstrap" { source = "git::https://github.com/x/mods.git//aws/bootstrap?ref=v1" }`,
    );
    writeFileSync(
      join(root, "modules", "cloudwatch_logs", "main.tf"),
      `resource "aws_cloudwatch_log_group" "g" {}`,
    );
    // noise that must be skipped:
    writeFileSync(
      join(root, ".terraform", "modules", "junk.tf"),
      `module "skip" { source = "./nope" }`,
    );
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("walks .tf recursively and skips cache dirs", () => {
    const files = walkTfFiles(root).sort();
    expect(files).toContain("api_gateway.tf");
    expect(files).toContain("core/main.tf");
    expect(files).toContain("modules/cloudwatch_logs/main.tf");
    expect(files.some((f) => f.startsWith(".terraform/"))).toBe(false);
  });

  it("resolves a local module dir and records its caller; classifies the git module external", () => {
    const graph = collectModuleGraph(root);
    expect(graph.localModuleDirs).toEqual([
      { dir: "modules/cloudwatch_logs", callers: ["api_gateway.tf"] },
    ]);
    expect(graph.externalCount).toBe(1); // the git bootstrap module in core/
    // a concern in the house module is fixable at source:
    expect(isInHouseModule("modules/cloudwatch_logs/main.tf", graph)?.callers).toEqual([
      "api_gateway.tf",
    ]);
  });
});

describe("dependencyOrderedModuleDirs", () => {
  const graph = (
    localModuleDirs: { dir: string; callers: string[] }[],
    modules: { source: string; declaredIn: string; kind?: string }[],
  ): ModuleGraph => ({
    localModuleDirs,
    houseModuleDirs: localModuleDirs.map((d) => d.dir),
    externalCount: 0,
    modules: modules.map((m) => ({
      name: "m",
      source: m.source,
      version: null,
      refKind: "none" as const,
      subdir: null,
      kind: (m.kind ?? "local") as ModuleGraph["modules"][number]["kind"],
      declaredIn: m.declaredIn,
    })),
  });

  it("orders a depended-on module before its dependent", () => {
    // modules/a calls ../b → a depends on b → b must be fixed first.
    const g = graph(
      [
        { dir: "modules/a", callers: [] },
        { dir: "modules/b", callers: [] },
      ],
      [{ source: "../b", declaredIn: "modules/a/main.tf" }],
    );
    expect(dependencyOrderedModuleDirs(g)).toEqual(["modules/b", "modules/a"]);
  });

  it("breaks ties between independent modules by path", () => {
    const g = graph(
      [
        { dir: "modules/z", callers: [] },
        { dir: "modules/a", callers: [] },
      ],
      [],
    );
    expect(dependencyOrderedModuleDirs(g)).toEqual(["modules/a", "modules/z"]);
  });

  it("ignores module calls declared in a root (not inside a local module)", () => {
    // the call lives in the repo root, so neither module depends on the other.
    const g = graph(
      [
        { dir: "modules/a", callers: ["main.tf"] },
        { dir: "modules/b", callers: ["main.tf"] },
      ],
      [
        { source: "./modules/a", declaredIn: "main.tf" },
        { source: "./modules/b", declaredIn: "main.tf" },
      ],
    );
    expect(dependencyOrderedModuleDirs(g)).toEqual(["modules/a", "modules/b"]);
  });

  it("attributes a block to the MOST-SPECIFIC (nested) owner module", () => {
    // a block in modules/network/subnet calls ../../shared → subnet depends on
    // shared, so shared must precede subnet (the outer modules/network must NOT
    // be credited with the edge).
    const g = graph(
      [
        { dir: "modules/network", callers: [] },
        { dir: "modules/network/subnet", callers: [] },
        { dir: "modules/shared", callers: [] },
      ],
      [{ source: "../../shared", declaredIn: "modules/network/subnet/main.tf" }],
    );
    const order = dependencyOrderedModuleDirs(g);
    expect(order.indexOf("modules/shared")).toBeLessThan(order.indexOf("modules/network/subnet"));
  });

  it("is cycle-safe (appends remaining nodes deterministically)", () => {
    const g = graph(
      [
        { dir: "modules/a", callers: [] },
        { dir: "modules/b", callers: [] },
      ],
      [
        { source: "../b", declaredIn: "modules/a/main.tf" },
        { source: "../a", declaredIn: "modules/b/main.tf" },
      ],
    );
    expect(dependencyOrderedModuleDirs(g)).toEqual(["modules/a", "modules/b"]);
  });

  it("returns an empty list for no local modules", () => {
    expect(dependencyOrderedModuleDirs(graph([], []))).toEqual([]);
  });
});

describe("splitModuleSource (query/ref edge cases)", () => {
  it("decodes a percent-encoded ref", () => {
    expect(splitModuleSource("git::https://h/r.git?ref=v%201").ref).toBe("v 1");
  });

  it("keeps a malformed percent-encoded ref verbatim", () => {
    expect(splitModuleSource("git::https://h/r.git?ref=%E0%A4%A").ref).toBe("%E0%A4%A");
  });

  it("returns a null ref for a query without ref=", () => {
    const parsed = splitModuleSource("git::https://h/r.git?depth=1");
    expect(parsed.ref).toBeNull();
    expect(parsed.base).toBe("git::https://h/r.git");
  });

  it("classifies hg:: as git-family and oci: as remote", () => {
    expect(classifyModuleSource("hg::https://h/r")).toBe("git");
    expect(classifyModuleSource("oci://registry/example/mod")).toBe("remote");
  });

  it("classifies a Windows drive path as local", () => {
    expect(classifyModuleSource("C:\\modules\\vpc")).toBe("local");
  });
});

describe("parseModuleCatalogue (name/version edge cases)", () => {
  it("derives a registry name from a host-prefixed source without a subdir", () => {
    const [m] = parseModuleCatalogue("registry.example.com/ns/netmod/aws");
    expect(m).toMatchObject({ name: "netmod", kind: "registry" });
  });

  it("derives a git name from the repo's last path segment (no subdir)", () => {
    const [m] = parseModuleCatalogue("git::https://github.com/acme/networking.git");
    expect(m).toMatchObject({ name: "networking", kind: "git", version: null });
  });

  it("accepts a >= version constraint after the source", () => {
    const [m] = parseModuleCatalogue("terraform-aws-modules/vpc/aws >= 1.2");
    expect(m).toMatchObject({ version: ">= 1.2", kind: "registry" });
  });

  it("folds non-version trailing words back into the source", () => {
    const [m] = parseModuleCatalogue("foo bar");
    expect(m).toMatchObject({ source: "foo bar", version: null, kind: "unknown" });
  });

  it("does not treat a slashed left-hand side of = as a name", () => {
    const [m] = parseModuleCatalogue("my/bad=./x");
    expect(m).toMatchObject({ source: "my/bad=./x", kind: "unknown" });
  });
});

describe("parseOrgSources", () => {
  it("collects org directives and dedupes them", () => {
    expect(parseOrgSources("org:acme,vpc=./modules/vpc\norg:acme\norg:other")).toEqual({
      orgs: ["acme", "other"],
      malformed: [],
    });
  });

  it("reports a login it will not send to the API rather than dropping it", () => {
    // Silence here is the failure mode: an operator who typed an underscore
    // gets an empty catalogue, a run that proposes no module, and nothing
    // connecting the two.
    expect(parseOrgSources("org:my_org,org:-lead,org:trail-").malformed).toEqual([
      "org:my_org",
      "org:-lead",
      "org:trail-",
    ]);
  });

  it("returns nothing for a catalogue that names no org", () => {
    expect(parseOrgSources("vpc=./modules/vpc")).toEqual({ orgs: [], malformed: [] });
    expect(parseOrgSources(undefined)).toEqual({ orgs: [], malformed: [] });
  });

  it("keeps an org directive OUT of the module entries", () => {
    // `org:acme` classifies as an `unknown` source and derives the name
    // `org_acme`, so without the exclusion the agent is handed a module whose
    // source no Terraform can resolve — and nothing fails until the refactor PR
    // is already written. A malformed one is excluded on the same prefix.
    expect(parseModuleCatalogue("org:acme,org:my_org,vpc=./modules/vpc")).toEqual([
      { name: "vpc", source: "./modules/vpc", version: null, kind: "local" },
    ]);
  });
});

describe("parseModuleBlocks (malformed HCL)", () => {
  it("stops at an unterminated module block", () => {
    expect(parseModuleBlocks('module "x" {\n  source = "./m"\n')).toEqual([]);
  });

  it("skips a module block without a source", () => {
    expect(parseModuleBlocks('module "x" {\n  for_each = local.things\n}')).toEqual([]);
  });
});

describe("parseModuleInterface (malformed HCL)", () => {
  it("stops at an unterminated variable block", () => {
    expect(parseModuleInterface('variable "x" {\n  type = string\n')).toEqual({
      variables: [],
      outputs: [],
    });
  });
});

describe("walkTfFiles (bounds)", () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tf-walk-"));
    mkdirSync(join(root, "a", "b"), { recursive: true });
    writeFileSync(join(root, "top.tf"), "");
    writeFileSync(join(root, "a", "mid.tf"), "");
    writeFileSync(join(root, "a", "b", "deep.tf"), "");
    writeFileSync(join(root, "notes.txt"), "");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("respects maxDepth", () => {
    expect(walkTfFiles(root, 0)).toEqual(["top.tf"]);
    const depth1 = walkTfFiles(root, 1).sort();
    expect(depth1).toEqual(["a/mid.tf", "top.tf"]);
  });

  it("respects the file cap", () => {
    expect(walkTfFiles(root, 8, 1)).toHaveLength(1);
  });

  it("returns nothing for an unreadable directory", () => {
    expect(walkTfFiles(join(root, "does-not-exist"))).toEqual([]);
  });

  // A gap that is not there is as much a lie as a gap that is hidden: the whole
  // point of reporting truncation is that a caller can disclaim the files it
  // never opened, and a tree that ends exactly ON the cap has no such files.
  it("reports truncation only when the cap actually refused something", () => {
    const onTheBoundary = walkFilesBySuffixDetailed(root, ".tf", 8, 3);
    expect(onTheBoundary.files).toHaveLength(3);
    expect(onTheBoundary.truncated).toBeNull();

    const cutShort = walkFilesBySuffixDetailed(root, ".tf", 8, 2);
    expect(cutShort.files).toHaveLength(2);
    expect(cutShort.truncated).toEqual({ reason: "file-cap", cap: 2, maxDepth: 8 });
  });
});

describe("module tools + fs helpers", () => {
  let root: string;
  let emptyRoot: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tf-modtools-"));
    emptyRoot = mkdtempSync(join(tmpdir(), "tf-modtools-empty-"));
    mkdirSync(join(root, "modules", "cloudwatch_logs"), { recursive: true });
    mkdirSync(join(root, "modules", "extra"), { recursive: true });
    writeFileSync(join(root, "modules", "extra", "main.tf"), 'resource "aws_sns_topic" "t" {}');
    writeFileSync(
      join(root, "main.tf"),
      `module "logs" { source = "./modules/cloudwatch_logs" }
module "extra" { source = "./modules/extra" }
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.0"
}`,
    );
    writeFileSync(
      join(root, "modules", "cloudwatch_logs", "variables.tf"),
      `variable "name" {
  type        = string
  description = "log group name"
}
variable "retention" {
  type    = number
  default = 30
}
output "arn" {
  description = "log group arn"
  value       = aws_cloudwatch_log_group.g.arn
}`,
    );
    writeFileSync(join(root, "modules", "cloudwatch_logs", "README.md"), "not terraform");
    // a directory named like a .tf file — collectModuleInterface must skip it
    mkdirSync(join(root, "modules", "cloudwatch_logs", "trap.tf"));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
  });

  describe("moduleDirExists", () => {
    it("is true for an existing directory and false otherwise", () => {
      expect(moduleDirExists(root, "modules/cloudwatch_logs")).toBe(true);
      expect(moduleDirExists(root, "modules/nope")).toBe(false);
      expect(moduleDirExists(root, "main.tf")).toBe(false); // a file, not a dir
    });
  });

  describe("collectModuleInterface", () => {
    it("parses the interface from a module dir, skipping unreadable .tf entries", () => {
      const iface = collectModuleInterface(root, "modules/cloudwatch_logs");
      expect(iface.variables.map((v) => v.name)).toEqual(["name", "retention"]);
      expect(iface.outputs).toEqual([{ name: "arn", description: "log group arn" }]);
    });

    it("returns an empty interface for a missing dir", () => {
      expect(collectModuleInterface(root, "modules/nope")).toEqual({
        variables: [],
        outputs: [],
      });
    });

    it("reads the cwd itself when moduleDir is empty", () => {
      const iface = collectModuleInterface(join(root, "modules", "cloudwatch_logs"), "");
      expect(iface.variables).toHaveLength(2);
    });

    it("follows a module dir linked inside the workspace, and not one linked out of it", () => {
      // junctions need no privilege on Windows, so this runs on every platform
      const ws = mkdtempSync(join(tmpdir(), "tf-modtools-link-"));
      const outside = mkdtempSync(join(tmpdir(), "tf-modtools-outside-"));
      try {
        mkdirSync(join(ws, "shared"));
        writeFileSync(join(ws, "shared", "main.tf"), 'variable "kept" {}');
        writeFileSync(join(outside, "main.tf"), 'variable "leaked" {}');
        symlinkSync(join(ws, "shared"), join(ws, "inside"), "junction");
        symlinkSync(outside, join(ws, "escape"), "junction");
        expect(collectModuleInterface(ws, "inside").variables.map((v) => v.name)).toEqual(["kept"]);
        expect(collectModuleInterface(ws, "escape")).toEqual({ variables: [], outputs: [] });
      } finally {
        rmSync(ws, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "skips a .tf file that is a link out of the workspace",
      () => {
        const ws = mkdtempSync(join(tmpdir(), "tf-modtools-link-"));
        const outside = mkdtempSync(join(tmpdir(), "tf-modtools-outside-"));
        try {
          mkdirSync(join(ws, "mod"));
          writeFileSync(join(ws, "mod", "main.tf"), 'variable "kept" {}');
          writeFileSync(join(outside, "secret.tf"), 'variable "leaked" {}');
          symlinkSync(join(outside, "secret.tf"), join(ws, "mod", "z.tf"));
          expect(collectModuleInterface(ws, "mod").variables.map((v) => v.name)).toEqual(["kept"]);
        } finally {
          rmSync(ws, { recursive: true, force: true });
          rmSync(outside, { recursive: true, force: true });
        }
      },
    );
  });

  describe("readTextWithinCwd", () => {
    it("reads a workspace file and skips (null) an escape, a missing file and one over the cap", () => {
      writeFileSync(join(root, "within.txt"), "content");
      expect(readTextWithinCwd(root, "within.txt")).toBe("content");
      expect(readTextWithinCwd(root, join(root, "within.txt"))).toBe("content");
      expect(readTextWithinCwd(root, "within.txt", 3)).toBeNull();
      expect(readTextWithinCwd(root, "missing.txt")).toBeNull();
      expect(readTextWithinCwd(join(root, "modules"), "../within.txt")).toBeNull();
      // a directory is not a regular file
      expect(readTextWithinCwd(root, "modules")).toBeNull();
    });
  });

  describe("ListModulesTool", () => {
    it("combines the catalogue with discovered house modules", async () => {
      const ctx = makeCtx({
        cwd: root,
        moduleCatalogue: "vpc=terraform-aws-modules/vpc/aws ~> 5.0",
      });
      const result = await runTool(ListModulesTool(ctx), {});

      const text = result.content[0].text;
      expect(result.isError).toBeUndefined();
      expect(text).toContain("configured: true");
      expect(text).toContain("terraform-aws-modules/vpc/aws");
      expect(text).toContain("modules/cloudwatch_logs");
      expect(text).toContain("exists: true");
      expect(text).toContain("Prefer these modules");
    });

    it("falls back to the no-catalogue note when nothing is configured or discovered", async () => {
      const result = await runTool(ListModulesTool(makeCtx({ cwd: emptyRoot })), {});

      const text = result.content[0].text;
      expect(text).toContain("configured: false");
      expect(text).toContain("No catalogue or house modules");
    });
  });

  describe("TerraformModuleGraphTool", () => {
    it("returns the classified blocks, local dirs, and dependency order", async () => {
      const result = await runTool(TerraformModuleGraphTool(makeCtx({ cwd: root })), {});

      const text = result.content[0].text;
      expect(result.isError).toBeUndefined();
      expect(text).toContain("ok: true");
      expect(text).toContain("declared_in");
      expect(text).toContain("main.tf");
      expect(text).toContain("external_module_count: 1");
      expect(text).toContain("modules/cloudwatch_logs");
    });
  });

  describe("TerraformModuleInterfaceTool", () => {
    it("reports the module's variables, outputs, and required inputs", async () => {
      const result = await runTool(TerraformModuleInterfaceTool(makeCtx({ cwd: root })), {
        module_dir: "modules/cloudwatch_logs",
      });

      const text = result.content[0].text;
      expect(result.isError).toBeUndefined();
      expect(text).toContain("ok: true");
      expect(text).toContain("module_dir: modules/cloudwatch_logs");
      expect(text).toContain("required_variables[1]: name");
      expect(text).toContain("arn");
    });
  });

  describe("readTextCapped", () => {
    it("reads a normal file and skips (null) a file over the byte cap", () => {
      const small = join(root, "small.txt");
      const big = join(root, "big.txt");
      writeFileSync(small, "content");
      writeFileSync(big, "x".repeat(2048));
      expect(readTextCapped(small)).toBe("content");
      // a 2 KiB file with a 1 KiB cap is skipped like an unreadable one —
      // this is the OOM guard for hostile multi-GB `.tf`/feed files
      expect(readTextCapped(big, 1024)).toBeNull();
      expect(readTextCapped(join(root, "missing.txt"))).toBeNull();
    });

    it("skips oversize .tf files during module-graph collection instead of reading them", () => {
      const capRoot = mkdtempSync(join(tmpdir(), "tf-cap-"));
      try {
        writeFileSync(join(capRoot, "ok.tf"), 'module "a" { source = "./modules/a" }');
        // over the per-file cap: its module block must NOT appear in the graph
        writeFileSync(
          join(capRoot, "huge.tf"),
          `module "evil" { source = "./modules/evil" }\n${"#".repeat(6 * 1024 * 1024)}`,
        );
        const graph = collectModuleGraph(capRoot);
        expect(graph.modules.map((m) => m.name)).toEqual(["a"]);
      } finally {
        rmSync(capRoot, { recursive: true, force: true });
      }
    });
  });
});
describe("classifyRef — what a `?ref=` actually points at", () => {
  it.each([
    // decidable outright
    [null, "none"],
    ["", "none"],
    ["9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c", "sha"],
    ["9f8e7d6", "sha"],
    ["refs/heads/release-2024", "branch"],
    ["refs/tags/release-2024", "tag"],
    // decidable by convention
    ["main", "branch"],
    ["MASTER", "branch"],
    ["develop", "branch"],
    ["latest", "branch"],
    ["v1", "tag"],
    ["v1.2.0", "tag"],
    ["1.2.3", "tag"],
    ["v2.0.0-rc.1", "tag"],
    ["v2.0.0+build.5", "tag"],
    // the real-world monorepo form: one repo, one tag series per component
    ["kms-v0.1.0", "tag"],
    ["aws/kms/v0.1.0", "tag"],
    // NOT decidable — and therefore never guessed
    ["release-2024", "unknown"],
    ["vnext", "unknown"],
    ["feature/add-kms", "unknown"],
    ["abc123", "unknown"], // 6 chars: below git's own abbreviation floor
  ])("%s → %s", (ref, expected) => {
    expect(classifyRef(ref)).toBe(expected);
  });

  it("never reports an unrecognised ref as a pin", () => {
    // The safe direction, and the one that matters: the cost of `unknown` is a
    // reviewer looking at a line that turns out to be fine. The cost of the
    // opposite is a signed bundle asserting a supply-chain claim that is false.
    for (const ref of ["release-2024", "feature/x", "vnext", "prod"]) {
      expect(["unknown", "branch"]).toContain(classifyRef(ref));
    }
  });
});

describe("isExactVersion — a registry constraint that admits one version", () => {
  it.each([
    ["5.1.2", true],
    ["= 5.1.2", true],
    ["=5.1.2", true],
    ["5.1.2-rc.1", true],
    ["~> 5.0", false],
    [">= 5.1.2", false],
    ["< 6.0.0", false],
    [">= 5.0, < 6.0", false],
    ["5.1", false],
    [null, false],
    ["", false],
  ])("%s → %s", (version, expected) => {
    expect(isExactVersion(version)).toBe(expected);
  });
});

/**
 * The skip list is a refusal to analyse whatever is inside those directories, so
 * it is guarded from BOTH sides: it must cover the tool caches that make a mixed
 * repo slow, and it must not cover any name a human might have chosen for real
 * Terraform. The second half is the one worth having a test for — over-skipping
 * loses findings and nothing else in the suite would notice.
 */
describe("walk skip list", () => {
  function treeWith(dirs: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "iw-skip-"));
    for (const d of dirs) {
      mkdirSync(join(root, d), { recursive: true });
      writeFileSync(join(root, d, "main.tf"), 'resource "aws_s3_bucket" "b" {}\n');
    }
    return root;
  }

  it("does not descend into tool caches and dependency trees", () => {
    const noise = [
      "__pycache__",
      ".pytest_cache",
      ".mypy_cache",
      ".ruff_cache",
      ".tox",
      "node_modules",
      ".venv",
      ".git",
      ".terraform",
      ".next",
      ".gradle",
      "cdk.out",
    ];
    expect(walkTfFiles(treeWith(noise))).toEqual([]);
  });

  it("still walks directories whose names merely LOOK generated", () => {
    // Every one of these is a plausible home for hand-written Terraform —
    // `env/prod/main.tf` is among the most common estate layouts there is, and
    // modules do get vendored into `vendor/`. Skipping them to make a walk
    // faster would silently stop analysing real code.
    const real = ["env", "dist", "build", "out", "target", "vendor", "modules", "lib", "src"];
    const found = walkTfFiles(treeWith(real));
    expect(found.sort()).toEqual(real.map((d) => `${d}/main.tf`).sort());
  });
});
