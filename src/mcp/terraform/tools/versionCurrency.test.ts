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
import { _clearModuleDiscoveryCache } from "#app/mcp/terraform/currency";
import { TerraformVersionCurrencyTool } from "#app/mcp/terraform/tools/versionCurrency";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-currency-"));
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

// --- the release hold -------------------------------------------------------

function providerDatesBody(releases: Array<[string, string]>): unknown {
  return {
    data: { type: "providers" },
    included: releases.map(([version, publishedAt], i) => ({
      type: "provider-versions",
      id: String(i),
      attributes: { version, "published-at": publishedAt },
    })),
  };
}

const awsTf = (constraint: string) => `
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "${constraint}"
    }
  }
}
`;

describe("TerraformVersionCurrencyTool under the release hold", () => {
  it("says which releases were skipped and why, and honours the payload setting", async () => {
    const cwd = makeDir({ "main.tf": awsTf("~> 6.0") });
    stubFetch((url) =>
      url.includes("/v2/providers/")
        ? {
            status: 200,
            body: providerDatesBody([
              ["6.75.0", "2026-11-20T10:00:00Z"],
              ["6.76.0", "2026-12-06T10:00:00Z"],
            ]),
          }
        : { status: 200, body: providerBody(["6.75.0", "6.76.0"]) },
    );
    const held = TerraformVersionCurrencyTool(makeCtx(cwd)).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    const result = await held({});
    expect(result).toMatchObject({ ok: true, skipped_release_count: 1 });
    expect(String(result.note)).toMatch(/skipped 1 release/);
    expect(String(result.note)).toMatch(/hashicorp_release_hold/);

    const lifted = TerraformVersionCurrencyTool({
      ...makeCtx(cwd),
      payload: { cwd, releasePolicy: { hashicorpHold: false, minAgeDays: 0 } },
    } as unknown as LocalToolContext).execute as typeof held;
    const free = await lifted({});
    expect(free).not.toHaveProperty("skipped_release_count");
    expect((free.providers as Array<{ latest: string }>)[0]?.latest).toBe("6.76.0");
  });
});
