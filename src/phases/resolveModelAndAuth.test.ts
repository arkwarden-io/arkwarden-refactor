/**
 * Phase-2 tests — model/auth routing and the bookkeeping around it, against a
 * mocked resolver. What matters here is the ordering the phase doc promises
 * (Vertex credentials materialize only AFTER routing succeeds) and the two
 * tool-state stamps (`model`, `modelFallback`) main() used to write inline.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ToolState } from "#app/toolState";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("#app/utils/agent/modelResolver", () => ({ resolveRunModel: vi.fn() }));
vi.mock("#app/agents/opencodeShared", () => ({ autoSelectsFreeModel: vi.fn(() => false) }));
vi.mock("#app/utils/agent/vertex", () => ({
  materializeVertexCredentials: vi.fn(() => undefined),
}));

import { autoSelectsFreeModel } from "#app/agents/opencodeShared";
import { resolveModelAndAuth } from "#app/phases/resolveModelAndAuth";
import {
  decideFreeModelPolicy,
  FreeModelNotAllowedError,
  type FreeModelPolicy,
} from "#app/utils/agent/freeModelPolicy";
import { resolveRunModel } from "#app/utils/agent/modelResolver";
import { materializeVertexCredentials } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";

const fakeAgent = { name: "opencode" } as never;
const claudeAgent = { name: "claude" } as never;
const ALLOWED: FreeModelPolicy = { allowed: true, why: "public" };
const REFUSED_PRIVATE: FreeModelPolicy = { allowed: false, why: "private" };
const REFUSED_CLOUD: FreeModelPolicy = { allowed: false, why: "cloud" };

function makeParams(toolState: Partial<ToolState> = { freeModelPolicy: ALLOWED }) {
  return {
    payload: { model: "claude-sonnet" } as unknown as ResolvedPayload,
    runContext: {
      plan: "team",
      apiToken: "akw_x",
      repo: { owner: "acme", name: "infra" },
    } as unknown as RunContextData,
    authorizedModels: new Set(["claude-sonnet"]),
    toolState: toolState as ToolState,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveRunModel).mockResolvedValue({
    model: "claude-sonnet-4",
    effectiveSlug: "claude-sonnet",
    agent: fakeAgent,
    warnings: [],
  });
});

describe("resolveModelAndAuth — the run dimensions it records", () => {
  it("records the harness that was routed and the source of the model", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue({
      model: "anthropic/claude-opus-5-5",
      effectiveSlug: "anthropic/claude-opus-5-5",
      agent: claudeAgent,
      warnings: [],
      modelSource: "managed",
    });
    const params = makeParams();
    await resolveModelAndAuth(params);
    expect(params.toolState.harness).toBe("claude");
    expect(params.toolState.modelSource).toBe("managed");
  });

  it("records the free fallback as the source when the route fell back", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue({
      model: "opencode/big-pickle",
      effectiveSlug: "opencode/big-pickle",
      agent: fakeAgent,
      warnings: [],
      fallback: { from: "anthropic/claude-sonnet", to: "opencode/big-pickle" },
      modelSource: "free_fallback",
    });
    const params = makeParams();
    await resolveModelAndAuth(params);
    expect(params.toolState.harness).toBe("opencode");
    expect(params.toolState.modelSource).toBe("free_fallback");
  });

  it("leaves the source unset when the route names none", async () => {
    const params = makeParams();
    await resolveModelAndAuth(params);
    expect(params.toolState.harness).toBe("opencode");
    expect(params.toolState.modelSource).toBeUndefined();
  });
});

describe("resolveModelAndAuth", () => {
  const freeFallback = {
    model: "free-model",
    effectiveSlug: "free",
    agent: fakeAgent,
    warnings: [],
    fallback: { from: "claude-sonnet", to: "free" },
  };

  it("stops a run that would fall back to the free model because the Cloud was unreachable", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(freeFallback);
    const params = makeParams();
    params.runContext = { ...params.runContext, plan: "none", cloudUnreachable: true };
    await expect(resolveModelAndAuth(params)).rejects.toThrow(/could not be reached.*not moved/);
    expect(materializeVertexCredentials).not.toHaveBeenCalled();
  });

  it("still falls back for a run whose Cloud answered (or none is configured)", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(freeFallback);
    const routed = await resolveModelAndAuth(makeParams());
    expect(routed.resolvedModel).toBe("free-model");
  });

  it("does not stop a run with a model of its own when the Cloud was unreachable", async () => {
    const params = makeParams();
    params.runContext = { ...params.runContext, cloudUnreachable: true };
    await expect(resolveModelAndAuth(params)).resolves.toMatchObject({
      resolvedModel: "claude-sonnet-4",
    });
  });

  it("returns the routed agent/model and stamps the effective model on toolState", async () => {
    const toolState = { freeModelPolicy: ALLOWED } as ToolState;
    const routed = await resolveModelAndAuth({ ...makeParams(), toolState });
    expect(routed.agent).toBe(fakeAgent);
    expect(routed.resolvedModel).toBe("claude-sonnet-4");
    expect(toolState.model).toBe("claude-sonnet-4");
  });

  it("falls back to the effective slug for toolState.model when the harness auto-selects", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue({
      model: undefined,
      effectiveSlug: "auto",
      agent: fakeAgent,
      warnings: [],
    });
    const toolState = { freeModelPolicy: ALLOWED } as ToolState;
    await resolveModelAndAuth({ ...makeParams(), toolState });
    expect(toolState.model).toBe("auto");
  });

  it("logs every routing warning and records a fallback on the tool state", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue({
      model: "free-model",
      effectiveSlug: "free",
      agent: fakeAgent,
      warnings: ["w1", "w2"],
      fallback: { from: "claude-sonnet", to: "free" },
    });
    const toolState = { freeModelPolicy: ALLOWED } as ToolState;
    await resolveModelAndAuth({ ...makeParams(), toolState });
    expect(log.warning).toHaveBeenCalledWith("w1");
    expect(log.warning).toHaveBeenCalledWith("w2");
    expect(toolState.modelFallback).toEqual({ from: "claude-sonnet" });
  });

  it("materializes Vertex credentials only AFTER routing succeeds, off the resolved model", async () => {
    vi.mocked(resolveRunModel).mockRejectedValue(new Error("billing"));
    await expect(resolveModelAndAuth(makeParams())).rejects.toThrow("billing");
    // The ordering promise main()'s finally relies on: a routing throw leaves
    // nothing on disk to clean.
    expect(materializeVertexCredentials).not.toHaveBeenCalled();
  });

  it("returns the materialized Vertex handle for main()'s finally to clean", async () => {
    const creds = { secretDir: "/tmp/s", credentialsPath: "/tmp/s/v.json" } as never;
    vi.mocked(materializeVertexCredentials).mockReturnValue(creds);
    const routed = await resolveModelAndAuth(makeParams());
    expect(materializeVertexCredentials).toHaveBeenCalledWith({ model: "claude-sonnet-4" });
    expect(routed.vertexCredentials).toBe(creds);
  });
});

describe("resolveModelAndAuth — the free hosted model is opt-in on private and Cloud-connected repositories", () => {
  const namedFree = {
    model: "opencode/big-pickle",
    effectiveSlug: "opencode/big-pickle",
    agent: fakeAgent,
    warnings: [],
  };
  const freeFallback = {
    model: "opencode/big-pickle",
    effectiveSlug: "opencode/big-pickle",
    agent: fakeAgent,
    warnings: [],
    fallback: { from: "anthropic/claude-sonnet", to: "opencode/big-pickle" },
  };
  const autoSelected = {
    model: undefined,
    effectiveSlug: undefined,
    agent: fakeAgent,
    warnings: [],
  };

  it.each([
    ["private", REFUSED_PRIVATE, /repository is private/],
    ["Cloud-connected", REFUSED_CLOUD, /connected to ArkWarden Cloud/],
  ])(
    "refuses the fallback on a %s repository, naming the three ways out",
    async (_n, policy, why) => {
      vi.mocked(resolveRunModel).mockResolvedValue(freeFallback);
      const toolState = { freeModelPolicy: policy } as ToolState;
      const error = await resolveModelAndAuth({ ...makeParams(), toolState }).catch((e) => e);
      expect(error).toBeInstanceOf(FreeModelNotAllowedError);
      expect(error.message).toMatch(why);
      expect(error.message).toContain("anthropic/claude-sonnet");
      expect(error.message).toMatch(/1\. Set a model key/);
      expect(error.message).toMatch(/2\. Use the managed models/);
      expect(error.message).toContain("3. Accept the free model: set `allow_free_model: true`");
      expect(toolState.modelFallback).toBeUndefined();
      expect(materializeVertexCredentials).not.toHaveBeenCalled();
    },
  );

  it("refuses a run with a free-tier (plan none) org's fallback the same way", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(freeFallback);
    const params = makeParams({ freeModelPolicy: REFUSED_CLOUD });
    params.runContext = { ...params.runContext, plan: "none" };
    await expect(resolveModelAndAuth(params)).rejects.toBeInstanceOf(FreeModelNotAllowedError);
  });

  it.each([
    [false, "refused"],
    [true, "served with the notice"],
  ] as const)(
    "PRC-37: a Free organisation's private repository with allow_free_model %s is %s",
    async (allow, _outcome) => {
      vi.mocked(resolveRunModel).mockResolvedValue(freeFallback);
      const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
      const params = makeParams({
        freeModelPolicy: decideFreeModelPolicy({
          allow,
          visibility: "private",
          cloudConnected: true,
        }),
      });
      params.runContext = { ...params.runContext, plan: "none" };
      const run = resolveModelAndAuth(params);
      if (!allow) {
        await expect(run).rejects.toThrow("set `allow_free_model: true` on the step");
        expect(warning).not.toHaveBeenCalled();
        return;
      }
      await expect(run).resolves.toMatchObject({ resolvedModel: "opencode/big-pickle" });
      expect(warning.mock.calls[0]?.[0]).toMatch(/free model hosted by OpenCode/);
    },
  );

  it("refuses a run whose policy was never decided (counts as refused)", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(freeFallback);
    await expect(resolveModelAndAuth(makeParams({}))).rejects.toBeInstanceOf(
      FreeModelNotAllowedError,
    );
  });

  it("allows the fallback when the policy allows it (opted in, or public and unconnected)", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(freeFallback);
    for (const policy of [ALLOWED, { allowed: true, why: "opted-in" } as const]) {
      const toolState = { freeModelPolicy: policy } as ToolState;
      const routed = await resolveModelAndAuth({ ...makeParams(), toolState });
      expect(routed.resolvedModel).toBe("opencode/big-pickle");
      expect(toolState.modelFallback).toEqual({ from: "anthropic/claude-sonnet" });
    }
  });

  it("refuses an auto-select run that would land on the free model", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(autoSelected);
    vi.mocked(autoSelectsFreeModel).mockReturnValue(true);
    const error = await resolveModelAndAuth(makeParams({ freeModelPolicy: REFUSED_PRIVATE })).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(FreeModelNotAllowedError);
    expect(error.message).toContain("No model is configured");
  });

  it("lets an auto-select run that lands on a paid model through", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(autoSelected);
    vi.mocked(autoSelectsFreeModel).mockReturnValue(false);
    await expect(
      resolveModelAndAuth(makeParams({ freeModelPolicy: REFUSED_PRIVATE })),
    ).resolves.toMatchObject({ resolvedModel: undefined });
  });

  it("does not ask about auto-select for the claude harness, which brings its own auth", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue({ ...autoSelected, agent: claudeAgent });
    await resolveModelAndAuth(makeParams({ freeModelPolicy: REFUSED_PRIVATE }));
    expect(autoSelectsFreeModel).not.toHaveBeenCalled();
  });

  it.each([
    ["private", REFUSED_PRIVATE],
    ["Cloud-connected", REFUSED_CLOUD],
  ])("refuses a free model the run named on a %s repository", async (_n, policy) => {
    vi.mocked(resolveRunModel).mockResolvedValue(namedFree);
    const error = await resolveModelAndAuth(makeParams({ freeModelPolicy: policy })).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(FreeModelNotAllowedError);
    expect(error.message).toContain("The run names the free model opencode/big-pickle.");
    expect(error.message).toContain("allow_free_model: true");
    expect(materializeVertexCredentials).not.toHaveBeenCalled();
  });

  it("warns once when a public repository uses a free model", async () => {
    vi.mocked(resolveRunModel).mockResolvedValue(namedFree);
    const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
    await resolveModelAndAuth(makeParams({ freeModelPolicy: ALLOWED }));
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0]?.[0]).toMatch(/free model.*may be used to improve the model/);
  });

  it("lets a paid model the run named through with no notice", async () => {
    const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
    await expect(
      resolveModelAndAuth(makeParams({ freeModelPolicy: REFUSED_PRIVATE })),
    ).resolves.toMatchObject({ resolvedModel: "claude-sonnet-4" });
    expect(warning).not.toHaveBeenCalled();
  });
});
