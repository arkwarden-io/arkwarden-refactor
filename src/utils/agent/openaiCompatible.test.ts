import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { validateAgentApiKey } from "#app/utils/agent/apiKeys";
import { selectFallbackModelIfNeeded } from "#app/utils/agent/byokFallback";
import {
  isOpenAiCompatibleRoute,
  openAiCompatibleProviderBlock,
  resolveOpenAiCompatibleOpenCodeModel,
} from "#app/utils/agent/openaiCompatible";

const ENV_KEYS = [
  "OPENAI_COMPATIBLE_BASE_URL",
  "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_MODEL_ID",
] as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("isOpenAiCompatibleRoute", () => {
  it("matches the resolved id against OPENAI_COMPATIBLE_MODEL_ID", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    expect(isOpenAiCompatibleRoute("llama3.1")).toBe(true);
    expect(isOpenAiCompatibleRoute("other")).toBe(false);
  });

  it("is false when the env var is unset", () => {
    expect(isOpenAiCompatibleRoute("llama3.1")).toBe(false);
    expect(isOpenAiCompatibleRoute(undefined)).toBe(false);
  });

  it("handles a slash-bearing HuggingFace id", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "meta-llama/Llama-3.1-8B-Instruct";
    expect(isOpenAiCompatibleRoute("meta-llama/Llama-3.1-8B-Instruct")).toBe(true);
  });
});

describe("resolveOpenAiCompatibleOpenCodeModel", () => {
  it("prefixes the active route with the provider name", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    expect(resolveOpenAiCompatibleOpenCodeModel("llama3.1")).toBe("openai-compatible/llama3.1");
  });

  it("returns undefined when the route is inactive", () => {
    expect(resolveOpenAiCompatibleOpenCodeModel("llama3.1")).toBeUndefined();
  });
});

describe("openAiCompatibleProviderBlock", () => {
  it("builds the AI-SDK adapter block from env", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    process.env.OPENAI_COMPATIBLE_BASE_URL = "http://localhost:11434/v1";
    process.env.OPENAI_COMPATIBLE_API_KEY = "sk-local";
    const block = openAiCompatibleProviderBlock() as {
      "openai-compatible": {
        npm: string;
        options: { baseURL: string; apiKey: string };
        models: Record<string, unknown>;
      };
    };
    expect(block["openai-compatible"].npm).toBe("@ai-sdk/openai-compatible");
    expect(block["openai-compatible"].options).toEqual({
      baseURL: "http://localhost:11434/v1",
      apiKey: "sk-local",
    });
    expect(block["openai-compatible"].models["llama3.1"]).toBeDefined();
  });

  it("falls back to a placeholder apiKey for keyless self-hosted endpoints", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    process.env.OPENAI_COMPATIBLE_BASE_URL = "http://localhost:11434/v1";
    const block = openAiCompatibleProviderBlock() as {
      "openai-compatible": { options: { apiKey: string } };
    };
    expect(block["openai-compatible"].options.apiKey).toBe("sk-no-key-required");
  });

  it("returns undefined when the base URL is missing", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    expect(openAiCompatibleProviderBlock()).toBeUndefined();
  });
});

describe("BYOK fallback gate skips the openai-compatible route", () => {
  it("uses the resolved model for a slash-bearing endpoint id (no free fallback)", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "meta-llama/Llama-3.1-8B-Instruct";
    const decision = selectFallbackModelIfNeeded({
      resolvedModel: "meta-llama/Llama-3.1-8B-Instruct",
      authorized: new Set(),
      // hasProviderKeyForModel would mis-parse the HF "org/model" id, so the gate
      // must short-circuit on the route before consulting providerKeyPresent.
      providerKeyPresent: false,
      agentName: "opencode",
    });
    expect(decision.kind).toBe("use-resolved");
  });
});

describe("validateAgentApiKey for the openai-compatible route", () => {
  const ownerRepo = { owner: "acme", name: "infra", authorized: new Set<string>() };

  it("passes when base URL + model id are set (api key optional)", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    process.env.OPENAI_COMPATIBLE_BASE_URL = "http://localhost:11434/v1";
    expect(() =>
      validateAgentApiKey({ agent: { name: "opencode" }, model: "llama3.1", ...ownerRepo }),
    ).not.toThrow();
  });

  it("throws naming the missing base URL", () => {
    process.env.OPENAI_COMPATIBLE_MODEL_ID = "llama3.1";
    expect(() =>
      validateAgentApiKey({ agent: { name: "opencode" }, model: "llama3.1", ...ownerRepo }),
    ).toThrow("OPENAI_COMPATIBLE_BASE_URL");
  });
});
