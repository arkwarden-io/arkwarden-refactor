import { describe, expect, it } from "vitest";
import type { Agent } from "#app/agents/index";
import type { ModelGateResult } from "#app/utils/agent";
import {
  applyManagedProxy,
  applyModelEnv,
  classifyProxyMint,
  managedProxyEnv,
  managedProxyModel,
  type ProxyMintResult,
  resolveEffectiveModel,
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
    expect(classifyProxyMint(403, null)).toEqual({ ok: false, reason: "requires_upgrade" });
    expect(classifyProxyMint(501, null)).toEqual({ ok: false, reason: "unconfigured" });
    expect(classifyProxyMint(503, null)).toEqual({ ok: false, reason: "transient" });
  });

  it("refuses a cleartext or malformed proxy endpoint (no bearer to http/garbage)", () => {
    expect(classifyProxyMint(200, { token: "tmpx_x", endpoint: "http://p" })).toEqual({
      ok: false,
      reason: "transient",
    });
    expect(classifyProxyMint(200, { token: "tmpx_x", endpoint: "not-a-url" })).toEqual({
      ok: false,
      reason: "transient",
    });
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
    const out = await applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "tmnd_x",
      resolveAgent,
      mint: mintWith({ ok: true, token: "tmpx_t", endpoint: "https://proxy" }),
    });
    expect(out.model).toBe("anthropic/claude-sonnet");
    expect(out.fallback).toBeUndefined();
    expect(out.validate).toBe(false);
    // The env patch is RETURNED, not applied as a hidden side effect.
    expect(out.envToApply).toEqual({
      ANTHROPIC_BASE_URL: "https://proxy",
      ANTHROPIC_AUTH_TOKEN: "tmpx_t",
    });
  });

  it("mints for the chosen managed Claude model — Fable survives the BYOK deprecation", async () => {
    const seen: string[] = [];
    const out = await applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "tmnd_x",
      resolveAgent,
      slug: "anthropic/claude-fable",
      mint: async ({ model }) => {
        seen.push(model ?? "");
        return { ok: true, token: "tmpx_t", endpoint: "https://proxy" };
      },
    });
    // The BYOK gate collapsed Fable → Opus, but the managed proxy CAN serve Fable,
    // so we mint (and route) for the user's actual choice.
    expect(seen).toEqual(["anthropic/claude-fable-5"]);
    expect(out.model).toBe("anthropic/claude-fable-5");
  });

  it("throws a BillingError upsell when the managed model needs a higher plan (403)", async () => {
    await expect(
      applyManagedProxy({
        gate: fallbackGate(),
        plan: "payg",
        credential: "tmnd_x",
        resolveAgent,
        slug: "anthropic/claude-fable",
        mint: mintWith({ ok: false, reason: "requires_upgrade" }),
      }),
    ).rejects.toThrow(/higher plan/i);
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
      expect(out.envToApply).toBeUndefined();
      expect(out.warnings.some((w) => w.includes(reason))).toBe(true);
    }
  });
});

describe("managedProxyModel", () => {
  it("returns the undeprecated resolve for an Anthropic slug (Fable stays Fable)", () => {
    expect(managedProxyModel("anthropic/claude-fable")).toBe("anthropic/claude-fable-5");
    expect(managedProxyModel("anthropic/claude-opus")).toBe("anthropic/claude-opus-4-8");
  });

  it("is a no-op for non-Anthropic and missing slugs (proxy keeps the gate model)", () => {
    expect(managedProxyModel("openai/gpt")).toBeUndefined();
    expect(managedProxyModel(undefined)).toBeUndefined();
  });
});

describe("applyModelEnv", () => {
  it("writes the patch into process.env (the one explicit mutation point)", () => {
    const key = "ANTHROPIC_BASE_URL";
    const previous = process.env[key];
    try {
      applyModelEnv({ [key]: "https://proxy.test" });
      expect(process.env[key]).toBe("https://proxy.test");
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
});

describe("resolveEffectiveModel", () => {
  it("composes the BYOK gate with the proxy overlay; no requested model routes nothing", async () => {
    const out = await resolveEffectiveModel({
      slug: undefined,
      plan: "payg",
      credential: "tmnd_x",
      authorized: new Set<string>(),
      resolveAgent,
      mint: async (): Promise<ProxyMintResult> => ({ ok: true, token: "t", endpoint: "e" }),
    });
    // No slug → no fallback → the managed overlay is a no-op: nothing to route, no env.
    expect(out.envToApply).toBeUndefined();
    expect(out.validate).toBe(true);
  });
});
