import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAgent, resolveModel, resolveModelWithGating } from "#app/utils/agent/agent";
import { FREE_FALLBACK_SLUG } from "#app/utils/agent/byokFallback";
import { GATEWAY_ONLY_MODELS } from "#app/utils/agent/gatewayModels";
import {
  applyManagedProxy,
  hasManagedProxySession,
  resetManagedProxySession,
} from "#app/utils/agent/proxyModel";
import { cleanupVertexCredentials, materializeVertexCredentials } from "#app/utils/agent/vertex";

const savedEnv = { ...process.env };

const STRIPPED = [
  /_API_KEY$/,
  /^CLAUDE_CODE_OAUTH_TOKEN$/,
  /^ANTHROPIC_AUTH_TOKEN$/,
  /^ANTHROPIC_FEDERATION_RULE_ID$/,
  /^ANTHROPIC_ORGANIZATION_ID$/,
  /^AWS_BEARER_TOKEN_BEDROCK$/,
  /^AWS_ACCESS_KEY_ID$/,
  /^AWS_SECRET_ACCESS_KEY$/,
  /^AWS_SESSION_TOKEN$/,
  /^AWS_REGION$/,
  /^BEDROCK_MODEL_ID$/,
  /^GOOGLE_APPLICATION_CREDENTIALS$/,
  /^GOOGLE_CLOUD_PROJECT$/,
  /^VERTEX_SERVICE_ACCOUNT_JSON$/,
  /^VERTEX_LOCATION$/,
  /^VERTEX_MODEL_ID$/,
  /^OPENAI_COMPATIBLE_BASE_URL$/,
  /^OPENAI_COMPATIBLE_MODEL_ID$/,
  /^ARKWARDEN_SECRET_HOME$/,
  /^ARKWARDEN_MODEL$/,
  /^ARKWARDEN_AGENT$/,
];

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (STRIPPED.some((re) => re.test(key))) delete process.env[key];
  }
});

afterEach(() => {
  process.env = { ...savedEnv };
  resetManagedProxySession();
});

describe("resolveAgent", () => {
  it("returns opencode by default", () => {
    expect(resolveAgent({}).name).toBe("opencode");
  });

  it("routes anthropic/* to claude when ANTHROPIC_API_KEY is set", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(resolveAgent({ model: "anthropic/claude-opus-4-7" }).name).toBe("claude");
  });

  describe("anthropic workload identity federation", () => {
    it("routes anthropic/* to claude with a rule and an organisation and no key", () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org-456";
      expect(resolveAgent({ model: "anthropic/claude-opus-4-7" }).name).toBe("claude");
    });

    it("takes claude-code for an auto-selected model too: opencode cannot exchange the token", () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org-456";
      expect(resolveAgent({}).name).toBe("claude");
    });

    it("needs both ids: a rule alone is not a credential", () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
      expect(resolveAgent({ model: "anthropic/claude-opus-4-7" }).name).toBe("opencode");
      expect(resolveAgent({}).name).toBe("opencode");
    });

    it("does not move a non-Anthropic model off opencode", () => {
      process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
      process.env.ANTHROPIC_ORGANIZATION_ID = "org-456";
      expect(resolveAgent({ model: "openai/gpt-6.2-sol" }).name).toBe("opencode");
    });
  });

  it("falls back to opencode for anthropic/* without claude-code creds", () => {
    expect(resolveAgent({ model: "anthropic/claude-opus-4-7" }).name).toBe("opencode");
  });

  describe("bedrock routing", () => {
    it("routes Anthropic Bedrock IDs to claude", () => {
      process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
      process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
      expect(resolveAgent({ model: "eu.anthropic.claude-opus-4-7" }).name).toBe("claude");
    });

    it("routes Anthropic Bedrock IDs (no region prefix) to claude", () => {
      process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
      process.env.BEDROCK_MODEL_ID = "anthropic.claude-haiku-4-5-20251001-v1:0";
      expect(resolveAgent({ model: "anthropic.claude-haiku-4-5-20251001-v1:0" }).name).toBe(
        "claude",
      );
    });

    it("routes non-Anthropic Bedrock IDs to opencode", () => {
      process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
      process.env.BEDROCK_MODEL_ID = "amazon.nova-pro-v1:0";
      expect(resolveAgent({ model: "amazon.nova-pro-v1:0" }).name).toBe("opencode");
    });

    it("routes Llama IDs to opencode", () => {
      process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
      process.env.BEDROCK_MODEL_ID = "eu.meta.llama4-scout-17b-instruct-v1:0";
      expect(resolveAgent({ model: "eu.meta.llama4-scout-17b-instruct-v1:0" }).name).toBe(
        "opencode",
      );
    });

    it("does not take AWS access keys as Bedrock auth", () => {
      process.env.AWS_ACCESS_KEY_ID = "AKIA-test";
      process.env.AWS_SECRET_ACCESS_KEY = "secret-test";
      process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
      expect(resolveAgent({ model: "eu.anthropic.claude-opus-4-7" }).name).not.toBe("claude");
    });

    it("ARKWARDEN_AGENT override wins over Anthropic auto-routing", () => {
      process.env.ARKWARDEN_AGENT = "opencode";
      process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token";
      process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
      expect(resolveAgent({ model: "eu.anthropic.claude-opus-4-7" }).name).toBe("opencode");
    });
  });

  describe("vertex routing", () => {
    it("routes Anthropic Vertex IDs to claude", () => {
      process.env.VERTEX_SERVICE_ACCOUNT_JSON = "{}";
      process.env.VERTEX_MODEL_ID = "claude-opus-4-1@20250805";
      expect(resolveAgent({ model: "claude-opus-4-1@20250805" }).name).toBe("claude");
    });

    it("routes Gemini Vertex IDs to opencode", () => {
      process.env.VERTEX_SERVICE_ACCOUNT_JSON = "{}";
      process.env.VERTEX_MODEL_ID = "gemini-2.5-pro";
      expect(resolveAgent({ model: "gemini-2.5-pro" }).name).toBe("opencode");
    });
  });

  describe("openai-compatible routing", () => {
    it("routes an openai-compatible endpoint model to opencode", () => {
      process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
      expect(resolveAgent({ model: "llama3.1" }).name).toBe("opencode");
    });

    it("stays on opencode even when the endpoint model id looks Anthropic and claude creds exist", () => {
      // guards the ordering: the openai-compatible branch must run before the
      // Anthropic auto-route, else a `anthropic/`-prefixed endpoint id would
      // be mis-sent to claude-code (which can't reach the custom endpoint).
      process.env.ANTHROPIC_API_KEY = "sk-test";
      process.env.OPENAI_COMPATIBLE_MODEL_ID = "anthropic/claude-clone";
      expect(resolveAgent({ model: "anthropic/claude-clone" }).name).toBe("opencode");
    });
  });
});

