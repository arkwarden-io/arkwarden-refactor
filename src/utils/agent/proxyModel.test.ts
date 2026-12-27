import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "#app/agents/index";
import type { ModelGateResult } from "#app/utils/agent/agent";
import {
  applyManagedProxy,
  applyModelEnv,
  classifyProxyMint,
  hasManagedProxySession,
  managedGatewayClaudeEnv,
  managedGatewayModel,
  managedOneModelEnv,
  managedProxyEnv,
  managedProxyModel,
  mintProxyToken,
  type ProxyMint,
  type ProxyMintResult,
  refreshManagedProxyToken,
  resetManagedProxySession,
  usageCostScale,
} from "#app/utils/agent/proxyModel";
import { BillingError } from "#app/utils/cloud/billingErrors";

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
    modelSource: "free_fallback",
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

  it("carries the model the Cloud resolved the request to", () => {
    expect(
      classifyProxyMint(200, {
        token: "tmpx_x",
        endpoint: "https://p",
        model: " openai/gpt-6.3-astra ",
      }),
    ).toEqual({ ok: true, token: "tmpx_x", endpoint: "https://p", model: "openai/gpt-6.3-astra" });
    expect(classifyProxyMint(200, { token: "t", endpoint: "https://p", model: 3 })).toEqual({
      ok: true,
      token: "t",
      endpoint: "https://p",
    });
  });

  it("maps model_not_in_zone to its own reason, whatever status carries it", () => {
    for (const status of [400, 403, 409, 501]) {
      expect(
        classifyProxyMint(status, { code: "model_not_in_zone", message: "Not served in EU." }),
      ).toEqual({
        ok: false,
        reason: "model_not_in_zone",
        cloudCode: "model_not_in_zone",
        cloudMessage: "Not served in EU.",
      });
    }
    // other 403s and 501s keep their classes
    expect(classifyProxyMint(403, { code: "router_requires_upgrade" })).toMatchObject({
      reason: "requires_upgrade",
    });
    expect(classifyProxyMint(501, { code: "managed_model_unavailable" })).toEqual({
      ok: false,
      reason: "model_unavailable",
    });
  });

  it("keeps the Cloud's code and message on a 402 or 403 and ignores non-string ones", () => {
    expect(
      classifyProxyMint(402, {
        code: "prepaid_balance_empty",
        message: "Top up on the Billing page.",
      }),
    ).toEqual({
      ok: false,
      reason: "requires_card",
      cloudCode: "prepaid_balance_empty",
      cloudMessage: "Top up on the Billing page.",
    });
    expect(
      classifyProxyMint(403, { code: "router_requires_upgrade", message: "Upgrade." }),
    ).toEqual({
      ok: false,
      reason: "requires_upgrade",
      cloudCode: "router_requires_upgrade",
      cloudMessage: "Upgrade.",
    });
    expect(classifyProxyMint(402, { code: 7, message: "  " })).toEqual({
      ok: false,
      reason: "requires_card",
    });
  });

  it("reads the token's expiry when the Cloud sends one, and ignores an unreadable one", () => {
    expect(
      classifyProxyMint(200, {
        token: "tmpx_x",
        endpoint: "https://p",
        expires_at: "2026-11-20T01:00:00.000Z",
      }),
    ).toEqual({
      ok: true,
      token: "tmpx_x",
      endpoint: "https://p",
      expiresAtMs: Date.parse("2026-11-20T01:00:00.000Z"),
    });
    expect(
      classifyProxyMint(200, { token: "tmpx_x", endpoint: "https://p", expires_at: "soon" }),
    ).toEqual({ ok: true, token: "tmpx_x", endpoint: "https://p" });
  });

  it("splits the two 501s: proxy not deployed vs proxy will not serve that model", () => {
    expect(classifyProxyMint(501, { code: "managed_model_proxy_unconfigured" })).toEqual({
      ok: false,
      reason: "unconfigured",
    });
    expect(classifyProxyMint(501, { code: "managed_model_unavailable" })).toEqual({
      ok: false,
      reason: "model_unavailable",
    });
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

  // a successful mint engages the module's managed session (dcf87c9); without a
  // reset it leaks into the describe blocks that assume no managed route yet
  afterEach(() => resetManagedProxySession());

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
      credential: "akw_x",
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
      credential: "akw_x",
      resolveAgent,
      mint: mintWith({ ok: true, token: "t", endpoint: "e" }),
    });
    expect(out).toBe(gate);
  });

  it("routes the requested model through the proxy on a successful mint (PAYG, no key)", async () => {
    const out = await applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "akw_x",
      resolveAgent,
      mint: mintWith({ ok: true, token: "tmpx_t", endpoint: "https://proxy" }),
    });
    expect(out.model).toBe("anthropic/claude-sonnet");
    expect(out.fallback).toBeUndefined();
    expect(out.validate).toBe(false);
    expect(out.modelSource).toBe("managed");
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
      credential: "akw_x",
      resolveAgent,
      slug: "anthropic/claude-fable",
      mint: async ({ model }) => {
        seen.push(model ?? "");
        return { ok: true, token: "tmpx_t", endpoint: "https://proxy" };
      },
    });
    // The BYOK gate collapsed Fable → Opus, but the managed proxy CAN serve Fable,
    // so we mint (and route) for the user's actual choice.
    expect(seen).toEqual(["anthropic/claude-fable-5-2"]);
    expect(out.model).toBe("anthropic/claude-fable-5-2");
  });

  it("throws a BillingError upsell when the managed model needs a higher plan (403)", async () => {
    await expect(
      applyManagedProxy({
        gate: fallbackGate(),
        plan: "payg",
        credential: "akw_x",
        resolveAgent,
        slug: "anthropic/claude-fable",
        mint: mintWith({ ok: false, reason: "requires_upgrade" }),
      }),
    ).rejects.toThrow(/not included/i);
  });

  it("throws a BillingError when the org has no payment method (402)", async () => {
    await expect(
      applyManagedProxy({
        gate: fallbackGate(),
        plan: "payg",
        credential: "akw_x",
        resolveAgent,
        mint: mintWith({ ok: false, reason: "requires_card" }),
      }),
    ).rejects.toThrow(/payment method/i);
  });

  it("carries the Cloud's own code and message into the BillingError on a 402 or 403", async () => {
    const run = (mint: ProxyMint) =>
      applyManagedProxy({
        gate: fallbackGate(),
        plan: "payg",
        credential: "akw_x",
        resolveAgent,
        mint,
      });

    const empty = await run(
      mintWith({
        ok: false,
        reason: "requires_card",
        cloudCode: "prepaid_balance_empty",
        cloudMessage: "Your prepaid balance is used up.",
      }),
    ).catch((e: unknown) => e);
    expect(empty).toBeInstanceOf(BillingError);
    expect(empty).toMatchObject({
      code: "prepaid_balance_empty",
      message: "Your prepaid balance is used up.",
      fromCloud: true,
    });

    const upgrade = await run(
      mintWith({
        ok: false,
        reason: "requires_upgrade",
        cloudCode: "router_requires_upgrade",
        cloudMessage: "On the Team plan.",
      }),
    ).catch((e: unknown) => e);
    expect(upgrade).toMatchObject({
      code: "router_requires_upgrade",
      message: "On the Team plan.",
      fromCloud: true,
    });

    const bare = await run(mintWith({ ok: false, reason: "requires_card" })).catch(
      (e: unknown) => e,
    );
    expect(bare).toMatchObject({ code: "router_requires_card", fromCloud: false });
  });

  it("keeps the free fallback when the proxy is unconfigured or does not serve the model", async () => {
    // The note is prose, not the enum: a reader looking at a run that quietly
    // changed model needs to know WHICH of these happened.
    const notes = {
      unconfigured: /not configured/i,
      model_unavailable: /does not serve that model/i,
    } as const;

    for (const [reason, note] of Object.entries(notes)) {
      const gate = fallbackGate();
      const out = await applyManagedProxy({
        gate,
        plan: "payg",
        credential: "akw_x",
        resolveAgent,
        mint: mintWith({ ok: false, reason: reason as keyof typeof notes }),
      });
      expect(out.model).toBe("opencode/big-pickle");
      expect(out.modelSource).toBe("free_fallback");
      expect(out.envToApply).toBeUndefined();
      expect(out.warnings.some((w) => note.test(w))).toBe(true);
      expect(out.warnings.some((w) => w.includes(reason))).toBe(false);
    }
  });
});

