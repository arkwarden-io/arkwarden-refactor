import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudToolContext } from "#app/mcp/capabilityContext";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";

vi.mock("#app/utils/cloud/cloudClient", () => ({ cloudRequest: vi.fn() }));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), warning: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

/**
 * The PATCH half of `patchWorkflowRunFields`. `patchWorkflowRunFields.test.ts`
 * pins the usage aggregation; this pins what reaches the wire — which fields are
 * sent, which are dropped as invalid, and when nothing is sent at all — plus the
 * failure posture: a PATCH that cannot land must warn and never fail the run.
 */
const patched = vi.mocked(cloudRequest);
const ctx = { runId: "run-1", apiToken: "tok" } as unknown as CloudToolContext;

beforeEach(() => {
  patched.mockReset();
  patched.mockResolvedValue(new Response("", { status: 200 }));
});

describe("patchWorkflowRunFields — the body", () => {
  it("sends string artifact ids and numeric usage in one PATCH with the run's credential", async () => {
    await patchWorkflowRunFields(ctx, { prNodeId: "PR_1", inputTokens: 10, costUsd: 0.25 });
    expect(patched).toHaveBeenCalledTimes(1);
    expect(patched.mock.calls[0]![0]).toMatchObject({
      path: "/api/workflow-run/run-1",
      method: "PATCH",
      credential: "tok",
      json: { prNodeId: "PR_1", inputTokens: 10, costUsd: 0.25 },
      timeoutMs: 10_000,
    });
  });

  it("drops empty strings, negatives, NaN and non-numbers rather than sending them", async () => {
    await patchWorkflowRunFields(ctx, {
      prNodeId: "",
      issueNodeId: "I_1",
      inputTokens: -1,
      outputTokens: Number.NaN,
      cacheReadTokens: "7" as never,
      cacheWriteTokens: 0,
    });
    expect(patched.mock.calls[0]![0]).toMatchObject({
      json: { issueNodeId: "I_1", cacheWriteTokens: 0 },
    });
  });

  it("sends nothing when every field is dropped", async () => {
    await patchWorkflowRunFields(ctx, { prNodeId: "", inputTokens: -1 });
    expect(patched).not.toHaveBeenCalled();
  });

  it("sends nothing without a run id or a credential — a manual dispatch reserved no row", async () => {
    await patchWorkflowRunFields({ apiToken: "tok" } as unknown as CloudToolContext, {
      prNodeId: "x",
    });
    await patchWorkflowRunFields({ runId: "run-1", apiToken: "" } as unknown as CloudToolContext, {
      prNodeId: "x",
    });
    expect(patched).not.toHaveBeenCalled();
  });
});

describe("patchWorkflowRunFields — failure is best-effort", () => {
  it("warns and returns on a non-retryable 404 after ONE attempt", async () => {
    patched.mockResolvedValue(new Response("no such run", { status: 404 }));
    const { log } = await import("#app/utils/cli");
    await expect(patchWorkflowRunFields(ctx, { prNodeId: "PR_1" })).resolves.toBeUndefined();
    expect(patched).toHaveBeenCalledTimes(1);
    expect(vi.mocked(log.warning)).toHaveBeenCalledWith(
      expect.stringMatching(/patchWorkflowRunFields failed: .*404/),
    );
  });

  it("drains the response body on success so the socket returns to the pool", async () => {
    const cancel = vi.fn(async () => {});
    patched.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: { cancel },
    } as unknown as Response);
    await patchWorkflowRunFields(ctx, { prNodeId: "PR_1" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