describe("resolveModel", () => {
  it("ARKWARDEN_MODEL override wins", () => {
    process.env.ARKWARDEN_MODEL = "anthropic/claude-opus";
    expect(resolveModel({ slug: "openai/gpt" })).toBe("anthropic/claude-opus-5-5");
  });

  it("ARKWARDEN_MODEL bypasses bedrock routing entirely", () => {
    process.env.ARKWARDEN_MODEL = "openai/gpt";
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
    expect(resolveModel({ slug: "bedrock/byok" })).toBe("openai/gpt-6.2-sol");
  });

  it("resolves bedrock/byok to BEDROCK_MODEL_ID", () => {
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
    expect(resolveModel({ slug: "bedrock/byok" })).toBe("eu.anthropic.claude-opus-4-7");
  });

  it("throws when bedrock/byok is selected without BEDROCK_MODEL_ID", () => {
    expect(() => resolveModel({ slug: "bedrock/byok" })).toThrow("BEDROCK_MODEL_ID");
  });

  it("returns the alias resolve for normal slugs", () => {
    expect(resolveModel({ slug: "openai/gpt" })).toBe("openai/gpt-6.2-sol");
  });

  it("returns undefined for no slug + no ARKWARDEN_MODEL", () => {
    expect(resolveModel({})).toBeUndefined();
  });

  // regression: PR #720 review caught that `resolveCliModel("bedrock/byok")`
  // returns the literal sentinel `"bedrock"` from the alias's `resolve`
  // field. Without routing-aware handling, ARKWARDEN_MODEL=bedrock/byok would
  // leak that sentinel downstream and break agent dispatch.
  it("ARKWARDEN_MODEL=bedrock/byok defers to BEDROCK_MODEL_ID, not the sentinel", () => {
    process.env.ARKWARDEN_MODEL = "bedrock/byok";
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
    expect(resolveModel({ slug: "openai/gpt" })).toBe("eu.anthropic.claude-opus-4-7");
  });

  it("ARKWARDEN_MODEL=bedrock/byok throws if BEDROCK_MODEL_ID is missing", () => {
    process.env.ARKWARDEN_MODEL = "bedrock/byok";
    expect(() => resolveModel({ slug: "openai/gpt" })).toThrow("BEDROCK_MODEL_ID");
  });

  it("resolves vertex/byok to VERTEX_MODEL_ID", () => {
    process.env.VERTEX_MODEL_ID = "claude-opus-4-1@20250805";
    expect(resolveModel({ slug: "vertex/byok" })).toBe("claude-opus-4-1@20250805");
  });

  it("throws when vertex/byok is selected without VERTEX_MODEL_ID", () => {
    expect(() => resolveModel({ slug: "vertex/byok" })).toThrow("VERTEX_MODEL_ID");
  });

  it("ARKWARDEN_MODEL=vertex/byok defers to VERTEX_MODEL_ID, not the sentinel", () => {
    process.env.ARKWARDEN_MODEL = "vertex/byok";
    process.env.VERTEX_MODEL_ID = "gemini-2.5-pro";
    expect(resolveModel({ slug: "openai/gpt" })).toBe("gemini-2.5-pro");
  });

  it("ARKWARDEN_MODEL=vertex/byok throws if VERTEX_MODEL_ID is missing", () => {
    process.env.ARKWARDEN_MODEL = "vertex/byok";
    expect(() => resolveModel({ slug: "openai/gpt" })).toThrow("VERTEX_MODEL_ID");
  });

  it("resolves openai-compatible/byok to OPENAI_COMPATIBLE_MODEL_ID (slash-bearing HF id)", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "meta-llama/Llama-3.1-8B-Instruct";
    expect(resolveModel({ slug: "openai-compatible/byok" })).toBe(
      "meta-llama/Llama-3.1-8B-Instruct",
    );
  });

  it("throws when openai-compatible/byok is selected without OPENAI_COMPATIBLE_MODEL_ID", () => {
    expect(() => resolveModel({ slug: "openai-compatible/byok" })).toThrow(
      "OPENAI_COMPATIBLE_MODEL_ID",
    );
  });

  it("ARKWARDEN_MODEL=openai-compatible/byok defers to OPENAI_COMPATIBLE_MODEL_ID", () => {
    process.env.ARKWARDEN_MODEL = "openai-compatible/byok";
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    expect(resolveModel({ slug: "openai/gpt" })).toBe("llama3.1");
  });

  it("passes a raw ARKWARDEN_MODEL specifier through when it is not a registry alias", () => {
    process.env.ARKWARDEN_MODEL = "anthropic/claude-opus-4-6-20250514";
    expect(resolveModel({ slug: "openai/gpt" })).toBe("anthropic/claude-opus-4-6-20250514");
  });

  it("returns undefined for an unknown slug (warn-and-auto-select path)", () => {
    expect(resolveModel({ slug: "nope/not-a-model" })).toBeUndefined();
  });
});

