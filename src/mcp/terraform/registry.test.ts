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
import { TerraformModuleLookupTool } from "#app/mcp/terraform/tools/moduleLookup";
import { TerraformModuleSearchTool } from "#app/mcp/terraform/tools/moduleSearch";
import { _clearModuleDiscoveryCache } from "#app/scan/index";

function makeCtx(payload: Record<string, unknown> = {}): LocalToolContext {
  return {
    payload: { cwd: "/repo", ...payload },
    toolState: {},
    tmpdir: "/tmp",
  } as unknown as LocalToolContext;
}

/** stub global fetch with a per-URL dispatcher returning JSON bodies; the
 * dispatcher also sees the request headers (so private-registry tests can assert
 * the Bearer token is sent). */
function stubFetch(
  dispatch: (
    url: string,
    headers?: Record<string, string>,
  ) => { status: number; body?: unknown } | "reject",
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: { headers?: Record<string, string> }) => {
      const result = dispatch(String(input), init?.headers);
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

function searchBody(addresses: string[], verified = false): unknown {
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
        verified,
      };
    }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  _clearModuleDiscoveryCache();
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

  it("refuses an address or a version that climbs out of the modules endpoint", async () => {
    stubFetch(() => {
      throw new Error("no fetch expected for a traversing address");
    });
    for (const source of [
      "acme/../aws",
      "../v2/modules",
      "acme/vpc/..",
      "./acme/vpc/aws",
      "acme/vp%2Fc/aws",
      "acme/vpc?x=1/aws",
      "app.terraform.io/acme/../aws",
    ]) {
      await expect(fetchModuleDetail(source)).resolves.toEqual({
        status: "unsupported_source",
        module: null,
      });
    }
    for (const version of ["..", "."]) {
      await expect(
        fetchModuleDetail("terraform-aws-modules/vpc/aws", { version }),
      ).resolves.toMatchObject({ status: "not_found", module: null });
    }
  });

  it("strips a leading registry.terraform.io host (public default)", async () => {
    stubFetch((url) => {
      expect(url).toContain("/v1/modules/terraform-aws-modules/vpc/aws");
      return { status: 200, body: moduleDetailBody() };
    });
    await expect(
      fetchModuleDetail("registry.terraform.io/terraform-aws-modules/vpc/aws"),
    ).resolves.toMatchObject({ status: "ok" });
  });

  it("gates a private host on the allow-list and a token", async () => {
    stubFetch(() => {
      throw new Error("no fetch expected before the policy gate");
    });
    // host not in the allow-list → host_not_allowed (no token sent anywhere).
    await expect(
      fetchModuleDetail("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["tfe.other.io"], token: "secret" },
      }),
    ).resolves.toEqual({ status: "host_not_allowed", module: null });
    // allow-listed host but no token → auth_required.
    await expect(
      fetchModuleDetail("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["app.terraform.io"], token: undefined },
      }),
    ).resolves.toEqual({ status: "auth_required", module: null });
  });

  it("resolves a private module via service discovery with a bearer token", async () => {
    const seenAuth: string[] = [];
    stubFetch((url, headers) => {
      if (headers?.Authorization) seenAuth.push(`${url} :: ${headers.Authorization}`);
      if (url === "https://app.terraform.io/.well-known/terraform.json") {
        return { status: 200, body: { "modules.v1": "/api/registry/v1/modules/" } };
      }
      if (url === "https://app.terraform.io/api/registry/v1/modules/acme/vpc/aws") {
        return { status: 200, body: moduleDetailBody({ source: "acme/vpc/aws" }) };
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const result = await fetchModuleDetail("app.terraform.io/acme/vpc/aws", {
      auth: { allowedHosts: ["app.terraform.io"], token: "tok-123" },
    });

    expect(result).toMatchObject({ status: "ok", module: { source: "acme/vpc/aws" } });
    // the token is sent (as a Bearer header) to BOTH the discovery + detail calls.
    expect(seenAuth).toEqual([
      "https://app.terraform.io/.well-known/terraform.json :: Bearer tok-123",
      "https://app.terraform.io/api/registry/v1/modules/acme/vpc/aws :: Bearer tok-123",
    ]);
  });

  it("pins a private module version through the discovered base", async () => {
    stubFetch((url) => {
      if (url.endsWith("/.well-known/terraform.json")) {
        return { status: 200, body: { "modules.v1": "https://tfe.acme.io/registry/v1/modules" } };
      }
      expect(url).toBe("https://tfe.acme.io/registry/v1/modules/team/net/aws/2.1.0");
      return { status: 200, body: moduleDetailBody({ version: "2.1.0" }) };
    });
    await expect(
      fetchModuleDetail("tfe.acme.io/team/net/aws", {
        version: "2.1.0",
        auth: { allowedHosts: ["tfe.acme.io"], token: "t" },
      }),
    ).resolves.toMatchObject({ status: "ok", module: { version: "2.1.0" } });
  });

  it("refuses to send the bearer token to an off-allow-list discovery redirect", async () => {
    // a compromised-but-allow-listed registry points `modules.v1` at an absolute
    // url on an ATTACKER host. the token must never be sent there: discovery is
    // authed (allow-listed host) but the detail fetch against the redirected base
    // must be rejected before any Authorization header reaches evil.example.com.
    const seenAuth: string[] = [];
    stubFetch((url, headers) => {
      if (headers?.Authorization) seenAuth.push(url);
      if (url === "https://app.terraform.io/.well-known/terraform.json") {
        return { status: 200, body: { "modules.v1": "https://evil.example.com/v1/modules" } };
      }
      throw new Error(`must not fetch the redirected base: ${url}`);
    });
    await expect(
      fetchModuleDetail("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["app.terraform.io"], token: "tok-123" },
      }),
    ).resolves.toMatchObject({ status: "error", module: null });
    // the token reached ONLY the allow-listed discovery host, never the redirect.
    expect(seenAuth).toEqual(["https://app.terraform.io/.well-known/terraform.json"]);
  });

  it("errors when private discovery advertises no module API", async () => {
    stubFetch((url) => {
      if (url.endsWith("/.well-known/terraform.json")) return { status: 200, body: {} };
      throw new Error("must not reach the module endpoint without a discovered base");
    });
    await expect(
      fetchModuleDetail("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["app.terraform.io"], token: "t" },
      }),
    ).resolves.toMatchObject({ status: "error", module: null });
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

  it("rejects a malformed address with unsupported_source", async () => {
    stubFetch(() => {
      throw new Error("no fetch expected for an unsupported source");
    });
    const fn = TerraformModuleLookupTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ source: "not-a-module" })).resolves.toMatchObject({
      ok: false,
      code: "unsupported_source",
    });
  });

  it("requires a registry_token to look up a private (host-prefixed) module", async () => {
    stubFetch(() => {
      throw new Error("no fetch expected before the auth gate");
    });
    // default ctx: registry_host defaults to app.terraform.io (allowed) but no token.
    const fn = TerraformModuleLookupTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ source: "app.terraform.io/acme/vpc/aws" })).resolves.toMatchObject({
      ok: false,
      code: "auth_required",
    });
  });

  it("rejects a private host the run did not authorise", async () => {
    stubFetch(() => {
      throw new Error("no fetch expected for an unauthorised host");
    });
    const ctx = makeCtx({ registryToken: "t", registryHost: "tfe.acme.io" });
    const fn = TerraformModuleLookupTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ source: "app.terraform.io/acme/vpc/aws" })).resolves.toMatchObject({
      ok: false,
      code: "host_not_allowed",
    });
  });

  it("looks up a private module when registry_token + registry_host are supplied", async () => {
    stubFetch((url) => {
      if (url.endsWith("/.well-known/terraform.json")) {
        return { status: 200, body: { "modules.v1": "/api/registry/v1/modules/" } };
      }
      return { status: 200, body: moduleDetailBody({ source: "acme/vpc/aws" }) };
    });
    const ctx = makeCtx({ registryToken: "tok", registryHost: "app.terraform.io" });
    const fn = TerraformModuleLookupTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    await expect(fn({ source: "app.terraform.io/acme/vpc/aws" })).resolves.toMatchObject({
      ok: true,
      source: "acme/vpc/aws",
      version: "5.8.1",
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

describe("TerraformModuleSearchTool uses verified modules by default", () => {
  const search = async (params: Record<string, unknown>, found = ["Azure/network/azurerm"]) => {
    const urls: string[] = [];
    stubFetch((url) => {
      urls.push(url);
      // the registry filters: asked for verified modules, it returns no others
      const verified = new URL(url).searchParams.get("verified") === "true";
      return { status: 200, body: searchBody(found, verified) };
    });
    const fn = TerraformModuleSearchTool(makeCtx()).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const result = await fn({ query: "network", ...params });
    return { verified: new URL(urls[0] ?? "").searchParams.get("verified"), result };
  };

  it("asks for verified modules only when nothing else is said", async () => {
    const { verified, result } = await search({});
    expect(verified).toBe("true");
    expect(result.verified_only).toBe(true);
    expect(result.note).toBeUndefined();
  });

  it("searches a publisher's whole namespace, verified or not, and says what may be used", async () => {
    const { verified, result } = await search({ namespace: "acme" });
    expect(verified).toBeNull();
    expect(result.verified_only).toBe(false);
    expect(result.note).toMatch(/verified: false.*approved/);
    expect((await search({ namespace: "acme", verified: true })).verified).toBe("true");
  });

  it("says to write resources when no verified module matches", async () => {
    const { result } = await search({}, []);
    expect(result.note).toMatch(/No verified module/);
  });
});

describe("registry tools mark the run as having read third-party text", () => {
  it("terraform_module_lookup marks it when a module came back, not when it did not", async () => {
    const run = async (status: number) => {
      stubFetch(() => ({ status, ...(status === 200 ? { body: moduleDetailBody() } : {}) }));
      const ctx = makeCtx();
      const fn = TerraformModuleLookupTool(ctx).execute as (
        p: Record<string, unknown>,
      ) => Promise<unknown>;
      await fn({ source: "terraform-aws-modules/vpc/aws" });
      return ctx.toolState.thirdPartyTextReason;
    };
    expect(await run(200)).toMatch(/terraform_module_lookup/);
    expect(await run(404)).toBeUndefined();
  });

  it("terraform_module_search marks it when results came back", async () => {
    stubFetch(() => ({ status: 200, body: { modules: [], meta: { limit: 10 } } }));
    const ctx = makeCtx();
    const fn = TerraformModuleSearchTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<unknown>;
    await fn({ query: "vpc" });
    expect(ctx.toolState.thirdPartyTextReason).toMatch(/terraform_module_search/);
  });
});
