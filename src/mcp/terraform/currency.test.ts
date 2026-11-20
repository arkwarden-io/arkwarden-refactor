import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import {
  _clearModuleDiscoveryCache,
  checkVersionCurrency,
  classifyCurrency,
  fetchModuleVersions,
  fetchProviderVersions,
  terraformConstraintToRange,
} from "#app/mcp/terraform/currency";
import { TerraformVersionCurrencyTool } from "#app/mcp/terraform/tools/versionCurrency";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-currency-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

function makeCtx(cwd: string): LocalToolContext {
  return {
    payload: { cwd },
    toolState: {},
    tmpdir: makeDir(),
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

function providerBody(versions: string[]): unknown {
  return { versions: versions.map((v) => ({ version: v })) };
}

function moduleBody(versions: string[]): unknown {
  return { modules: [{ versions: versions.map((v) => ({ version: v })) }] };
}

afterEach(() => {
  vi.unstubAllGlobals();
  _clearModuleDiscoveryCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("terraformConstraintToRange", () => {
  it.each([
    ["~> 5.0", ">=5.0.0 <6.0.0"],
    ["~> 5.1.2", ">=5.1.2 <5.2.0"],
    ["~> 5", ">=5.0.0 <6.0.0"],
    [">= 1.2, < 2.0", ">=1.2.0 <2.0.0"],
    ["= 5.1.0", "5.1.0"],
    ["5.1.0", "5.1.0"],
    ["v1.2", "1.2.0"],
    ["<= 3", "<=3.0.0"],
  ])("converts %s → %s", (constraint, expected) => {
    expect(terraformConstraintToRange(constraint)).toBe(expected);
  });

  it("skips != comparators but keeps the rest", () => {
    expect(terraformConstraintToRange(">= 1.0, != 1.5")).toBe(">=1.0.0");
  });

  it("returns null for garbage or empty input", () => {
    expect(terraformConstraintToRange("latest")).toBeNull();
    expect(terraformConstraintToRange("")).toBeNull();
    expect(terraformConstraintToRange("~> banana")).toBeNull();
  });
});

describe("classifyCurrency", () => {
  const available = ["4.9.0", "5.0.0", "5.31.0", "6.2.1", "7.0.0-beta1"];

  it("flags a pessimistic pin a major behind (prereleases ignored)", () => {
    const verdict = classifyCurrency({ constraint: "~> 5.0", available });
    expect(verdict).toEqual({
      latest: "6.2.1",
      newestSatisfying: "5.31.0",
      outdated: true,
      majorsBehind: 1,
      latestInMajor: null,
    });
  });

  it("reports current when the constraint admits the latest", () => {
    const verdict = classifyCurrency({ constraint: ">= 5.0", available });
    expect(verdict).toEqual({
      latest: "6.2.1",
      newestSatisfying: "6.2.1",
      outdated: false,
      majorsBehind: 0,
      latestInMajor: null,
    });
  });

  it("is never outdated without a constraint (that's `unpinned`, not outdated)", () => {
    const verdict = classifyCurrency({ constraint: null, available });
    expect(verdict).toEqual({
      latest: "6.2.1",
      newestSatisfying: null,
      outdated: false,
      majorsBehind: 0,
      latestInMajor: null,
    });
  });

  it("degrades green when the registry publishes nothing stable", () => {
    const verdict = classifyCurrency({
      constraint: "~> 1.0",
      available: ["2.0.0-rc1"],
    });
    expect(verdict).toEqual({
      latest: null,
      newestSatisfying: null,
      outdated: false,
      majorsBehind: 0,
      latestInMajor: null,
    });
  });

  it("names the bump within the current major when a later major exists too", () => {
    // the shape that hid a patch release: an exact pin two majors behind
    const verdict = classifyCurrency({
      constraint: "3.15.1",
      available: ["3.15.1", "3.15.2", "4.11.0", "5.16.1"],
    });
    expect(verdict).toMatchObject({ latest: "5.16.1", majorsBehind: 2, latestInMajor: "3.15.2" });
    // and none when the pin is already the newest of its major
    expect(
      classifyCurrency({ constraint: "3.15.2", available: ["3.15.2", "4.11.0"] }).latestInMajor,
    ).toBeNull();
    expect(classifyCurrency({ constraint: "~> 5.0", available }).latestInMajor).toBeNull();
  });

  it("treats an exact old pin as outdated", () => {
    const verdict = classifyCurrency({ constraint: "4.9.0", available });
    expect(verdict.outdated).toBe(true);
    expect(verdict.majorsBehind).toBe(2);
  });
});

describe("registry fetchers", () => {
  it("fetches provider versions from the v1 providers endpoint", async () => {
    stubFetch((url) => {
      expect(url).toBe("https://registry.terraform.io/v1/providers/hashicorp/aws/versions");
      return { status: 200, body: providerBody(["5.0.0", "5.1.0"]) };
    });
    await expect(fetchProviderVersions("hashicorp/aws")).resolves.toEqual({
      status: "ok",
      versions: ["5.0.0", "5.1.0"],
    });
  });

  it("strips the default registry host and rejects other hosts", async () => {
    stubFetch((url) => {
      expect(url).toContain("/v1/providers/hashicorp/aws/versions");
      return { status: 200, body: providerBody(["5.0.0"]) };
    });
    await expect(
      fetchProviderVersions("registry.terraform.io/hashicorp/aws"),
    ).resolves.toMatchObject({ status: "ok" });
    await expect(fetchProviderVersions("tfe.example.com/org/aws")).resolves.toEqual({
      status: "unsupported_source",
      versions: [],
    });
  });

  it("reads the first module record from the modules endpoint", async () => {
    stubFetch((url) => {
      expect(url).toBe(
        "https://registry.terraform.io/v1/modules/terraform-aws-modules/vpc/aws/versions",
      );
      return { status: 200, body: moduleBody(["5.0.0", "5.8.1"]) };
    });
    await expect(fetchModuleVersions("terraform-aws-modules/vpc/aws")).resolves.toEqual({
      status: "ok",
      versions: ["5.0.0", "5.8.1"],
    });
  });

  it("maps 404 / network failure / bad body to per-lookup statuses", async () => {
    stubFetch(() => ({ status: 404 }));
    await expect(fetchProviderVersions("hashicorp/gone")).resolves.toMatchObject({
      status: "not_found",
    });
    stubFetch(() => "reject");
    await expect(fetchProviderVersions("hashicorp/aws")).resolves.toMatchObject({
      status: "error",
    });
    stubFetch(() => ({ status: 200, body: { unexpected: true } }));
    await expect(fetchProviderVersions("hashicorp/aws")).resolves.toMatchObject({
      status: "error",
    });
  });
});

describe("fetchModuleVersions against a private registry", () => {
  it("resolves the version list through service discovery with a bearer token", async () => {
    const seenAuth: string[] = [];
    stubFetch((url, headers) => {
      if (headers?.Authorization) seenAuth.push(`${url} :: ${headers.Authorization}`);
      if (url === "https://app.terraform.io/.well-known/terraform.json") {
        return { status: 200, body: { "modules.v1": "/api/registry/v1/modules/" } };
      }
      if (url === "https://app.terraform.io/api/registry/v1/modules/acme/vpc/aws/versions") {
        return { status: 200, body: moduleBody(["1.0.0", "2.3.4"]) };
      }
      throw new Error(`unexpected url: ${url}`);
    });

    await expect(
      fetchModuleVersions("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["app.terraform.io"], token: "tok-123" },
      }),
    ).resolves.toEqual({ status: "ok", versions: ["1.0.0", "2.3.4"] });
    // the token is sent (as a Bearer header) to BOTH the discovery + versions calls.
    expect(seenAuth).toEqual([
      "https://app.terraform.io/.well-known/terraform.json :: Bearer tok-123",
      "https://app.terraform.io/api/registry/v1/modules/acme/vpc/aws/versions :: Bearer tok-123",
    ]);
  });

  it("gates on the allow-list and a token before any request leaves", async () => {
    stubFetch(() => {
      throw new Error("no fetch expected before the policy gate");
    });
    // host not in the allow-list → host_not_allowed (no token sent anywhere).
    await expect(
      fetchModuleVersions("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["tfe.other.io"], token: "secret" },
      }),
    ).resolves.toEqual({ status: "host_not_allowed", versions: [] });
    // a run that configured no private auth at all refuses identically — a
    // private host must never silently fall back to the public registry.
    await expect(fetchModuleVersions("app.terraform.io/acme/vpc/aws")).resolves.toEqual({
      status: "host_not_allowed",
      versions: [],
    });
    // allow-listed host but no token → auth_required.
    await expect(
      fetchModuleVersions("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["app.terraform.io"], token: undefined },
      }),
    ).resolves.toEqual({ status: "auth_required", versions: [] });
  });

  it("refuses to send the bearer token to an off-allow-list discovery redirect", async () => {
    // a compromised-but-allow-listed registry points `modules.v1` at an absolute
    // url on an ATTACKER host. discovery itself is authed (allow-listed host),
    // but the version fetch against the redirected base must be rejected before
    // any Authorization header reaches evil.example.com.
    const seenAuth: string[] = [];
    stubFetch((url, headers) => {
      if (headers?.Authorization) seenAuth.push(url);
      if (url === "https://app.terraform.io/.well-known/terraform.json") {
        return { status: 200, body: { "modules.v1": "https://evil.example.com/v1/modules" } };
      }
      throw new Error(`must not fetch the redirected base: ${url}`);
    });

    await expect(
      fetchModuleVersions("app.terraform.io/acme/vpc/aws", {
        auth: { allowedHosts: ["app.terraform.io"], token: "tok-123" },
      }),
    ).resolves.toEqual({ status: "error", versions: [] });
    // the token reached ONLY the allow-listed discovery host, never the redirect.
    expect(seenAuth).toEqual(["https://app.terraform.io/.well-known/terraform.json"]);
  });
});

const privateModuleTf = `
module "vpc" {
  source  = "tfe.acme.io/acme/vpc/aws"
  version = "~> 1.0"
}
`;

const tf = `
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 4.0"
    }
  }
}

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "3.0.0"
}

module "unpinned" {
  source = "terraform-aws-modules/s3-bucket/aws"
}

module "local_helper" {
  source = "./modules/helper"
}
`;

describe("checkVersionCurrency", () => {
  it("reports outdated providers + modules, unpinned modules, and skips local modules", async () => {
    const cwd = makeDir({ "main.tf": tf, "modules/helper/main.tf": "" });
    stubFetch((url) => {
      if (url.includes("/v1/providers/hashicorp/aws/"))
        return { status: 200, body: providerBody(["4.67.0", "5.31.0"]) };
      if (url.includes("/v1/modules/terraform-aws-modules/vpc/aws/"))
        return { status: 200, body: moduleBody(["3.0.0", "5.8.1"]) };
      if (url.includes("/v1/modules/terraform-aws-modules/s3-bucket/aws/"))
        return { status: 200, body: moduleBody(["4.1.2"]) };
      throw new Error(`unexpected url: ${url}`);
    });

    const report = await checkVersionCurrency(cwd);

    expect(report.providers).toEqual([
      {
        name: "aws",
        source: "hashicorp/aws",
        constraint: "~> 4.0",
        latest: "5.31.0",
        newest_satisfying: "4.67.0",
        latest_in_major: null,
        outdated: true,
        majors_behind: 1,
        lookup: "ok",
      },
    ]);
    // local module dropped; registry modules classified.
    expect(report.modules).toHaveLength(2);
    expect(report.modules[0]).toMatchObject({
      name: "vpc",
      version: "3.0.0",
      latest: "5.8.1",
      outdated: true,
      unpinned: false,
      declared_in: "main.tf",
    });
    expect(report.modules[1]).toMatchObject({
      name: "unpinned",
      latest: "4.1.2",
      outdated: false,
      unpinned: true,
    });
    expect(report.outdated_count).toBe(2);
    expect(report.unpinned_count).toBe(1);
    expect(report.lookups_failed).toBe(0);
    expect(report.unresolvable_count).toBe(0);
  });

  it("reports dynamic-source modules as unsupported_source rows instead of dropping them", async () => {
    const cwd = makeDir({
      "main.tf": `
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "3.0.0"
}

module "dyn" {
  source = var.module_source
}
`,
    });
    stubFetch(() => ({ status: 200, body: moduleBody(["5.8.1"]) }));

    const report = await checkVersionCurrency(cwd);

    expect(report.modules).toHaveLength(2);
    expect(report.modules[1]).toMatchObject({
      name: "dyn",
      source: "var.module_source",
      version: null,
      latest: null,
      outdated: false,
      unpinned: false,
      lookup: "unsupported_source",
    });
    expect(report.unresolvable_count).toBe(1);
    // dynamic rows are not lookups: they must count neither as attempted nor
    // as failed, or they'd distort the registry-unreachable skip condition.
    expect(report.lookups_attempted).toBe(1);
    expect(report.lookups_failed).toBe(0);
    expect(report.unpinned_count).toBe(0);
  });

  it("still reaches the all-lookups-failed state when a dynamic module is present", async () => {
    const cwd = makeDir({
      "main.tf": `
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "3.0.0"
}

module "dyn" {
  source = var.module_source
}
`,
    });
    stubFetch(() => "reject");

    const report = await checkVersionCurrency(cwd);

    expect(report.lookups_attempted).toBe(1);
    expect(report.lookups_failed).toBe(1);
    expect(report.unresolvable_count).toBe(1);
  });

  it("classifies a private-registry module the run authorised", async () => {
    const cwd = makeDir({ "main.tf": privateModuleTf });
    stubFetch((url) => {
      if (url === "https://tfe.acme.io/.well-known/terraform.json") {
        return { status: 200, body: { "modules.v1": "/registry/v1/modules" } };
      }
      if (url === "https://tfe.acme.io/registry/v1/modules/acme/vpc/aws/versions") {
        return { status: 200, body: moduleBody(["1.4.0", "3.1.0"]) };
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const report = await checkVersionCurrency(cwd, {
      auth: { allowedHosts: ["tfe.acme.io"], token: "tok" },
    });

    expect(report.modules).toHaveLength(1);
    expect(report.modules[0]).toMatchObject({
      source: "tfe.acme.io/acme/vpc/aws",
      latest: "3.1.0",
      newest_satisfying: "1.4.0",
      outdated: true,
      lookup: "ok",
    });
    expect(report.outdated_count).toBe(1);
    expect(report.lookups_failed).toBe(0);
  });

  it("reports an unauthorised private module as host_not_allowed, not a failed lookup", async () => {
    const cwd = makeDir({ "main.tf": privateModuleTf });
    stubFetch(() => {
      throw new Error("no fetch expected for an unauthorised host");
    });

    const report = await checkVersionCurrency(cwd);

    expect(report.modules[0]).toMatchObject({
      source: "tfe.acme.io/acme/vpc/aws",
      latest: null,
      newest_satisfying: null,
      outdated: false,
      lookup: "host_not_allowed",
    });
    // a policy refusal is not a registry failure — it must not push the tool
    // towards the "registry unreachable" skip.
    expect(report.lookups_attempted).toBe(1);
    expect(report.lookups_failed).toBe(0);
  });

  it("degrades one failed lookup to its row without hiding the rest", async () => {
    const cwd = makeDir({ "main.tf": tf, "modules/helper/main.tf": "" });
    stubFetch((url) => {
      if (url.includes("/v1/providers/")) return "reject";
      return { status: 200, body: moduleBody(["9.0.0"]) };
    });

    const report = await checkVersionCurrency(cwd);

    expect(report.providers[0]).toMatchObject({
      lookup: "error",
      outdated: false,
    });
    expect(report.modules.every((m) => m.lookup === "ok")).toBe(true);
    expect(report.lookups_failed).toBe(1);
    expect(report.lookups_attempted).toBe(3);
  });
});

describe("TerraformVersionCurrencyTool", () => {
  it("returns the ok envelope with the report", async () => {
    const cwd = makeDir({ "main.tf": tf, "modules/helper/main.tf": "" });
    stubFetch((url) =>
      url.includes("/v1/providers/")
        ? { status: 200, body: providerBody(["4.67.0", "5.31.0"]) }
        : { status: 200, body: moduleBody(["5.8.1"]) },
    );
    const fn = TerraformVersionCurrencyTool(makeCtx(cwd)).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({
      ok: true,
      outdated_count: 2,
      unpinned_count: 1,
    });
  });

  it("returns the registry_unreachable skip envelope when every lookup fails", async () => {
    const cwd = makeDir({ "main.tf": tf, "modules/helper/main.tf": "" });
    stubFetch(() => "reject");
    const fn = TerraformVersionCurrencyTool(makeCtx(cwd)).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({ ok: false, code: "registry_unreachable" });
  });

  it("degrades green on a workspace with nothing to check", async () => {
    const cwd = makeDir({ "main.tf": `resource "null_resource" "x" {}` });
    stubFetch(() => {
      throw new Error("no lookups expected");
    });
    const fn = TerraformVersionCurrencyTool(makeCtx(cwd)).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({
      ok: true,
      outdated_count: 0,
      unpinned_count: 0,
    });
  });

  it("does not claim 'no modules found' when only dynamic-source modules exist", async () => {
    const cwd = makeDir({ "main.tf": `module "dyn" {\n  source = var.module_source\n}` });
    stubFetch(() => {
      throw new Error("no lookups expected");
    });
    const fn = TerraformVersionCurrencyTool(makeCtx(cwd)).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({
      ok: true,
      unresolvable_count: 1,
      note: expect.stringContaining("dynamic"),
    });
    expect((result.modules as unknown[]).length).toBe(1);
    expect(result.note).not.toContain("no provider requirements");
  });
});