describe("resolveAgent — ARKWARDEN_AGENT override and fallthroughs", () => {
  it("returns the named agent for a valid ARKWARDEN_AGENT", () => {
    process.env.ARKWARDEN_AGENT = "claude";
    expect(resolveAgent({}).name).toBe("claude");
  });

  it("falls through to the default for an unknown ARKWARDEN_AGENT", () => {
    process.env.ARKWARDEN_AGENT = "codex";
    expect(resolveAgent({}).name).toBe("opencode");
  });

  it("unknown ARKWARDEN_AGENT still honors Anthropic model routing", () => {
    process.env.ARKWARDEN_AGENT = "nope";
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(resolveAgent({ model: "anthropic/claude-opus-4-7" }).name).toBe("claude");
  });

  it("routes anthropic/* to claude on CLAUDE_CODE_OAUTH_TOKEN alone", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-token";
    expect(resolveAgent({ model: "anthropic/claude-opus-4-7" }).name).toBe("claude");
  });

  // with no model the harness is picked before auto-select runs, and opencode
  // cannot present either of these credentials.
  it.each(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"])(
    "routes an unpinned run to claude when %s is the only Anthropic credential",
    (name) => {
      process.env[name] = "token";
      process.env.OPENAI_API_KEY = "sk-openai";
      expect(resolveAgent({}).name).toBe("claude");
    },
  );

  it("keeps an unpinned run on opencode when a plain Anthropic API key is present", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-token";
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(resolveAgent({}).name).toBe("opencode");
  });

  it("falls through to opencode for an invalid model format even with claude creds", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(resolveAgent({ model: "no-slash-model" }).name).toBe("opencode");
  });

  it("ignores the bedrock route when AWS auth is missing", () => {
    process.env.BEDROCK_MODEL_ID = "eu.anthropic.claude-opus-4-7";
    expect(resolveAgent({ model: "eu.anthropic.claude-opus-4-7" }).name).toBe("opencode");
  });

  it("ignores the vertex route when VERTEX_MODEL_ID does not match the model", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = "{}";
    process.env.VERTEX_MODEL_ID = "some-other-model";
    expect(resolveAgent({ model: "claude-opus-4-1@20250805" }).name).toBe("opencode");
  });
});

