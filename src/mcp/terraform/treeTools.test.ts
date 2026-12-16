import { afterEach, describe, expect, it, vi } from "vitest";
import { egressIsolationOf, resetScannerNetns } from "#app/mcp/terraform/scannerNetns";

const state = vi.hoisted(() => ({
  mode: "sandboxed" as "sandboxed" | "unavailable" | "unsandboxed",
  calls: [] as { cmd: string; args: string[]; network: string }[],
}));

vi.mock("@arkwarden/sandbox/runner", () => ({ sandboxMode: () => state.mode }));
vi.mock("#app/mcp/terraform/tfSandbox", () => ({
  runToolSandboxed: async (
    cmd: string,
    args: string[],
    _cwd: string,
    _env: unknown,
    network: string,
  ) => {
    state.calls.push({ cmd, args, network });
    return { status: 0, stdout: "ok", stderr: "", missing: false };
  },
  runTerraformSandboxedSync: () => ({ status: 0, stdout: "", stderr: "", missing: false }),
}));

const {
  markAgentMayWriteTree,
  resetAgentMayWriteTree,
  runTreeToolSandboxed,
  treeToolRefusal,
  treeToolRoute,
} = await import("#app/mcp/terraform/treeTools");

afterEach(() => {
  state.mode = "sandboxed";
  state.calls.length = 0;
  resetAgentMayWriteTree();
  resetScannerNetns();
});

describe("treeToolRoute", () => {
  it("is the sandbox wherever the runner can give it, with or without an agent", () => {
    expect(treeToolRoute()).toBe("sandbox");
    markAgentMayWriteTree();
    expect(treeToolRoute()).toBe("sandbox");
  });

  it("is the host outside CI, where the shell itself is unsandboxed", () => {
    state.mode = "unsandboxed";
    markAgentMayWriteTree();
    expect(treeToolRoute()).toBe("host");
  });

  it("is refused where CI has no sandbox and an agent can write the tree", () => {
    state.mode = "unavailable";
    markAgentMayWriteTree();
    expect(treeToolRoute()).toBe("refused");
  });

  it("stays on the host where CI has no sandbox and no agent has been able to write the tree", () => {
    state.mode = "unavailable";
    expect(treeToolRoute()).toBe("host");
  });
});

describe("treeToolRefusal", () => {
  it("names the tool and says the result is neither a pass nor a failure", () => {
    expect(treeToolRefusal("checkov")).toMatch(/^not run: `checkov` reads code or configuration/);
    expect(treeToolRefusal("checkov")).toMatch(/neither a pass nor a failure/);
  });
});

describe("runTreeToolSandboxed", () => {
  it("counts a run given the shell's allow-list as one outside a network namespace of its own", async () => {
    await runTreeToolSandboxed("tflint", ["--init"], "/work", undefined, "shell", 1000);
    expect(state.calls).toEqual([{ cmd: "tflint", args: ["--init"], network: "shell" }]);
    expect(egressIsolationOf("tflint")).toBe("partial");
  });

  it("leaves a run with no route at all as kernel-isolated", async () => {
    await runTreeToolSandboxed("checkov", ["-d", "."], "/work", undefined, "none", 1000);
    expect(egressIsolationOf("checkov")).toBe("kernel");
  });
});
