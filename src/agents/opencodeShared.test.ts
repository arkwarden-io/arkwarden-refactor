import { modelAliases } from "@arkwarden/models/catalog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoSelectModel,
  autoSelectsFreeModel,
  geminiHighThinkingOverrides,
} from "#app/agents/opencodeShared";

const mocks = vi.hoisted(() => ({
  getAuthorizedModels: vi.fn<() => Set<string>>(),
}));

vi.mock("#app/utils/agent/openCodeModels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/utils/agent/openCodeModels")>()),
  getAuthorizedModels: mocks.getAuthorizedModels,
}));

describe("autoSelectModel", () => {
  const savedEnv = { ...process.env };
  const PROVIDER_KEYS = [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "XAI_API_KEY",
    "DEEPSEEK_API_KEY",
    "MOONSHOT_API_KEY",
    "OPENCODE_API_KEY",
    "OPENROUTER_API_KEY",
  ];

  beforeEach(() => {
    for (const key of PROVIDER_KEYS) delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    mocks.getAuthorizedModels.mockReset();
  });

  it("picks the preferred catalog hit whose credential is present", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant";
    mocks.getAuthorizedModels.mockReturnValue(
      new Set(["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-4-6"]),
    );
    expect(autoSelectModel()).toBe("anthropic/claude-opus-5-5");
  });

  // `opencode models` lists a provider's catalog whether or not the run holds
  // that provider's credential, so a catalog hit alone is not servable
  // (upstream #1077).
  it("skips a catalog hit with no credential in favour of one we can serve", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant";
    mocks.getAuthorizedModels.mockReturnValue(new Set(["xai/grok-4.3"]));
    expect(autoSelectModel()).toBe("anthropic/claude-opus-5-5");
  });

  // `opencode models` can exit 0 having printed only an alphabetical PREFIX of
  // its catalog, so an absent alias is not proof we cannot serve it.
  it("falls back to a credentialed alias when the truncated catalog lists none", () => {
    process.env.OPENAI_API_KEY = "sk-openai";
    mocks.getAuthorizedModels.mockReturnValue(new Set(["zzz/not-an-alias"]));
    expect(autoSelectModel()).toBe("openai/gpt-6.2-sol");
  });

  // opencode's anthropic provider authenticates from ANTHROPIC_API_KEY only, so
  // a subscription token must not make a Claude alias look servable here.
  it("does not count a Claude subscription token as an opencode credential", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-token";
    process.env.OPENAI_API_KEY = "sk-openai";
    mocks.getAuthorizedModels.mockReturnValue(new Set(["zzz/not-an-alias"]));
    expect(autoSelectModel()).toBe("openai/gpt-6.2-sol");
  });

  it("autoSelectsFreeModel is false when a paid provider key is present", () => {
    process.env.OPENAI_API_KEY = "sk-openai";
    mocks.getAuthorizedModels.mockReturnValue(
      new Set(["openai/gpt-6.2-sol", "opencode/big-pickle"]),
    );
    expect(autoSelectsFreeModel()).toBe(false);
  });

  it("autoSelectsFreeModel is true when only the free model is servable", () => {
    mocks.getAuthorizedModels.mockReturnValue(new Set(["opencode/big-pickle"]));
    expect(autoSelectModel()).toBe("opencode/big-pickle");
    expect(autoSelectsFreeModel()).toBe(true);
  });

  it("never picks a routing sentinel or a deprecated alias", () => {
    const excluded = modelAliases.filter((a) => a.routing || a.fallback).map((a) => a.resolve);
    mocks.getAuthorizedModels.mockReturnValue(new Set(excluded));
    const picked = autoSelectModel();
    expect(picked).toBeDefined();
    expect(excluded).not.toContain(picked);
  });
});

describe("geminiHighThinkingOverrides", () => {
  // Expected truth pulled the same way the helper does — both must derive from
  // the registry so the test exercises the wiring, not a hand-maintained list.
  const expectedApiIds = modelAliases
    .filter((a) => a.provider === "google")
    .map((a) => a.resolve.replace(/^google\//, ""));
  const overrides = geminiHighThinkingOverrides();

  it("covers every direct-Google alias in the registry", () => {
    expect(Object.keys(overrides).sort()).toEqual([...expectedApiIds].sort());
  });

  it("is non-empty (catches accidental whole-provider removal)", () => {
    expect(Object.keys(overrides).length).toBeGreaterThan(0);
  });

  it("strips the `google/` prefix from each resolve to get the bare API id", () => {
    for (const id of Object.keys(overrides)) {
      expect(id).not.toMatch(/^google\//);
    }
  });

  it("pins every entry to thinkingLevel: high", () => {
    for (const [id, value] of Object.entries(overrides)) {
      expect(value, `entry for ${id}`).toEqual({
        options: { thinkingConfig: { thinkingLevel: "high" } },
      });
    }
  });
});
