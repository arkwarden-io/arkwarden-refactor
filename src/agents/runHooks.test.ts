import { createCostQuota } from "@arkwarden/models/costQuota";
import { createTokenQuota, TokenQuotaExceededError } from "@arkwarden/models/tokenQuota";
import { describe, expect, it, vi } from "vitest";
import { CallCapExceededError, createCallCap } from "#app/agents/callCap";
import { GATE_CORE_SOURCE } from "#app/agents/gateCore";
import {
  type AfterModelEvent,
  type BeforeToolEvent,
  createMeteringHooks,
  type GateDecision,
  type RunHooks,
  settleGateDecision,
} from "#app/agents/runHooks";

// ── the gate core, as the generated scripts embed it ───────────────────────────

type Core = {
  settleGateDecision: typeof settleGateDecision;
  createGateHooks: (config: Record<string, unknown>) => {
    beforeTool: (event: BeforeToolEvent) => GateDecision;
  };
};

/**
 * Evaluate the embedded source the way a script does, with the three helpers
 * the scripts define before it replaced by stubs, so each rule is exercised
 * without a file system or a network.
 */
function loadCore(stubs: {
  webFetchRefusal?: (url: unknown, hosts: string[]) => { host: string; message: string } | null;
  readWritePolicy?: (path: string) => { root: string } | null;
  refuseWrite?: (policy: unknown, path: string, root: string) => string | null;
  lstatSync?: (path: string) => { isFile(): boolean; nlink: number };
}): Core {
  const factory = new Function(
    "webFetchRefusal",
    "readWritePolicy",
    "refuseWrite",
    "lstatSync",
    `${GATE_CORE_SOURCE}\nreturn { settleGateDecision, createGateHooks };`,
  );
  return factory(
    stubs.webFetchRefusal ?? (() => null),
    stubs.readWritePolicy ?? (() => null),
    stubs.refuseWrite ?? (() => null),
    // the policy path is a plain, singly linked file unless a test says otherwise
    stubs.lstatSync ?? (() => ({ isFile: () => true, nlink: 1 })),
  ) as Core;
}

const CONFIG = {
  productName: "ArkWarden",
  deniedTools: ["push_branch"],
  writePolicyPath: "/policy.json",
  webFetchHosts: ["registry.terraform.io"],
};

function event(overrides: Partial<BeforeToolEvent>): BeforeToolEvent {
  return {
    kind: "tool",
    tool: "read",
    bareTool: "read",
    isSubagent: false,
    writePaths: [],
    ...overrides,
  };
}

describe("settleGateDecision", () => {
  it("lets an allow through", () => {
    expect(settleGateDecision({ kind: "allow" })).toEqual({ allow: true });
  });

  it("refuses a deny with its reason, unchanged", () => {
    expect(settleGateDecision({ kind: "deny", reason: "no" })).toEqual({
      allow: false,
      message: "no",
    });
  });

  it("resolves a confirm to a deny that says approval is needed, since CI has no one to ask", () => {
    const settled = settleGateDecision({ kind: "confirm", reason: "push to main" });
    expect(settled.allow).toBe(false);
    if (settled.allow) return;
    expect(settled.message).toContain("approval is needed");
    expect(settled.message).toContain("push to main");
  });

  it("refuses a decision it does not understand rather than allow it", () => {
    const settled = settleGateDecision({ kind: "maybe" } as unknown as GateDecision);
    expect(settled.allow).toBe(false);
  });

  it("is the same function the scripts embed, so they resolve a confirm identically", () => {
    const embedded = loadCore({}).settleGateDecision;
    const decisions: GateDecision[] = [
      { kind: "allow" },
      { kind: "deny", reason: "r" },
      { kind: "confirm", reason: "r" },
    ];
    for (const decision of decisions) {
      expect(embedded(decision)).toEqual(settleGateDecision(decision));
    }
  });
});