describe("resolveModelWithGating", () => {
  it("auto-selects (no slug, no env): undefined model, opencode, validate on", () => {
    const gate = resolveModelWithGating({
      slug: undefined,
      authorized: new Set(),
    });
    expect(gate.model).toBeUndefined();
    expect(gate.agent.name).toBe("opencode");
    expect(gate.validate).toBe(true);
    expect(gate.fallback).toBeUndefined();
    expect(gate.warnings).toEqual([]);
  });

  it("uses the resolved model when it is in the authorized set", () => {
    const gate = resolveModelWithGating({
      slug: "openai/gpt",
      authorized: new Set(["openai/gpt-6.2-sol"]),
    });
    expect(gate.model).toBe("openai/gpt-6.2-sol");
    expect(gate.validate).toBe(true);
    expect(gate.fallback).toBeUndefined();
    expect(gate.modelSource).toBe("own_key");
  });

  it("names no model source on auto-select, which has no model yet", () => {
    const gate = resolveModelWithGating({ slug: undefined, authorized: new Set() });
    expect(gate.modelSource).toBeUndefined();
  });

  it("names no model source when the run picked the free model itself", () => {
    const gate = resolveModelWithGating({ slug: FREE_FALLBACK_SLUG, authorized: new Set() });
    expect(gate.model).toBe(FREE_FALLBACK_SLUG);
    expect(gate.fallback).toBeUndefined();
    expect(gate.modelSource).toBeUndefined();
  });

  it("falls back to the free slug when no provider key is present", () => {
    const gate = resolveModelWithGating({
      slug: "openai/gpt",
      authorized: new Set(),
    });
    expect(gate.model).toBe(FREE_FALLBACK_SLUG);
    expect(gate.fallback).toEqual({
      from: "openai/gpt-6.2-sol",
      to: FREE_FALLBACK_SLUG,
    });
    expect(gate.validate).toBe(false);
    expect(gate.modelSource).toBe("free_fallback");
    expect(gate.warnings).toHaveLength(1);
  });

  it("throws (unavailable) when a key is present but the model is unroutable", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    expect(() => resolveModelWithGating({ slug: "openai/gpt", authorized: new Set() })).toThrow(
      "openai/gpt-6.2-sol",
    );
  });

  it("spares the claude harness from fallback even when unauthorized", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    const gate = resolveModelWithGating({
      slug: "anthropic/claude-opus",
      authorized: new Set(),
    });
    expect(gate.agent.name).toBe("claude");
    expect(gate.model).toBe("anthropic/claude-opus-5-5");
    expect(gate.fallback).toBeUndefined();
    expect(gate.validate).toBe(true);
    expect(gate.modelSource).toBe("own_key");
  });
});

