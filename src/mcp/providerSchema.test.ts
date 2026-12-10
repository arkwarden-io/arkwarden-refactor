import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _clearProviderSchemaCache,
  loadProvidersSchema,
  parseProvidersSchema,
  unknownArgsForResource,
} from "#app/mcp/providerSchema";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";

// the tool's absolute path comes from the real PATH, outside the checkout (workspaceTool.ts): here
// the name stands for "found", so the dispatch below can key on it
const workspaceToolMock = vi.hoisted(() => vi.fn((name: string): string | undefined => name));
vi.mock("#app/mcp/workspaceTool", () => ({ workspaceToolBinary: workspaceToolMock }));

const cp = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: cp.spawnSync };
});
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

afterEach(() => {
  resetTreeTrust();
  _clearProviderSchemaCache();
  cp.spawnSync.mockReset();
});

describe("loadProvidersSchema", () => {
  it("never starts terraform on an untrusted tree: `providers schema` runs the tree's providers", () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    expect(loadProvidersSchema("/work/fork")).toBeNull();
    expect(cp.spawnSync).not.toHaveBeenCalled();
  });

  describe("per root", () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    it("reads the schema of an initialised directory on a trusted tree", () => {
      const dir = mkdtempSync(join(tmpdir(), "schema-top-"));
      dirs.push(dir);
      mkdirSync(join(dir, ".terraform"));
      cp.spawnSync.mockReturnValue({ status: 0, stdout: SCHEMA, stderr: "" });
      expect(loadProvidersSchema(dir)?.has("aws_s3_bucket")).toBe(true);
      expect(cp.spawnSync).toHaveBeenCalledWith(
        "terraform",
        ["providers", "schema", "-json"],
        expect.objectContaining({ cwd: dir }),
      );
    });

    it("does not start terraform in a directory that was never initialised", () => {
      const dir = mkdtempSync(join(tmpdir(), "schema-cold-"));
      dirs.push(dir);
      writeFileSync(join(dir, "main.tf"), 'provider "aws" {}\n');
      expect(loadProvidersSchema(dir)).toBeNull();
      expect(cp.spawnSync).not.toHaveBeenCalled();
    });

    /** a scan directory whose roots are the subdirectories `a` and `b` */
    function scanDir(): string {
      const dir = mkdtempSync(join(tmpdir(), "schema-roots-"));
      dirs.push(dir);
      for (const root of ["a", "b"]) {
        mkdirSync(join(dir, root));
        writeFileSync(join(dir, root, "main.tf"), 'provider "aws" {}\n');
        mkdirSync(join(dir, root, ".terraform"));
        writeFileSync(join(dir, root, ".terraform.lock.hcl"), `# ${root}\n`);
      }
      return dir;
    }

    const cwdsOfCalls = (): string[] =>
      cp.spawnSync.mock.calls.map((c) => (c[2] as { cwd: string }).cwd);

    it("loads the schema in each root, not in the scan directory, and merges them", () => {
      const dir = scanDir();
      cp.spawnSync.mockImplementation((_cmd: string, _args: string[], opts: { cwd: string }) => ({
        status: 0,
        stdout: opts.cwd.endsWith("/a") ? SCHEMA : SCHEMA_B,
        stderr: "",
      }));
      const schema = loadProvidersSchema(dir);
      expect(cwdsOfCalls().sort()).toEqual([join(dir, "a"), join(dir, "b")]);
      expect(schema?.has("aws_s3_bucket")).toBe(true);
      expect(schema?.has("azurerm_resource_group")).toBe(true);
    });

    it("does not treat an empty schema (a root that was never initialised) as available", () => {
      const dir = scanDir();
      cp.spawnSync.mockReturnValue({ status: 0, stdout: '{"format_version":"1.0"}', stderr: "" });
      expect(loadProvidersSchema(dir)).toBeNull();
    });

    it("never caches a miss: the same call works once the root has been initialised", () => {
      const dir = scanDir();
      cp.spawnSync.mockReturnValue({ status: 0, stdout: '{"format_version":"1.0"}', stderr: "" });
      expect(loadProvidersSchema(dir)).toBeNull();
      cp.spawnSync.mockReturnValue({ status: 0, stdout: SCHEMA, stderr: "" });
      expect(loadProvidersSchema(dir)?.has("aws_s3_bucket")).toBe(true);
    });

    it("reads each root once while its init is unchanged", () => {
      const dir = scanDir();
      cp.spawnSync.mockReturnValue({ status: 0, stdout: SCHEMA, stderr: "" });
      loadProvidersSchema(dir);
      loadProvidersSchema(dir);
      expect(cp.spawnSync).toHaveBeenCalledTimes(2); // a and b, once each
    });

    it("reads a root again when its lock file changes (a provider bump)", () => {
      const dir = scanDir();
      cp.spawnSync.mockReturnValue({ status: 0, stdout: SCHEMA, stderr: "" });
      loadProvidersSchema(dir);
      writeFileSync(join(dir, "a", ".terraform.lock.hcl"), 'provider "aws" { version = "6.0.0" }');
      loadProvidersSchema(dir);
      expect(cwdsOfCalls().filter((c) => c === join(dir, "a"))).toHaveLength(2);
      expect(cwdsOfCalls().filter((c) => c === join(dir, "b"))).toHaveLength(1);
    });

    it("still answers from the roots that could be read when one cannot", () => {
      const dir = scanDir();
      cp.spawnSync.mockImplementation((_cmd: string, _args: string[], opts: { cwd: string }) =>
        opts.cwd.endsWith("/a")
          ? { status: 1, stdout: "", stderr: "init required" }
          : { status: 0, stdout: SCHEMA_B, stderr: "" },
      );
      const schema = loadProvidersSchema(dir);
      expect(schema?.has("azurerm_resource_group")).toBe(true);
      expect(schema?.has("aws_s3_bucket")).toBe(false);
    });
  });
});