describe("the pre-tool gate's decisions", () => {
  it("allows an orchestrator's call to a tool a subagent may not use", () => {
    const gate = loadCore({}).createGateHooks(CONFIG);
    expect(gate.beforeTool(event({ bareTool: "push_branch", isSubagent: false }))).toEqual({
      kind: "allow",
    });
  });

  it("denies a subagent's call to a state-changing tool, naming it", () => {
    const gate = loadCore({}).createGateHooks(CONFIG);
    const decision = gate.beforeTool(event({ bareTool: "push_branch", isSubagent: true }));
    expect(decision.kind).toBe("deny");
    expect((decision as { reason: string }).reason).toContain("denied tool 'push_branch'");
  });

  it("allows a subagent's call to a tool outside the deny set", () => {
    const gate = loadCore({}).createGateHooks(CONFIG);
    expect(gate.beforeTool(event({ bareTool: "read", isSubagent: true }))).toEqual({
      kind: "allow",
    });
  });

  it("denies the native shell and web search outright", () => {
    const gate = loadCore({}).createGateHooks(CONFIG);
    expect(gate.beforeTool(event({ kind: "bash", tool: "bash" }))).toEqual({
      kind: "deny",
      reason: "the native bash tool is disabled in ArkWarden runs.",
    });
    expect(gate.beforeTool(event({ kind: "websearch", tool: "codesearch" }))).toEqual({
      kind: "deny",
      reason: "the native codesearch tool is disabled in ArkWarden runs.",
    });
  });

  it("allows a fetch the host check passes and denies one it refuses, recording the host", () => {
    const refused = vi.fn();
    const core = loadCore({
      webFetchRefusal: (url) =>
        String(url).includes("evil") ? { host: "evil.example", message: "refused: evil" } : null,
    });
    const gate = core.createGateHooks({ ...CONFIG, onWebFetchRefusal: refused });
    expect(
      gate.beforeTool(event({ kind: "webfetch", url: "https://registry.terraform.io" })),
    ).toEqual({
      kind: "allow",
    });
    expect(refused).not.toHaveBeenCalled();
    expect(gate.beforeTool(event({ kind: "webfetch", url: "https://evil.example/x" }))).toEqual({
      kind: "deny",
      reason: "refused: evil",
    });
    expect(refused).toHaveBeenCalledWith("evil.example");
  });

  it("denies a subagent's write before it reads any policy", () => {
    const readWritePolicy = vi.fn(() => null);
    const gate = loadCore({ readWritePolicy }).createGateHooks(CONFIG);
    const decision = gate.beforeTool(event({ kind: "write", tool: "Write", isSubagent: true }));
    expect(decision.kind).toBe("deny");
    expect((decision as { reason: string }).reason).toContain("via 'Write'");
    expect(readWritePolicy).not.toHaveBeenCalled();
  });

  it("refuses every write, whatever the policy says, when the policy path is not a plain single-link file", () => {
    const gate = loadCore({
      lstatSync: () => ({ isFile: () => true, nlink: 2 }),
    }).createGateHooks(CONFIG);
    const decision = gate.beforeTool(event({ kind: "write", writePaths: ["main.tf"] }));
    expect(decision.kind).toBe("deny");
    const fifo = loadCore({
      lstatSync: () => ({ isFile: () => false, nlink: 1 }),
    }).createGateHooks(CONFIG);
    expect(fifo.beforeTool(event({ kind: "write", writePaths: ["main.tf"] })).kind).toBe("deny");
  });

  it("defers to the policy when no policy file has been published yet", () => {
    const absent = loadCore({
      lstatSync: () => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
    }).createGateHooks(CONFIG);
    expect(absent.beforeTool(event({ kind: "write", writePaths: ["main.tf"] })).kind).toBe("allow");
  });

  it("lets the orchestrator write when no policy applies", () => {
    const gate = loadCore({ readWritePolicy: () => null }).createGateHooks(CONFIG);
    expect(gate.beforeTool(event({ kind: "write", writePaths: ["a.tf"] }))).toEqual({
      kind: "allow",
    });
  });

  it("denies a write the policy refuses, with the policy's own words, and allows the rest", () => {
    const gate = loadCore({
      readWritePolicy: () => ({ root: "/repo" }),
      refuseWrite: (_policy, path) => (path.endsWith(".yml") ? "write blocked: yml" : null),
    }).createGateHooks(CONFIG);
    expect(gate.beforeTool(event({ kind: "write", writePaths: ["a.tf", "b.tf"] }))).toEqual({
      kind: "allow",
    });
    expect(gate.beforeTool(event({ kind: "write", writePaths: ["a.tf", "ci.yml"] }))).toEqual({
      kind: "deny",
      reason: "write blocked: yml",
    });
  });

  it("passes a write with no readable path, and refuses a patch whose targets cannot be read", () => {
    const gate = loadCore({ readWritePolicy: () => ({ root: "/repo" }) }).createGateHooks(CONFIG);
    expect(gate.beforeTool(event({ kind: "write", writePaths: [] }))).toEqual({ kind: "allow" });
    const decision = gate.beforeTool(event({ kind: "write", unparsedPatch: true }));
    expect(decision.kind).toBe("deny");
    expect((decision as { reason: string }).reason).toContain("headers could not be parsed");
  });

  it("settles to the same refusal whichever runtime asked: a confirm is a deny with approval needed", () => {
    // no rule asks for confirmation yet; a rule that does gets resolved by the one function
    const core = loadCore({});
    const confirm: GateDecision = { kind: "confirm", reason: "force-push" };
    expect(core.settleGateDecision(confirm)).toEqual({
      allow: false,
      message: expect.stringContaining("approval is needed"),
    });
  });
});

// ── metering ───────────────────────────────────────────────────────────────────

function modelEvent(overrides: Partial<AfterModelEvent> = {}): AfterModelEvent {
  return {
    label: "ArkWarden",
    source: "spawn#1",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    ...overrides,
  };
}

