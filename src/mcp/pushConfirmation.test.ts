import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#app/utils/cli", () => ({ log: { info: vi.fn(), warning: vi.fn(), debug: vi.fn() } }));

import {
  confirmPush,
  confirmsPushIn,
  type ElicitationHost,
  isUnattendedRun,
  type PushPlan,
  pushDigest,
} from "#app/mcp/pushConfirmation";
import type { ToolState } from "#app/toolState";

const PLAN: PushPlan = {
  target: "https://github.com/o/r fix/s3-encryption",
  targetLabel: "origin/fix/s3-encryption",
  base: "b".repeat(40),
  commit: "c".repeat(40),
  patch: "diff --git a/main.tf b/main.tf\n+  encrypted = true",
  files: ["main.tf"],
};
const AT = new Date("2026-12-05T10:00:00.000Z");

type Answer = Awaited<ReturnType<ElicitationHost["elicit"]>>;

const CAN_ASK = { elicitation: { form: {} } };

function host(
  answer: Answer | Error,
  name = "claude-code",
  clientCapabilities: unknown = CAN_ASK,
): ElicitationHost & {
  elicit: ReturnType<typeof vi.fn>;
} {
  const elicit = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return {
    client: { version: { name } },
    elicit,
    clientCapabilities,
  } as unknown as ElicitationHost & {
    elicit: ReturnType<typeof vi.fn>;
  };
}

// an interactive run unless a test says otherwise: CI and the Action set these on a runner,
// and an unattended run is never asked
beforeEach(() => {
  vi.stubEnv("CI", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
});
afterEach(() => vi.unstubAllEnvs());

const state = (): ToolState => ({}) as ToolState;
const ask = (toolState: ToolState, h: ElicitationHost | undefined, recompute = () => PLAN) =>
  confirmPush({ toolState, host: h, plan: PLAN, recompute, now: () => AT, unattended: false });

describe("pushDigest", () => {
  it("is stable and sensitive to the patch, the target, the base and the commit", () => {
    const digest = pushDigest(PLAN);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(pushDigest({ ...PLAN })).toBe(digest);
    for (const changed of [
      { patch: `${PLAN.patch}\n+  extra = 1` },
      { target: "https://github.com/o/r other-branch" },
      { base: "d".repeat(40) },
      { commit: "e".repeat(40) },
    ]) {
      expect(pushDigest({ ...PLAN, ...changed })).not.toBe(digest);
    }
  });

  it("does not let a value run into its neighbour", () => {
    expect(pushDigest({ ...PLAN, target: "ab", base: "c" })).not.toBe(
      pushDigest({ ...PLAN, target: "a", base: "bc" }),
    );
  });

  it("tells a run with no start commit from one whose patch is empty", () => {
    expect(pushDigest({ ...PLAN, patch: null })).not.toBe(pushDigest({ ...PLAN, patch: "" }));
  });
});

describe("confirmsPushIn", () => {
  it("covers the remediation modes only", () => {
    expect(confirmsPushIn("Remediate")).toBe(true);
    expect(confirmsPushIn("RemediateAndRefactor")).toBe(true);
    for (const mode of ["Refactor", "Assess", "Review", undefined]) {
      expect(confirmsPushIn(mode)).toBe(false);
    }
  });
});

describe("isUnattendedRun", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [{ GITHUB_ACTIONS: "true", CI: "" }, true],
    [{ GITHUB_ACTIONS: "", CI: "true" }, true],
    [{ GITHUB_ACTIONS: "", CI: "1" }, true],
    [{ GITHUB_ACTIONS: "", CI: "" }, false],
    [{ GITHUB_ACTIONS: "false", CI: "0" }, false],
  ])("%j -> %s", (env, expected) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    expect(isUnattendedRun()).toBe(expected);
  });
});