describe("applyManagedProxy — a transient mint failure", () => {
  it("fails a PAYG run instead of quietly moving it to the free model", async () => {
    await expect(
      applyManagedProxy({
        gate: fallbackGate(),
        plan: "payg",
        credential: "akw_x",
        resolveAgent,
        mint: async () => ({ ok: false, reason: "transient" }),
      }),
    ).rejects.toThrow(/managed-model proxy could not be reached.*free fallback/i);
  });
});

describe("mintProxyToken", () => {
  const response = (status: number, body: unknown = null, headers: Record<string, string> = {}) =>
    ({
      status,
      ok: status < 300,
      headers: new Headers(headers),
      json: async () => body,
    }) as Response;
  const good = { token: "tmpx_ok", endpoint: "https://proxy.example" };

  it("retries a 503 and a dropped connection, then uses the token", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(503))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(response(200, good));
    const result = await mintProxyToken({ credential: "akw_x", fetchImpl, delaysMs: [0, 0] });
    expect(result).toMatchObject({ ok: true, token: "tmpx_ok" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("gives up as transient after the last retry", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(429, null, { "retry-after": "0" }));
    const result = await mintProxyToken({ credential: "akw_x", fetchImpl, delaysMs: [0, 0] });
    expect(result).toEqual({ ok: false, reason: "transient" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("asks three times on a 429 however long the waits, but goes on through an outage", async () => {
    const delaysMs = [0, 0, 0, 0, 0, 0];
    const limited = vi.fn().mockResolvedValue(response(429, null, { "retry-after": "0" }));
    await mintProxyToken({ credential: "akw_x", fetchImpl: limited, delaysMs });
    expect(limited).toHaveBeenCalledTimes(3);
    const down = vi.fn().mockResolvedValue(response(503));
    await mintProxyToken({ credential: "akw_x", fetchImpl: down, delaysMs });
    expect(down).toHaveBeenCalledTimes(7);
  });

  const repoLimit = {
    code: "prepaid_repo_limit",
    message: "This repository already has 3 managed-model tokens that have not been used yet.",
  };

  it("retries a repository token limit, then reports it with the Cloud's message", async () => {
    const fetchImpl = vi.fn(async () => response(429, repoLimit, { "retry-after": "0" }));
    const result = await mintProxyToken({ credential: "akw_x", fetchImpl, delaysMs: [0, 0] });
    expect(result).toEqual({
      ok: false,
      reason: "prepaid_repo_limit",
      cloudCode: repoLimit.code,
      cloudMessage: repoLimit.message,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("uses the token when a place frees up during the retries", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(429, repoLimit))
      .mockResolvedValueOnce(response(200, good));
    const result = await mintProxyToken({ credential: "akw_x", fetchImpl, delaysMs: [0, 0] });
    expect(result).toMatchObject({ ok: true, token: "tmpx_ok" });
  });

  it("stops the run on a repository token limit instead of using the free model", async () => {
    const stopped = await applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "akw_x",
      resolveAgent,
      mint: async () => ({
        ok: false,
        reason: "prepaid_repo_limit",
        cloudCode: repoLimit.code,
        cloudMessage: repoLimit.message,
      }),
    }).catch((e: unknown) => e);
    expect(stopped).toBeInstanceOf(BillingError);
    expect(stopped).toMatchObject({
      code: repoLimit.code,
      message: repoLimit.message,
      fromCloud: true,
    });
  });

  it("retries a bare 500, then uses the token", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response(500))
      .mockResolvedValueOnce(response(200, good));
    const result = await mintProxyToken({ credential: "akw_x", fetchImpl, delaysMs: [0, 0] });
    expect(result).toMatchObject({ ok: true, token: "tmpx_ok" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["managed_model_proxy_unconfigured", "unconfigured"],
    ["managed_model_unavailable", "model_unavailable"],
  ])("classifies a 501 (%s) as %s without retrying it", async (code, reason) => {
    const fetchImpl = vi.fn().mockResolvedValue(response(501, { code }));
    const result = await mintProxyToken({ credential: "akw_x", fetchImpl, delaysMs: [0, 0] });
    expect(result).toEqual({ ok: false, reason });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not retry a billing refusal", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(402, { message: "no card" }));
    const result = await mintProxyToken({ credential: "akw_x", fetchImpl, delaysMs: [0, 0] });
    expect(result).toMatchObject({ ok: false, reason: "requires_card" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("managedProxyModel", () => {
  it("returns the undeprecated resolve for an Anthropic slug (Fable stays Fable)", () => {
    expect(managedProxyModel("anthropic/claude-fable")).toBe("anthropic/claude-fable-5-2");
    expect(managedProxyModel("anthropic/claude-opus")).toBe("anthropic/claude-opus-5-5");
  });

  it("returns a gateway-only id whole, prefix included", () => {
    expect(managedProxyModel("openai/gpt-6.3-astra")).toBe("openai/gpt-6.3-astra");
    expect(managedProxyModel("google/gemini-4-neon-fast")).toBe("google/gemini-4-neon-fast");
  });

  it("is a no-op for non-Anthropic and missing slugs (proxy keeps the gate model)", () => {
    expect(managedProxyModel("openai/gpt")).toBeUndefined();
    expect(managedProxyModel(undefined)).toBeUndefined();
  });
});

describe("managedGatewayClaudeEnv", () => {
  it("names the one minted model on every request path and switches off Claude-only shapes", () => {
    const env = managedGatewayClaudeEnv("openai/gpt-6.3-astra");
    for (const key of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]) {
      expect(env[key]).toBe("openai/gpt-6.3-astra");
    }
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_THINKING).toBe("1");
  });
});

describe("managedOneModelEnv", () => {
  it("pins the background and subagent models of a managed Claude run, and leaves thinking on", () => {
    const env = managedOneModelEnv("claude-opus-5-5");
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("claude-opus-5-5");
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-opus-5-5");
    expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("claude-opus-5-5");
    expect(env.CLAUDE_CODE_DISABLE_THINKING).toBeUndefined();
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

describe("refreshManagedProxyToken", () => {
  const T0 = Date.parse("2026-11-20T00:00:00.000Z");
  const key = "ANTHROPIC_AUTH_TOKEN";
  const previous = process.env[key];

  afterEach(() => {
    resetManagedProxySession();
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });

  /** Engage the managed route with a first token that expires `ttlMs` after T0. */
  async function engage(ttlMs: number | undefined) {
    await applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "akw_x",
      resolveAgent,
      mint: async () => ({
        ok: true,
        token: "tmpx_first",
        endpoint: "https://proxy",
        ...(ttlMs === undefined ? {} : { expiresAtMs: T0 + ttlMs }),
      }),
    });
  }

  function recordingMint(token: string, ttlMs: number) {
    const calls: Array<{ credential: string; model?: string | undefined }> = [];
    const mint = async (opts: { credential: string; model?: string | undefined }) => {
      calls.push(opts);
      return { ok: true, token, endpoint: "https://proxy", expiresAtMs: T0 + ttlMs } as const;
    };
    return { calls, mint };
  }

  it("does nothing before a managed route was engaged", async () => {
    const { calls, mint } = recordingMint("tmpx_new", 3_600_000);
    expect(hasManagedProxySession()).toBe(false);
    expect(await refreshManagedProxyToken({ force: true, now: T0, mint })).toBe(false);
    expect(calls).toEqual([]);
  });

  it("leaves a token with more than five minutes left alone", async () => {
    await engage(3_600_000);
    const { calls, mint } = recordingMint("tmpx_new", 7_200_000);
    expect(hasManagedProxySession()).toBe(true);
    expect(await refreshManagedProxyToken({ now: T0 + 54 * 60_000, mint })).toBe(false);
    expect(calls).toEqual([]);
  });

  it("re-mints for the same model once under five minutes remain, and publishes the new token", async () => {
    await engage(3_600_000);
    const { calls, mint } = recordingMint("tmpx_second", 7_200_000);
    expect(await refreshManagedProxyToken({ now: T0 + 56 * 60_000, mint })).toBe(true);
    expect(calls).toEqual([{ credential: "akw_x", model: "anthropic/claude-sonnet" }]);
    expect(process.env[key]).toBe("tmpx_second");
    // the new expiry is remembered, so the next check is quiet again
    expect(await refreshManagedProxyToken({ now: T0 + 57 * 60_000, mint })).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("re-mints on demand after a 401 whatever the clock says", async () => {
    await engage(3_600_000);
    const { calls, mint } = recordingMint("tmpx_forced", 7_200_000);
    expect(await refreshManagedProxyToken({ force: true, now: T0 + 60_000, mint })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(process.env[key]).toBe("tmpx_forced");
  });

  it("keeps the old token when the mint fails or throws", async () => {
    await engage(3_600_000);
    process.env[key] = "tmpx_first";
    const refused = async () => ({ ok: false, reason: "transient" }) as const;
    expect(await refreshManagedProxyToken({ force: true, mint: refused })).toBe(false);
    const thrown = async (): Promise<ProxyMintResult> => {
      throw new Error("boom");
    };
    expect(await refreshManagedProxyToken({ force: true, mint: thrown })).toBe(false);
    expect(process.env[key]).toBe("tmpx_first");
  });

  it("shares one mint between concurrent callers", async () => {
    await engage(3_600_000);
    const { calls, mint } = recordingMint("tmpx_shared", 7_200_000);
    const [a, b] = await Promise.all([
      refreshManagedProxyToken({ force: true, mint }),
      refreshManagedProxyToken({ force: true, mint }),
    ]);
    expect([a, b]).toEqual([true, true]);
    expect(calls).toHaveLength(1);
  });

  it("does not guess when the token's expiry is unknown", async () => {
    await engage(undefined);
    const { calls, mint } = recordingMint("tmpx_new", 7_200_000);
    expect(await refreshManagedProxyToken({ now: T0 + 3_000_000_000, mint })).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("usageCostScale", () => {
  afterEach(() => resetManagedProxySession());

  const engage = (costScale?: number) =>
    applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "akw_x",
      resolveAgent,
      mint: async () => ({
        ok: true,
        token: "tmpx_t",
        endpoint: "https://proxy",
        ...(costScale === undefined ? {} : { costScale }),
      }),
    });

  it("is 1 on a BYO key, where the provider's own price is the bill", () => {
    expect(usageCostScale()).toBe(1);
  });

  it("is whatever the Cloud returned with the token once the managed route is engaged", async () => {
    await engage(2.5);
    expect(usageCostScale()).toBe(2.5);
  });

  it("is 1 when the Cloud sent none", async () => {
    await engage();
    expect(usageCostScale()).toBe(1);
  });

  it("follows the factor a fresh token carries", async () => {
    await engage(2);
    const mint: ProxyMint = async () => ({
      ok: true,
      token: "tmpx_new",
      endpoint: "https://proxy",
      costScale: 3,
    });
    expect(await refreshManagedProxyToken({ force: true, mint })).toBe(true);
    expect(usageCostScale()).toBe(3);
  });

  it("is read from the mint's cost_scale, and ignored unless a finite positive number", () => {
    const body = (cost_scale: unknown) => ({
      token: "tmpx_t",
      endpoint: "https://proxy.example",
      cost_scale,
    });
    expect(classifyProxyMint(200, body(2))).toMatchObject({ ok: true, costScale: 2 });
    for (const bad of [0, -1, Number.NaN, "2", null, undefined]) {
      expect(classifyProxyMint(200, body(bad))).not.toHaveProperty("costScale");
    }
  });
});

describe("applyManagedProxy — gateway models (openai/, google/)", () => {
  const mintWith = (result: ProxyMintResult) => async () => result;
  const ok = (model?: string): ProxyMintResult => ({
    ok: true,
    token: "tmpx_g",
    endpoint: "https://proxy",
    ...(model ? { model } : {}),
  });
  const gateFor = (from: string): ModelGateResult => ({
    ...fallbackGate(),
    fallback: { from, to: "opencode/big-pickle" },
  });

  afterEach(() => resetManagedProxySession());

  it("mints for the id and runs the model the Cloud returned, recording it for the harness", async () => {
    const out = await applyManagedProxy({
      gate: gateFor("openai/gpt-6.3-astra"),
      plan: "payg",
      credential: "akw_x",
      slug: "openai/gpt-6.3-astra",
      resolveAgent,
      mint: mintWith(ok("openai/gpt-6.3-astra")),
    });
    expect(out.model).toBe("openai/gpt-6.3-astra");
    expect(out.fallback).toBeUndefined();
    expect(managedGatewayModel()).toBe("openai/gpt-6.3-astra");
  });

  it("stops the run when the Cloud names no model for a gateway id", async () => {
    await expect(
      applyManagedProxy({
        gate: gateFor("google/gemini-4-carbon"),
        plan: "payg",
        credential: "akw_x",
        slug: "google/gemini-4-carbon",
        resolveAgent,
        mint: mintWith(ok()),
      }),
    ).rejects.toThrow(/did not say which model serves google\/gemini-4-carbon/);
    expect(hasManagedProxySession()).toBe(false);
  });

  it("re-mints for the requested id", async () => {
    await applyManagedProxy({
      gate: gateFor("google/gemini-4-carbon"),
      plan: "payg",
      credential: "akw_x",
      slug: "google/gemini-4-carbon",
      resolveAgent,
      mint: mintWith({ ...ok("google/gemini-4-carbon"), expiresAtMs: 1 } as ProxyMintResult),
    });
    const seen: string[] = [];
    await refreshManagedProxyToken({
      force: true,
      mint: async ({ model }) => {
        seen.push(model ?? "");
        return ok("google/gemini-4-carbon");
      },
    });
    expect(seen).toEqual(["google/gemini-4-carbon"]);
  });

  it("throws a BillingError for model_not_in_zone, with the Cloud's message when it sent one", async () => {
    const run = (result: ProxyMintResult) =>
      applyManagedProxy({
        gate: gateFor("openai/gpt-6.1-terra"),
        plan: "payg",
        credential: "akw_x",
        slug: "openai/gpt-6.1-terra",
        resolveAgent,
        mint: mintWith(result),
      });
    const withMessage = await run({
      ok: false,
      reason: "model_not_in_zone",
      cloudCode: "model_not_in_zone",
      cloudMessage: "GPT 6.1 Terra is not served in the Japan zone.",
    }).catch((e: unknown) => e);
    expect(withMessage).toBeInstanceOf(BillingError);
    expect(withMessage).toMatchObject({
      code: "model_not_in_zone",
      fromCloud: true,
      message: "GPT 6.1 Terra is not served in the Japan zone.",
    });

    const bare = await run({ ok: false, reason: "model_not_in_zone" }).catch((e: unknown) => e);
    expect(bare).toBeInstanceOf(BillingError);
    expect(bare).toMatchObject({ code: "model_not_in_zone", fromCloud: false });
    expect((bare as Error).message).toMatch(/openai\/gpt-6\.1-terra.*inference zone/);
  });

  it("leaves a Claude model's route as it was: no gateway model recorded", async () => {
    await applyManagedProxy({
      gate: fallbackGate(),
      plan: "payg",
      credential: "akw_x",
      slug: "anthropic/claude-sonnet",
      resolveAgent,
      mint: mintWith(ok("anthropic/claude-sonnet-5-5")),
    });
    expect(hasManagedProxySession()).toBe(true);
    expect(managedGatewayModel()).toBeUndefined();
  });
});
