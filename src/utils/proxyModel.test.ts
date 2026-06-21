import { describe, expect, it } from "vitest";
import type { Agent } from "#app/agents/index";
import type { ModelGateResult } from "#app/utils/agent";
import {
  applyManagedProxy,
  classifyProxyMint,
  managedProxyEnv,
  type ProxyMintResult,
} from "#app/utils/proxyModel";

const fakeAgent = { name: "claude" } as unknown as Agent;
const resolveAgent = () => fakeAgent;

/** A gate where the free fallback engaged (no BYO key for the requested model). */
function fallbackGate(): ModelGateResult {
  return {
    model: "opencode/big-pickle",
    effectiveSlug: "opencode/big-pickle",
    agent: fakeAgent,
    fallback: { from: "anthropic/claude-sonnet", to: "opencode/big-pickle" },
    warnings: ["» fell back …"],
    validate: false,
  };
}

describe("classifyProxyMint", () => {
  it("maps status + body to a mint result", () => {
    expect(classifyProxyMint(200, { token: "tmpx_x", endpoint: "https://p" })).toEqual({
      ok: true,
      token: "tmpx_x",
      endpoint: "https://p",
    });
    expect(classifyProxyMint(200, { token: "tmpx_x" })).toEqual({ ok: false, reason: "transient" });
    expect(classifyProxyMint(402, null)).toEqual({ ok: false, reason: "requires_card" });
    expect(classifyProxyMint(501, null)).toEqual({ ok: false, reason: "unconfigured" });
    expect(classifyProxyMint(503, null)).toEqual({ ok: false, reason: "transient" });
  });
});

describe("managedProxyEnv", () => {
  it("points the Anthropic harness at the proxy (base URL + auth token, not Bedrock mode)", () => {
    expect(managedProxyEnv("tmpx_t", "https://proxy")).toEqual({
      ANTHROPIC_BASE_URL: "https://proxy",
      ANTHROPIC_AUTH_TOKEN: "tmpx_t",
    });
  });
});

describe("applyManagedProxy", () => {
  const mintWith = (result: ProxyMintResult) => async () => result;

  it("is a no-op when there is no fallback (a BYO key is present)", async () => {
    const gate: ModelGateResult = {
      model: "anthropic/claude-sonnet",
      effectiveSlug: undefined,
      agent: fakeAgent,
      warnings: [],
      validate: true,
    };
    const out = await applyManagedProxy({
      gate,
      plan: "payg",
      credential: "tmnd_x",
      resolveAgent,
      mint: mintWith({ ok: true, token: "t", endpoint: "e" }),
    });
    expect(out).toBe(gate);
  });

  it("is a no-op on a free (non-PAYG) plan", async () => {
    const gate = fallbackGate();
    const out = await applyManagedProxy({
      gate,
      plan: "none",
      credential: "tmnd_x",
      resolveAgent,
      mint: mintWith({ ok: true, token: "t", endpoint: "e" }),
    });
    expect(out).toBe(gate);
  });

  it("routes the requested model through the proxy on a successful mint (PAYG, no key)", async () => {
    const env: Record<string, string> = {};
    const out = await applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "tmnd_x",
      resolveAgent,
      mint: mintWith({ ok: true, token: "tmpx_t", endpoint: "https://proxy" }),
      setEnv: (e) => Object.assign(env, e),
    });
    expect(out.model).toBe("anthropic/claude-sonnet");
    expect(out.fallback).toBeUndefined();
    expect(out.validate).toBe(false);
    expect(env).toEqual({ ANTHROPIC_BASE_URL: "https://proxy", ANTHROPIC_AUTH_TOKEN: "tmpx_t" });
  });

  it("throws a BillingError when the org has no payment method (402)", async () => {
    await expect(
      applyManagedProxy({
        gate: fallbackGate(),
        plan: "payg",
        credential: "tmnd_x",
        resolveAgent,
        mint: mintWith({ ok: false, reason: "requires_card" }),
      }),
    ).rejects.toThrow(/payment method/i);
  });

  it("keeps the free fallback when the proxy is not configured (501) or transient", async () => {
    for (const reason of ["unconfigured", "transient"] as const) {
      const gate = fallbackGate();
      const out = await applyManagedProxy({
        gate,
        plan: "payg",
        credential: "tmnd_x",
        resolveAgent,
        mint: mintWith({ ok: false, reason }),
      });
      expect(out.model).toBe("opencode/big-pickle");
      expect(out.warnings.some((w) => w.includes(reason))).toBe(true);
    }
  });
});