describe("confirmPush", () => {
  it("refuses, and does not ask, when the session that is pushing cannot be told from others", async () => {
    // several HTTP sessions and a call that names none of them: a client that can be asked
    // must not be treated as one that cannot, or the push would go out unconfirmed
    const toolState = state();
    const h = { ...host({ action: "accept", content: { confirm: true } }), sessionAmbiguous: true };
    await expect(ask(toolState, h)).rejects.toThrow(/push blocked.*does not say which one/s);
    expect(h.elicit).not.toHaveBeenCalled();
    expect(toolState.pushConfirmations).toEqual([
      expect.objectContaining({ outcome: "refused", reason: expect.stringContaining("which") }),
    ]);
  });

  it("an unattended run is not affected by an ambiguous session", async () => {
    const toolState = state();
    const h = { ...host({ action: "decline" }), sessionAmbiguous: true };
    const result = await confirmPush({
      toolState,
      host: h,
      plan: PLAN,
      recompute: () => PLAN,
      now: () => AT,
      unattended: true,
    });
    expect(result).toMatchObject({ outcome: "not_confirmed_by_elicitation", reason: "unattended" });
  });

  it("unattended: an Action or CI run is not asked, even by a client that could answer", async () => {
    const toolState = state();
    const h = host({ action: "decline" });
    const result = await confirmPush({
      toolState,
      host: h,
      plan: PLAN,
      recompute: () => PLAN,
      now: () => AT,
      unattended: true,
    });
    expect(h.elicit).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: "not_confirmed_by_elicitation",
      reason: "unattended",
      client: "claude-code",
    });
    expect(toolState.pushConfirmations).toEqual([result]);
  });

  it("unattended is read from the environment when not given", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    const h = host({ action: "accept", content: { confirm: true } });
    const result = await confirmPush({
      toolState: state(),
      host: h,
      plan: PLAN,
      recompute: () => PLAN,
    });
    vi.unstubAllEnvs();
    expect(result.reason).toBe("unattended");
    expect(h.elicit).not.toHaveBeenCalled();
  });

  it("timeout: a question nobody answers is refused and recorded as a timeout", async () => {
    vi.useFakeTimers();
    try {
      const toolState = state();
      const h = {
        client: { version: { name: "claude-code" } },
        clientCapabilities: CAN_ASK,
        elicit: vi.fn(() => new Promise(() => {})),
      };
      const pending = confirmPush({
        toolState,
        host: h as unknown as ElicitationHost,
        plan: PLAN,
        recompute: () => PLAN,
        now: () => AT,
        unattended: false,
        timeoutMs: 5 * 60 * 1000,
      });
      const outcome = expect(pending).rejects.toThrow(/nobody answered .* within 300 seconds/);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await outcome;
      expect(toolState.pushConfirmations).toEqual([
        expect.objectContaining({ outcome: "refused", reason: "timeout" }),
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("timeout: the SDK's own timeout error is recorded the same way", async () => {
    const toolState = state();
    await expect(ask(toolState, host(new Error("Request timed out")))).rejects.toThrow(
      /nobody answered/,
    );
    expect(toolState.pushConfirmations?.[0]).toMatchObject({
      outcome: "refused",
      reason: "timeout",
    });
  });

  it("accepted: asks about the digest and records who said yes, when and about what", async () => {
    const toolState = state();
    const h = host({ action: "accept", content: { confirm: true } });
    const result = await ask(toolState, h);
    expect(result).toEqual({
      outcome: "accepted",
      digest: pushDigest(PLAN),
      client: "claude-code",
      at: AT.toISOString(),
      target: "origin/fix/s3-encryption",
      commit: PLAN.commit,
      action: "accept",
    });
    expect(toolState.pushConfirmations).toEqual([result]);
    const [params] = h.elicit.mock.calls[0] ?? [];
    expect(params.mode).toBe("form");
    expect(params.message).toContain(pushDigest(PLAN));
    expect(params.message).toContain("origin/fix/s3-encryption");
    expect(params.message).toContain("main.tf");
  });

  it("does not ask again for a change it already has a yes for", async () => {
    const toolState = state();
    const h = host({ action: "accept", content: { confirm: true } });
    await ask(toolState, h);
    await ask(toolState, h);
    expect(h.elicit).toHaveBeenCalledTimes(1);
    expect(toolState.pushConfirmations).toHaveLength(1);
  });

  it("declined: refuses, records it, and does not ask about the same change again", async () => {
    const toolState = state();
    const h = host({ action: "decline" });
    await expect(ask(toolState, h)).rejects.toThrow(/declined the confirmation/);
    expect(toolState.pushConfirmations).toEqual([
      expect.objectContaining({
        outcome: "declined",
        action: "decline",
        client: "claude-code",
        digest: pushDigest(PLAN),
      }),
    ]);
    await expect(ask(toolState, h)).rejects.toThrow(/declined this exact change/);
    expect(h.elicit).toHaveBeenCalledTimes(1);
  });

  it("declined: a different change is asked about afresh", async () => {
    const toolState = state();
    const h = host({ action: "decline" });
    await expect(ask(toolState, h)).rejects.toThrow();
    await expect(
      confirmPush({
        toolState,
        host: h,
        plan: { ...PLAN, patch: `${PLAN.patch}\n+  more = 1` },
        recompute: () => PLAN,
      }),
    ).rejects.toThrow(/declined the confirmation/);
    expect(h.elicit).toHaveBeenCalledTimes(2);
  });

  it("dismissed or accepted with the box unticked count as no", async () => {
    await expect(ask(state(), host({ action: "cancel" }))).rejects.toThrow(/dismissed/);
    const toolState = state();
    await expect(
      ask(toolState, host({ action: "accept", content: { confirm: false } })),
    ).rejects.toThrow(/without ticking/);
    expect(toolState.pushConfirmations?.[0]?.outcome).toBe("declined");
  });

  it.each([
    ["advertised nothing", null],
    ["advertised no elicitation", {}],
    ["advertised url elicitation only", { elicitation: { url: {} } }],
  ])("unsupported: a client that %s is not asked, and the push goes on", async (_, caps) => {
    const toolState = state();
    const h = host({ action: "decline" }, "claude-code", caps);
    const result = await ask(toolState, h);
    expect(h.elicit).not.toHaveBeenCalled();
    expect(result.outcome).toBe("not_confirmed_by_elicitation");
    expect(result.reason).toMatch(/did not advertise elicitation/);
    expect(toolState.pushConfirmations).toEqual([result]);
  });

  it("every exception from the request is a refusal, whatever its wording", async () => {
    for (const message of ["Client does not support form elicitation.", "socket hang up"]) {
      const toolState = state();
      await expect(ask(toolState, host(new Error(message)))).rejects.toThrow(/nobody confirmed/);
      expect(toolState.pushConfirmations?.[0]).toMatchObject({
        outcome: "refused",
        reason: expect.stringContaining(message),
      });
    }
  });

  it("unsupported: a call with no way to ask is recorded the same way", async () => {
    const toolState = state();
    const result = await ask(toolState, undefined);
    expect(result).toMatchObject({
      outcome: "not_confirmed_by_elicitation",
      client: null,
      digest: pushDigest(PLAN),
    });
  });

  it("a client that advertised elicitation but failed the request is not one that cannot be asked", async () => {
    const toolState = state();
    await expect(ask(toolState, host(new Error("connection reset")))).rejects.toThrow(
      /nobody confirmed/,
    );
    expect(toolState.pushConfirmations?.[0]).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("connection reset"),
    });
  });

  it("digest mismatch: a plan that changed after the yes is refused and recorded", async () => {
    const toolState = state();
    const changed: PushPlan = { ...PLAN, patch: `${PLAN.patch}\n+  smuggled = true` };
    const h = host({ action: "accept", content: { confirm: true } });
    await expect(ask(toolState, h, () => changed)).rejects.toThrow(
      new RegExp(`Confirmed ${pushDigest(PLAN)}, but the branch now yields ${pushDigest(changed)}`),
    );
    expect(toolState.pushConfirmations).toEqual([
      expect.objectContaining({
        outcome: "refused",
        action: "accept",
        reason: expect.stringContaining("plan changed after the confirmation"),
      }),
    ]);
    // and the yes does not carry over: the next push asks again
    const again = host({ action: "accept", content: { confirm: true } });
    await expect(ask(toolState, again)).resolves.toMatchObject({ outcome: "accepted" });
    expect(again.elicit).toHaveBeenCalledTimes(1);
  });
});