describe("createMeteringHooks", () => {
  it("stops the run when the call cap is reached", () => {
    const stop = vi.fn();
    const hooks = createMeteringHooks({
      tokenQuota: undefined,
      costQuota: undefined,
      callCap: createCallCap(2),
      stop,
    });
    hooks.afterModel(modelEvent({ callId: "m1" }));
    expect(stop).not.toHaveBeenCalled();
    hooks.afterModel(modelEvent({ callId: "m2" }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls[0]?.[0]).toBeInstanceOf(CallCapExceededError);
  });

  it("does not stop below the cap", () => {
    const stop = vi.fn();
    const hooks = createMeteringHooks({
      tokenQuota: undefined,
      costQuota: undefined,
      callCap: createCallCap(100),
      stop,
    });
    for (let i = 0; i < 99; i++) hooks.afterModel(modelEvent({ callId: `m${i}` }));
    expect(stop).not.toHaveBeenCalled();
  });

  it("changes nothing when no cap is set, however many calls are made", () => {
    const stop = vi.fn();
    const hooks = createMeteringHooks({
      tokenQuota: undefined,
      costQuota: undefined,
      callCap: undefined,
      stop,
    });
    for (let i = 0; i < 1000; i++) hooks.afterModel(modelEvent());
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops once, and charges nothing after the stop", () => {
    const stop = vi.fn();
    const cap = createCallCap(1);
    const hooks = createMeteringHooks({
      tokenQuota: undefined,
      costQuota: undefined,
      callCap: cap,
      stop,
    });
    hooks.afterModel(modelEvent({ callId: "m1" }));
    hooks.afterModel(modelEvent({ callId: "m2" }));
    hooks.afterModel(modelEvent({ callId: "m3" }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(cap.used()).toBe(1);
  });

  it("does not count the runtime's settling total as a model call", () => {
    const stop = vi.fn();
    const cap = createCallCap(1);
    const hooks = createMeteringHooks({
      tokenQuota: undefined,
      costQuota: undefined,
      callCap: cap,
      stop,
    });
    hooks.afterModel(modelEvent({ settles: true }));
    expect(cap.used()).toBe(0);
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops on a quota first, with the quota's own error, and leaves the cap uncounted", () => {
    const stop = vi.fn();
    const cap = createCallCap(1);
    const hooks = createMeteringHooks({
      tokenQuota: createTokenQuota(10),
      costQuota: undefined,
      callCap: cap,
      stop,
    });
    hooks.afterModel(modelEvent({ usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls[0]?.[0]).toBeInstanceOf(TokenQuotaExceededError);
    expect(cap.used()).toBe(0);
  });

  it("charges the cost quota from the running cost", () => {
    const stop = vi.fn();
    const hooks = createMeteringHooks({
      tokenQuota: undefined,
      costQuota: createCostQuota(1),
      callCap: undefined,
      stop,
    });
    hooks.afterModel(modelEvent({ costUsd: 0.5 }));
    expect(stop).not.toHaveBeenCalled();
    hooks.afterModel(modelEvent({ costUsd: 1.5 }));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("does nothing once the harness says the run was already stopped", () => {
    const stop = vi.fn();
    const cap = createCallCap(1);
    const hooks = createMeteringHooks({
      tokenQuota: undefined,
      costQuota: undefined,
      callCap: cap,
      stop,
      isStopped: () => true,
    });
    hooks.afterModel(modelEvent({ callId: "m1" }));
    expect(stop).not.toHaveBeenCalled();
    expect(cap.used()).toBe(0);
  });
});

// ── one lifecycle, two runtimes ────────────────────────────────────────────────

describe("RunHooks", () => {
  /** what a run's hooks are: the gate's beforeTool and the metering's afterModel, in one object. */
  function runHooks(stop: (reason: Error) => void): RunHooks {
    const gate = loadCore({}).createGateHooks(CONFIG);
    return {
      beforeTool: gate.beforeTool,
      ...createMeteringHooks({
        tokenQuota: undefined,
        costQuota: undefined,
        callCap: createCallCap(2),
        stop,
      }),
    };
  }

  it("takes the Claude stream's events and the opencode SDK's through the same hooks", () => {
    const stop = vi.fn();
    const hooks = runHooks(stop);

    // Claude: a subagent's PreToolUse hook payload, adapted by the hook script, then an assistant message
    expect(
      hooks.beforeTool(
        event({ tool: "mcp__arkwarden__push_branch", bareTool: "push_branch", isSubagent: true }),
      ).kind,
    ).toBe("deny");
    hooks.afterModel?.(modelEvent({ source: "claude#1", callId: "msg_01" }));

    // opencode: `tool.execute.before` adapted by the plugin, then a step-finish part
    expect(
      hooks.beforeTool(
        event({ tool: "arkwarden_push_branch", bareTool: "push_branch", isSubagent: true }),
      ).kind,
    ).toBe("deny");
    expect(stop).not.toHaveBeenCalled();
    hooks.afterModel?.(modelEvent({ source: "turn#1", callId: "prt_1" }));

    // the count is the run's, whichever runtime reported the call
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls[0]?.[0]).toBeInstanceOf(CallCapExceededError);
  });
});
