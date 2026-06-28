import { afterEach, describe, expect, it, vi } from "vitest";

// Unwrap the ToolResult envelope so tests assert on the raw object a tool
// returns instead of decoding the encoded MCP text content.
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import { fetchModuleDetail, searchRegistryModules } from "#app/mcp/terraform/registry";
import { TerraformModuleLookupTool, TerraformModuleSearchTool } from "#app/mcp/terraform/tools";

function makeCtx(): LocalToolContext {
  return {
    payload: { cwd: "/repo" },
    toolState: {},
    tmpdir: "/tmp",
  } as unknown as LocalToolContext;
}

/** stub global fetch with a per-URL dispatcher returning JSON bodies. */
function stubFetch(dispatch: (url: string) => { status: number; body?: unknown } | "reject") {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const result = dispatch(String(input));
      if (result === "reject") throw new Error("network down");
      return {
        ok: result.status >= 200 && result.status < 300,
        status: result.status,
        json: async () => result.body,
      } as Response;
    }),
  );
}

function moduleDetailBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: "terraform-aws-modules/vpc/aws/5.8.1",
    source: "terraform-aws-modules/vpc/aws",
    version: "5.8.1",
    description: "AWS VPC Terraform module",
    verified: true,
    downloads: 12345,
    published_at: "2024-01-01T00:00:00Z",
    root: {
      inputs: [
        { name: "name", type: "string", description: "VPC name", required: true },
        { name: "cidr", type: "string", description: "CIDR block", default: "10.0.0.0/16" },
        { name: "azs", type: "list(string)", description: "AZs" },
      ],
      outputs: [{ name: "vpc_id", description: "The VPC id" }, { name: "private_subnets" }],
      provider_dependencies: [
        { namespace: "hashicorp", name: "aws", source: "hashicorp/aws", version: ">= 5.0" },
      ],
    },
    ...overrides,
  };
}