const SCHEMA_B = JSON.stringify({
  format_version: "1.0",
  provider_schemas: {
    "registry.terraform.io/hashicorp/azurerm": {
      resource_schemas: {
        azurerm_resource_group: { block: { attributes: { name: {}, location: {} } } },
      },
    },
  },
});

const SCHEMA = JSON.stringify({
  format_version: "1.0",
  provider_schemas: {
    "registry.terraform.io/hashicorp/aws": {
      resource_schemas: {
        aws_s3_bucket: {
          block: {
            attributes: { bucket: {}, acl: {}, tags: {} },
            block_types: { versioning: {}, logging: {} },
          },
        },
        aws_instance: {
          block: {
            attributes: { ami: {}, instance_type: {} },
            block_types: { metadata_options: {} },
          },
        },
      },
    },
  },
});

describe("parseProvidersSchema", () => {
  it("maps each resource type to its attributes and nested blocks", () => {
    const schema = parseProvidersSchema(SCHEMA);
    const bucket = schema.get("aws_s3_bucket")!;
    expect([...bucket.attributes].sort()).toEqual(["acl", "bucket", "tags"]);
    expect([...bucket.blocks].sort()).toEqual(["logging", "versioning"]);
    expect(schema.get("aws_instance")!.blocks.has("metadata_options")).toBe(true);
  });

  it("tolerates empty / malformed input", () => {
    expect(parseProvidersSchema("").size).toBe(0);
    expect(parseProvidersSchema("not json").size).toBe(0);
    expect(parseProvidersSchema(JSON.stringify({})).size).toBe(0);
  });

  it("merges resource schemas across multiple providers", () => {
    const merged = JSON.stringify({
      provider_schemas: {
        "registry.terraform.io/hashicorp/aws": {
          resource_schemas: { aws_s3_bucket: { block: { attributes: { bucket: {} } } } },
        },
        "registry.terraform.io/hashicorp/random": {
          resource_schemas: { random_id: { block: { attributes: { byte_length: {} } } } },
        },
      },
    });
    const schema = parseProvidersSchema(merged);
    expect(schema.has("aws_s3_bucket")).toBe(true);
    expect(schema.has("random_id")).toBe(true);
  });
});

describe("unknownArgsForResource", () => {
  const schema = parseProvidersSchema(SCHEMA);

  it("accepts valid attributes and nested blocks", () => {
    expect(
      unknownArgsForResource(schema, "aws_s3_bucket", ["bucket", "acl", "versioning"]),
    ).toEqual({
      unknownResourceType: false,
      unknown: [],
    });
  });

  it("flags an argument that does not exist for the resource (would break plan)", () => {
    // `server_side_encryption_configuration` is inline-deprecated on aws v5 → not in schema.
    expect(
      unknownArgsForResource(schema, "aws_s3_bucket", [
        "bucket",
        "server_side_encryption_configuration",
      ]),
    ).toEqual({ unknownResourceType: false, unknown: ["server_side_encryption_configuration"] });
  });

  it("reports an unknown resource type rather than guessing", () => {
    expect(unknownArgsForResource(schema, "aws_not_a_real_type", ["x"]).unknownResourceType).toBe(
      true,
    );
  });
});
