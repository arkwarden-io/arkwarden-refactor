import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "#app/agents/index";
import { resolveAgent, resolveModelWithGating } from "#app/utils/agent/agent";
import { validateAgentApiKey } from "#app/utils/agent/apiKeys";
import { installCodexAuth } from "#app/utils/agent/codexHome";
import { captureModelAuthority, resolveRunModel } from "#app/utils/agent/modelResolver";
import {
  captureAuthorizedModels,
  captureBaselineModels,
  getAuthorizedModels,
} from "#app/utils/agent/openCodeModels";
import type { ProxyMintResult } from "#app/utils/agent/proxyModel";

vi.mock("#app/utils/agent/agent", () => ({
  resolveAgent: vi.fn(),
  resolveModelWithGating: vi.fn(),
}));
vi.mock("#app/utils/agent/apiKeys", () => ({ validateAgentApiKey: vi.fn() }));
vi.mock("#app/utils/agent/codexHome", () => ({ installCodexAuth: vi.fn() }));
vi.mock("#app/utils/agent/openCodeModels", () => ({
  captureAuthorizedModels: vi.fn(),
  captureBaselineModels: vi.fn(),
  getAuthorizedModels: vi.fn(() => new Set<string>()),
}));

const fakeAgent = { name: "opencode" } as unknown as Agent;

const repo = { owner: "octo", name: "repo" };

afterEach(() => {
  vi.clearAllMocks();
});

describe("captureModelAuthority", () => {
  it("captures baseline BEFORE Codex auth and authorized after, returning the set", () => {
    const authority = new Set(["anthropic/claude-sonnet-4-5"]);
    vi.mocked(getAuthorizedModels).mockReturnValue(authority);

    const out = captureModelAuthority("/tmp/opencode-cli");

    expect(out).toBe(authority);
    expect(captureBaselineModels).toHaveBeenCalledWith("/tmp/opencode-cli");
    expect(captureAuthorizedModels).toHaveBeenCalledWith("/tmp/opencode-cli");
    // the whole point of this function: baseline is snapshotted before the
    // Codex credential lands, authorized after.
    const baselineOrder = vi.mocked(captureBaselineModels).mock.invocationCallOrder[0];
    const codexOrder = vi.mocked(installCodexAuth).mock.invocationCallOrder[0];
    const authorizedOrder = vi.mocked(captureAuthorizedModels).mock.invocationCallOrder[0];
    expect(baselineOrder).toBeLessThan(codexOrder ?? 0);
    expect(codexOrder).toBeLessThan(authorizedOrder ?? 0);
  });
});

describe("resolveRunModel", () => {
  it("runs the gate with the explicit authority set and validates when the gate asks", async () => {
    const authorized = new Set(["openai/gpt-6"]);
    vi.mocked(resolveModelWithGating).mockReturnValue({
      model: "openai/gpt-6",
      effectiveSlug: "openai/gpt-6",
      agent: fakeAgent,
      warnings: [],
      validate: true,
    });

    const out = await resolveRunModel({
      slug: "openai/gpt-6",
      plan: "none",
      credential: "iwvr_x",
      authorized,
      repo,
    });

    expect(resolveModelWithGating).toHaveBeenCalledWith({ slug: "openai/gpt-6", authorized });
    expect(validateAgentApiKey).toHaveBeenCalledWith({
      agent: fakeAgent,
      model: "openai/gpt-6",
      authorized,
      owner: "octo",
      name: "repo",
    });
    expect(out).toEqual({
      model: "openai/gpt-6",
      effectiveSlug: "openai/gpt-6",
      agent: fakeAgent,
      warnings: [],
    });
  });

  it("skips validation when the gate already authorized a fallback, and propagates it", async () => {
    vi.mocked(resolveModelWithGating).mockReturnValue({
      model: "opencode/big-pickle",
      effectiveSlug: "opencode/big-pickle",
      agent: fakeAgent,
      fallback: { from: "google/gemini-3", to: "opencode/big-pickle" },
      warnings: ["» fell back …"],
      validate: false,
    });

    const out = await resolveRunModel({
      slug: "google/gemini-3",
      plan: "none",
      credential: "iwvr_x",
      authorized: new Set<string>(),
      repo,
    });

    expect(validateAgentApiKey).not.toHaveBeenCalled();
    expect(out.fallback).toEqual({ from: "google/gemini-3", to: "opencode/big-pickle" });
    expect(out.warnings).toEqual(["» fell back …"]);
  });

  it("applies the managed-proxy env patch on a successful PAYG mint", async () => {
    vi.mocked(resolveModelWithGating).mockReturnValue({
      model: "opencode/big-pickle",
      effectiveSlug: "opencode/big-pickle",
      agent: fakeAgent,
      fallback: { from: "anthropic/claude-sonnet", to: "opencode/big-pickle" },
      warnings: ["» fell back …"],
      validate: false,
    });
    vi.mocked(resolveAgent).mockReturnValue(fakeAgent);
    const previousBase = process.env.ANTHROPIC_BASE_URL;
    const previousToken = process.env.ANTHROPIC_AUTH_TOKEN;

    try {
      const out = await resolveRunModel({
        slug: undefined,
        plan: "payg",
        credential: "iwvr_x",
        authorized: new Set<string>(),
        repo,
        mint: async (): Promise<ProxyMintResult> => ({
          ok: true,
          token: "tmpx_t",
          endpoint: "https://proxy.test",
        }),
      });

      // the routing decision landed in the process env (the explicit patch),
      // and the proxy-routed model came back with no fallback marker.
      expect(process.env.ANTHROPIC_BASE_URL).toBe("https://proxy.test");
      expect(process.env.ANTHROPIC_AUTH_TOKEN).toBe("tmpx_t");
      expect(out.model).toBe("anthropic/claude-sonnet");
      expect(out.fallback).toBeUndefined();
      expect(validateAgentApiKey).not.toHaveBeenCalled();
    } finally {
      if (previousBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = previousBase;
      if (previousToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = previousToken;
    }
  });
});