describe("materializeVertexCredentials", () => {
  // POSIX-only: asserts the 0o600 owner-only mode on the materialised credentials
  // file. Windows maps chmod onto ACLs, so statSync().mode reports 0o666 and the
  // bitmask check can't hold. The restrictive mode ships and is verified on Linux CI.
  it.skipIf(process.platform === "win32")(
    "writes service-account JSON outside tmpdir and defaults project from project_id",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "vertex-creds-test-"));
      process.env.VERTEX_MODEL_ID = "claude-opus-4-1@20250805";
      process.env.ARKWARDEN_SECRET_HOME = dir;
      process.env.VERTEX_SERVICE_ACCOUNT_JSON = JSON.stringify({
        project_id: "test-project",
        client_email: "arkwarden@test-project.iam.gserviceaccount.com",
      });

      try {
        const credentials = materializeVertexCredentials({
          model: "claude-opus-4-1@20250805",
        });

        if (!credentials) throw new Error("expected vertex credentials");
        expect(credentials.credentialsPath).toContain(join(dir, ".arkwarden", "secrets"));
        expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).toBe(credentials.credentialsPath);
        expect(process.env.GOOGLE_CLOUD_PROJECT).toBe("test-project");
        expect(readFileSync(credentials.credentialsPath, "utf8")).toBe(
          process.env.VERTEX_SERVICE_ACCOUNT_JSON,
        );
        expect(statSync(credentials.credentialsPath).mode & 0o777).toBe(0o600);
        cleanupVertexCredentials(credentials);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("gateway-only models on the managed route", () => {
  const GATEWAY_IDS = [...GATEWAY_ONLY_MODELS];
  const mintOk = (model: string) => async () => ({
    ok: true as const,
    token: "tmpx_t",
    endpoint: "https://proxy",
    model,
  });

  it("knows exactly the eight gateway-only ids", () => {
    expect(GATEWAY_IDS.sort()).toEqual(
      [
        "google/gemini-4-argon",
        "google/gemini-4-carbon",
        "google/gemini-4-hydrogen",
        "google/gemini-4-neon",
        "google/gemini-4-neon-fast",
        "openai/gpt-6.1-terra",
        "openai/gpt-6.2-sol",
        "openai/gpt-6.3-astra",
      ].sort(),
    );
  });

  it.each(GATEWAY_IDS)("%s: the raw id is accepted when no provider key is present", (id) => {
    expect(resolveModel({ slug: id })).toBe(id);
  });

  it.each(GATEWAY_IDS)("%s: with a provider key (BYOK) it is an unknown slug, as before", (id) => {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.GEMINI_API_KEY = "g-test";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "g-test";
    expect(resolveModel({ slug: id })).toBeUndefined();
  });

  it("an id near the list (a typo) is still an unknown slug", () => {
    expect(resolveModel({ slug: "openai/gpt-6.3-astra-x" })).toBeUndefined();
  });

  it("the gate falls back from the raw id, which is what lets the managed route engage", () => {
    const gate = resolveModelWithGating({ slug: "openai/gpt-6.3-astra", authorized: new Set() });
    expect(gate.fallback).toEqual({ from: "openai/gpt-6.3-astra", to: FREE_FALLBACK_SLUG });
  });

  it("BYOK run: the gate result is the auto-select it was, with no throw and no fallback", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const gate = resolveModelWithGating({ slug: "openai/gpt-6.3-astra", authorized: new Set() });
    expect(gate.model).toBeUndefined();
    expect(gate.fallback).toBeUndefined();
    expect(gate.validate).toBe(true);
    expect(gate.agent.name).toBe("opencode");
  });

  it.each(GATEWAY_IDS)(
    "%s: a PAYG mint keeps the full id and runs on the claude harness",
    async (id) => {
      const seen: (string | undefined)[] = [];
      const gate = resolveModelWithGating({ slug: id, authorized: new Set() });
      // the gate itself still sees opencode: that is what makes it fall back
      expect(gate.agent.name).toBe("opencode");

      const out = await applyManagedProxy({
        gate,
        plan: "payg",
        credential: "akw_x",
        resolveAgent,
        slug: id,
        mint: async ({ model }) => {
          seen.push(model);
          return mintOk(id)();
        },
      });

      expect(seen).toEqual([id]);
      expect(out.model).toBe(id);
      expect(out.effectiveSlug).toBe(id);
      expect(out.agent.name).toBe("claude");
      expect(out.envToApply).toEqual({
        ANTHROPIC_BASE_URL: "https://proxy",
        ANTHROPIC_AUTH_TOKEN: "tmpx_t",
      });
      expect(out.warnings[0]).toContain("managed EU proxy");
      expect(out.warnings[0]).not.toContain("Bedrock");
    },
  );

  it("a refused mint (the plan does not include the model) throws, never runs elsewhere", async () => {
    const gate = resolveModelWithGating({ slug: "openai/gpt-6.2-sol", authorized: new Set() });
    await expect(
      applyManagedProxy({
        gate,
        plan: "payg",
        credential: "akw_x",
        resolveAgent,
        slug: "openai/gpt-6.2-sol",
        mint: async () => ({ ok: false as const, reason: "requires_upgrade" as const }),
      }),
    ).rejects.toThrow("openai/gpt-6.2-sol");
    expect(hasManagedProxySession()).toBe(false);
  });

  it("resolveAgent picks claude whatever the model once the managed route is engaged", async () => {
    expect(resolveAgent({ model: "google/gemini-4-neon" }).name).toBe("opencode");
    const gate = resolveModelWithGating({ slug: "google/gemini-4-neon", authorized: new Set() });
    await applyManagedProxy({
      gate,
      plan: "payg",
      credential: "akw_x",
      resolveAgent,
      slug: "google/gemini-4-neon",
      mint: mintOk("google/gemini-4-neon"),
    });
    expect(resolveAgent({ model: "google/gemini-4-neon" }).name).toBe("claude");
    expect(resolveAgent({ model: "openai/gpt-6.3-astra" }).name).toBe("claude");
  });

  it("without a managed session the harness choice is unchanged (BYOK openai stays opencode)", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    expect(resolveAgent({ model: "openai/gpt-6.3-astra" }).name).toBe("opencode");
    expect(hasManagedProxySession()).toBe(false);
  });
});
