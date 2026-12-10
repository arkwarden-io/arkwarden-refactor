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
vi.mock("#app/utils/agent/vertex", () => ({
  materializeVertexCredentials: vi.fn(() => undefined),
}));

import { resolveModelAndAuth } from "#app/phases/resolveModelAndAuth";
import { resolveRunModel } from "#app/utils/agent/modelResolver";
import { materializeVertexCredentials } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";

const fakeAgent = { name: "opencode" } as never;

function makeParams(toolState: Partial<ToolState> = {}) {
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
    const toolState = {} as ToolState;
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
    const toolState = {} as ToolState;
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
    const toolState = {} as ToolState;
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