function searchBody(addresses: string[]): unknown {
  return {
    modules: addresses.map((id) => {
      const [namespace, name, provider] = id.split("/");
      return {
        id: `${id}/1.0.0`,
        namespace,
        name,
        provider,
        version: "1.0.0",
        description: `${name} module`,
        downloads: 10,
        verified: false,
      };
    }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchModuleDetail", () => {
  it("reads the latest module interface from the v1 endpoint", async () => {
    stubFetch((url) => {
      expect(url).toBe("https://registry.terraform.io/v1/modules/terraform-aws-modules/vpc/aws");
      return { status: 200, body: moduleDetailBody() };
    });

    const { status, module } = await fetchModuleDetail("terraform-aws-modules/vpc/aws");

    expect(status).toBe("ok");
    expect(module).toMatchObject({
      source: "terraform-aws-modules/vpc/aws",
      version: "5.8.1",
      verified: true,
      provider_dependencies: ["hashicorp/aws"],
    });
    // no default + no explicit flag → required; default present → optional.
    expect(module?.inputs).toEqual([
      { name: "name", type: "string", description: "VPC name", default: null, required: true },
      {
        name: "cidr",
        type: "string",
        description: "CIDR block",
        default: "10.0.0.0/16",
        required: false,
      },
      { name: "azs", type: "list(string)", description: "AZs", default: null, required: true },
    ]);
    expect(module?.outputs).toEqual([
      { name: "vpc_id", description: "The VPC id" },
      { name: "private_subnets", description: null },
    ]);
  });

  it("pins the URL to a specific version when given", async () => {
    stubFetch((url) => {
      expect(url).toBe(
        "https://registry.terraform.io/v1/modules/terraform-aws-modules/vpc/aws/5.0.0",
      );
      return { status: 200, body: moduleDetailBody({ version: "5.0.0" }) };
    });
    await expect(
      fetchModuleDetail("terraform-aws-modules/vpc/aws", { version: "5.0.0" }),
    ).resolves.toMatchObject({ status: "ok", module: { version: "5.0.0" } });
  });

  it("strips the default registry host and rejects other hosts", async () => {
    stubFetch((url) => {
      expect(url).toContain("/v1/modules/terraform-aws-modules/vpc/aws");
      return { status: 200, body: moduleDetailBody() };
    });
    await expect(
      fetchModuleDetail("registry.terraform.io/terraform-aws-modules/vpc/aws"),
    ).resolves.toMatchObject({ status: "ok" });
    await expect(fetchModuleDetail("app.terraform.io/acme/vpc/aws")).resolves.toEqual({
      status: "unsupported_source",
      module: null,
    });
  });

  it("maps 404 / network failure / bad body to a status with no module", async () => {
    stubFetch(() => ({ status: 404 }));
    await expect(fetchModuleDetail("acme/gone/aws")).resolves.toMatchObject({
      status: "not_found",
      module: null,
    });
    stubFetch(() => "reject");
    await expect(fetchModuleDetail("acme/vpc/aws")).resolves.toMatchObject({ status: "error" });
    stubFetch(() => ({ status: 200, body: { unexpected: true } }));
    await expect(fetchModuleDetail("acme/vpc/aws")).resolves.toMatchObject({ status: "error" });
  });
});

describe("searchRegistryModules", () => {
  it("builds the search URL with query, clamped limit, and filters", async () => {
    stubFetch((url) => {
      const parsed = new URL(url);
      expect(parsed.pathname).toBe("/v1/modules/search");
      expect(parsed.searchParams.get("q")).toBe("vpc");
      expect(parsed.searchParams.get("limit")).toBe("25");
      expect(parsed.searchParams.get("namespace")).toBe("acme");
      expect(parsed.searchParams.get("verified")).toBe("true");
      return { status: 200, body: searchBody(["acme/vpc/aws", "acme/network/aws"]) };
    });

    const result = await searchRegistryModules({
      query: "vpc",
      namespace: "acme",
      verified: true,
      limit: 999,
    });

    expect(result.status).toBe("ok");
    expect(result.limit).toBe(25);
    expect(result.modules).toEqual([
      {
        address: "acme/vpc/aws",
        version: "1.0.0",
        description: "vpc module",
        downloads: 10,
        verified: false,
      },
      {
        address: "acme/network/aws",
        version: "1.0.0",
        description: "network module",
        downloads: 10,
        verified: false,
      },
    ]);
  });

  it("clamps a non-positive limit up to 1 and omits absent filters", async () => {
    stubFetch((url) => {
      const parsed = new URL(url);
      expect(parsed.searchParams.get("limit")).toBe("1");
      expect(parsed.searchParams.has("namespace")).toBe(false);
      expect(parsed.searchParams.has("verified")).toBe(false);
      return { status: 200, body: searchBody(["acme/vpc/aws"]) };
    });
    await expect(searchRegistryModules({ query: "vpc", limit: 0 })).resolves.toMatchObject({
      status: "ok",
      limit: 1,
    });
  });

  it("degrades to an error status on a network failure", async () => {
    stubFetch(() => "reject");
    await expect(searchRegistryModules({ query: "vpc" })).resolves.toEqual({
      status: "error",
      modules: [],
      limit: 10,
    });
  });
});

describe("TerraformModuleLookupTool", () => {
  it("returns the ok envelope with required/optional inputs split out", async () => {
    stubFetch(() => ({ status: 200, body: moduleDetailBody() }));
    const fn = TerraformModuleLookupTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({ source: "terraform-aws-modules/vpc/aws" });

    expect(result).toMatchObject({
      ok: true,
      source: "terraform-aws-modules/vpc/aws",
      version: "5.8.1",
      inputs_total: 3,
      required_inputs: [
        { name: "name", required: true },
        { name: "azs", required: true },
      ],
      optional_inputs: [{ name: "cidr", type: "string", default: "10.0.0.0/16" }],
    });
  });

  it("returns the module_not_found skip envelope on a 404", async () => {
    stubFetch(() => ({ status: 404 }));
    const fn = TerraformModuleLookupTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ source: "acme/gone/aws" })).resolves.toMatchObject({
      ok: false,
      code: "module_not_found",
    });
  });

  it("rejects a non-public registry address with unsupported_source", async () => {
    stubFetch(() => {
      throw new Error("no fetch expected for an unsupported source");
    });
    const fn = TerraformModuleLookupTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ source: "app.terraform.io/acme/vpc/aws" })).resolves.toMatchObject({
      ok: false,
      code: "unsupported_source",
    });
  });

  it("returns the registry_unreachable skip envelope on a network failure", async () => {
    stubFetch(() => "reject");
    const fn = TerraformModuleLookupTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ source: "acme/vpc/aws" })).resolves.toMatchObject({
      ok: false,
      code: "registry_unreachable",
    });
  });
});

describe("TerraformModuleSearchTool", () => {
  it("returns the ok envelope with ranked modules", async () => {
    stubFetch(() => ({ status: 200, body: searchBody(["acme/vpc/aws"]) }));
    const fn = TerraformModuleSearchTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({ query: "vpc", namespace: "acme" });

    expect(result).toMatchObject({
      ok: true,
      query: "vpc",
      namespace: "acme",
      result_count: 1,
      modules: [{ address: "acme/vpc/aws", version: "1.0.0" }],
    });
  });

  it("returns the registry_unreachable skip envelope on a network failure", async () => {
    stubFetch(() => "reject");
    const fn = TerraformModuleSearchTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ query: "vpc" })).resolves.toMatchObject({
      ok: false,
      code: "registry_unreachable",
    });
  });
});
