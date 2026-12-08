/**
 * `terraform/tools/plan.ts` — cloud-credential collection for the plan tool.
 * Migrated verbatim from the `mcp/terraform.test.ts` monolith (E12).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { collectCloudCredentials, runPlan } from "#app/mcp/terraform/tools/plan";
import {
  applyLocalTreeTrust,
  markTreeUntrusted,
  resetTreeTrust,
} from "#app/mcp/terraform/treeTrust";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

describe("runPlan on an untrusted tree", () => {
  afterEach(() => resetTreeTrust());

  const ctx = { payload: { cwd: "." }, toolState: {}, tmpdir: "." } as unknown as LocalToolContext;

  it("never plans: not with credentials in hand, and it says why instead of 'no credentials'", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    const planOneRoot = vi.fn();
    const result = await runPlan(ctx, { planOneRoot, hasCloudCredentials: () => true });

    expect(planOneRoot).not.toHaveBeenCalled();
    expect(result.ran).toBe(false);
    expect(JSON.stringify(result)).toContain("not run");
    expect(JSON.stringify(result)).toContain("pull request #7 comes from a fork");
    expect(JSON.stringify(result)).not.toContain("no cloud credentials");
  });
});

describe("runPlan on a local server started without --trust-tree", () => {
  afterEach(() => resetTreeTrust());
  const ctx = { payload: { cwd: "." }, toolState: {}, tmpdir: "." } as unknown as LocalToolContext;

  it("does not hand the ambient cloud credentials to terraform", async () => {
    applyLocalTreeTrust({ trustTree: false, surface: "arkwarden mcp" });
    const planOneRoot = vi.fn();
    const result = await runPlan(ctx, { planOneRoot, hasCloudCredentials: () => true });
    expect(planOneRoot).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).toContain("untrusted_tree");
  });
});

describe("collectCloudCredentials", () => {
  const touched = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GEMINI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_REGION",
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_ORGANIZATION_ID",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "ANTHROPIC_SERVICE_ACCOUNT_ID",
    "ANTHROPIC_WORKSPACE_ID",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of touched) saved[k] = process.env[k];

  afterEach(() => {
    for (const k of touched) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("passes real cloud creds to terraform but NOT LLM/provider secret keys", () => {
    process.env.AWS_ACCESS_KEY_ID = "akia";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/creds.json";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "gemini-key"; // must NOT leak (Gemini LLM key)
    process.env.GEMINI_API_KEY = "gemini-key-2"; // must NOT leak
    process.env.ANTHROPIC_API_KEY = "anthropic-key"; // must NOT leak
    process.env.OPENAI_API_KEY = "openai-key"; // must NOT leak (BYOK is multi-provider)
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-key"; // must NOT leak — Bedrock LLM key, despite AWS_ prefix
    process.env.AWS_REGION = "eu-west-1"; // MUST pass — a legit terraform/cloud setting

    const env = collectCloudCredentials();
    expect(env.AWS_ACCESS_KEY_ID).toBe("akia");
    expect(env.AWS_SECRET_ACCESS_KEY).toBe("secret");
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json");
    expect(env.AWS_REGION).toBe("eu-west-1");
    expect(env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
  });

  it("drops the Anthropic federation settings and the token file path", () => {
    process.env.AWS_ACCESS_KEY_ID = "akia";
    process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
    process.env.ANTHROPIC_ORGANIZATION_ID = "org-456";
    process.env.ANTHROPIC_IDENTITY_TOKEN_FILE = "/tmp/runner/identity-token";
    process.env.ANTHROPIC_SERVICE_ACCOUNT_ID = "svac_1";
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_1";

    const env = collectCloudCredentials();
    expect(env.AWS_ACCESS_KEY_ID).toBe("akia");
    expect(Object.keys(env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);
    expect(JSON.stringify(env)).not.toContain("identity-token");
  });
});

describe("runPlan records what needs a person, and keeps it", () => {
  const cleanSummary = {
    add: 0,
    change: 0,
    destroy: 0,
    changed: [],
    destructive: [],
    hasDestroyOrReplace: false,
    moved: [],
  };

  it("does not let a later clean plan clear an earlier escalation", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "plan-sticky-"));
    try {
      writeFileSync(join(dir, "main.tf"), "");
      const toolState = {};
      const ctx = { payload: { cwd: dir }, toolState, tmpdir: dir } as unknown as LocalToolContext;
      const run = (stable: boolean) =>
        runPlan(ctx, {
          hasCloudCredentials: () => true,
          planOneRoot: vi.fn(async () => ({ ran: true, summary: cleanSummary, stable })),
        });

      await run(false);
      const session = (toolState as { scanSession?: { escalation?: { plan?: string[] } } })
        .scanSession;
      expect(session?.escalation?.plan).toEqual(["non-deterministic plan (perpetual-diff smell)"]);

      // the agent edits and plans again: the second plan is clean, the first reason stays
      await run(true);
      expect(session?.escalation?.plan).toEqual(["non-deterministic plan (perpetual-diff smell)"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("planOneRoot's init", () => {
  it("is told to upgrade only when the caller asks (UpdateDependencies)", async () => {
    const mod = await import("#app/mcp/terraform/tools/plan");
    const sub = await import("#app/mcp/terraform/subprocess");
    const seen: string[][] = [];
    const spy = vi.spyOn(sub, "runTfAsync").mockImplementation(async (args: string[]) => {
      seen.push(args);
      return { status: 1, stdout: "", stderr: "stop here", missing: false } as never;
    });
    try {
      await mod.planOneRoot(".", {}, undefined, true);
      await mod.planOneRoot(".", {}, undefined, false);
      expect(seen[0]).toEqual(["init", "-input=false", "-no-color", "-upgrade"]);
      expect(seen[1]).toEqual(["init", "-input=false", "-no-color"]);
    } finally {
      spy.mockRestore();
    }
  });
});
