/**
 * infracost is handed the Infracost API key and evaluates the checked-out tree (it parses the HCL and
 * fetches the modules it names), so it does not run on the host like a plain scanner. It runs where the
 * other tree-reading scanners run: in the shell's sandbox, with an allow-list of the pricing API host
 * and nothing else, the key in its own environment only, and never on the host where CI has no sandbox
 * for a run with an agent in it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseToolsNetwork } from "#app/mcp/terraform/scannerEgress";
import { resetScannerNetns } from "#app/mcp/terraform/scannerNetns";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { resetToolVersionCache } from "#app/mcp/terraform/toolchainIntegrity";

interface Call {
  via: "host" | "sandbox";
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string> | undefined;
  network?: "shell" | "none";
  egressHosts?: readonly string[];
  isolation?: { path: string; home: string };
}

const state = vi.hoisted(() => ({
  calls: [] as Call[],
  route: "sandbox" as "sandbox" | "host" | "refused",
  sandboxResult: undefined as RunResult | undefined,
  /** what `prepareToolIsolation` gives: the isolation, or the result to return in place of a run. */
  prepared: undefined as RunResult | undefined,
  disposed: 0,
  runThrows: false,
}));

vi.mock("#app/mcp/terraform/toolIsolation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/toolIsolation")>();
  return {
    ...actual,
    prepareToolIsolation: () =>
      state.prepared
        ? { result: state.prepared }
        : {
            isolation: {
              path: "/usr/bin:/opt/infracost/bin",
              home: "/tmp/tool-home-x",
              dispose: () => {
                state.disposed += 1;
              },
            },
          },
  };
});

vi.mock("#app/mcp/terraform/treeTools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/treeTools")>();
  return {
    ...actual,
    treeToolRoute: () => state.route,
    runTreeToolSandboxed: async (
      cmd: string,
      args: string[],
      cwd: string,
      env: Record<string, string> | undefined,
      network: "shell" | "none",
      _timeoutMs: number,
      _input?: Uint8Array,
      egressHosts?: readonly string[],
      isolation?: { path: string; home: string },
    ): Promise<RunResult> => {
      state.calls.push({
        via: "sandbox",
        cmd,
        args,
        cwd,
        env,
        network,
        ...(egressHosts ? { egressHosts } : {}),
        ...(isolation ? { isolation } : {}),
      });
      if (state.runThrows) throw new Error("sandbox blew up");
      return state.sandboxResult ?? { status: 0, stdout: "{}", stderr: "", missing: false };
    },
  };
});

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const fake = (
    cmd: string,
    args: string[],
    cwd: string,
    env?: Record<string, string>,
  ): RunResult => {
    state.calls.push({ via: "host", cmd, args, cwd, env });
    if (args[0] === "--version") {
      return { status: 0, stdout: `${cmd} version 0.10.40`, stderr: "", missing: false };
    }
    return { status: 0, stdout: "{}", stderr: "", missing: false };
  };
  return {
    ...actual,
    run: (cmd: string, args: string[], cwd: string, env?: Record<string, string>) =>
      fake(cmd, args, cwd, env),
    runAsync: async (cmd: string, args: string[], cwd: string, env?: Record<string, string>) =>
      fake(cmd, args, cwd, env),
  };
});

vi.mock("#app/mcp/terraform/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/paths")>();
  return { ...actual, resolveBaseRef: () => "origin/main" };
});

vi.mock("#app/mcp/terraform/gitScope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/gitScope")>();
  return { ...actual, checkOutDetached: async () => ({ cwd: "/work/base", close: () => {} }) };
});

const { infracostBaseline, runInfracostBreakdown } = await import("#app/mcp/terraform/cost");

const KEY = "ico-secret-key";
const PRICING = "pricing.api.infracost.io";
const breakdowns = () => state.calls.filter((c) => c.args[0] === "breakdown");
const probes = () => state.calls.filter((c) => c.args[0] === "--version");

beforeEach(() => {
  state.calls.length = 0;
  state.route = "sandbox";
  state.sandboxResult = undefined;
  state.prepared = undefined;
  state.disposed = 0;
  state.runThrows = false;
  resetToolVersionCache();
  resetScannerNetns({ netns: { method: "none" } });
});
afterEach(() => {
  resetToolVersionCache();
});

describe("infracost in the sandbox", () => {
  it("runs there with the shell's route narrowed to the pricing API host, never on the host", async () => {
    const r = await runInfracostBreakdown("/work/tree", KEY);
    expect(r.status).toBe(0);
    expect(breakdowns()).toHaveLength(1);
    expect(breakdowns()[0]).toMatchObject({
      via: "sandbox",
      cmd: "infracost",
      cwd: "/work/tree",
      network: "shell",
      egressHosts: [PRICING],
    });
    expect(breakdowns()[0]?.args).toEqual(
      expect.arrayContaining(["breakdown", "--path", ".", "--format", "json"]),
    );
  });

  it("gives the key to the infracost process only", async () => {
    await runInfracostBreakdown("/work/tree", KEY);
    expect(breakdowns()[0]?.env).toEqual({ INFRACOST_API_KEY: KEY });
    // the integrity probe is a separate execution and never carries it
    expect(probes().length).toBeGreaterThan(0);
    for (const call of probes()) expect(JSON.stringify(call.env ?? {})).not.toContain(KEY);
  });

  it("adds an operator's `allow=` host to the pricing host and nothing else", async () => {
    await runInfracostBreakdown("/work/tree", KEY, parseToolsNetwork("deny,allow=mirror.example"));
    expect(breakdowns()[0]?.egressHosts).toEqual([PRICING, "mirror.example"]);
  });

  it("probes the version before the key is handed over, and records it for the evidence", async () => {
    await runInfracostBreakdown("/work/tree", KEY);
    const order = state.calls.map((c) => (c.args[0] === "--version" ? "probe" : "run"));
    expect(order.indexOf("probe")).toBeLessThan(order.indexOf("run"));
  });

  it("passes on a sandbox that failed to start as not run", async () => {
    state.sandboxResult = {
      status: -1,
      stdout: "",
      stderr: "no sandbox",
      missing: false,
      refused: true,
    };
    const r = await runInfracostBreakdown("/work/tree", KEY);
    expect(r.refused).toBe(true);
    expect(breakdowns().every((c) => c.via === "sandbox")).toBe(true);
  });
});

describe("infracost's home and PATH", () => {
  it("runs with an isolation of its own, never the shell's home and PATH", async () => {
    await runInfracostBreakdown("/work/tree", KEY);
    expect(breakdowns()[0]?.isolation).toMatchObject({
      path: "/usr/bin:/opt/infracost/bin",
      home: "/tmp/tool-home-x",
    });
  });

  it("removes the home when the run is over, however it ends", async () => {
    await runInfracostBreakdown("/work/tree", KEY);
    expect(state.disposed).toBe(1);
    state.runThrows = true;
    await expect(runInfracostBreakdown("/work/tree", KEY)).rejects.toThrow("sandbox blew up");
    expect(state.disposed).toBe(2);
  });

  it("is not run, and the key goes nowhere, where its isolation cannot be made", async () => {
    state.prepared = {
      status: -1,
      stdout: "",
      stderr: "not run: `infracost` holds a credential",
      missing: false,
      refused: true,
    };
    const r = await runInfracostBreakdown("/work/tree", KEY);
    expect(r.refused).toBe(true);
    expect(breakdowns()).toHaveLength(0);
    expect(state.disposed).toBe(0);
  });

  it("is not run for the base-branch baseline either", async () => {
    state.prepared = { status: -1, stdout: "", stderr: "no", missing: false, refused: true };
    expect(await infracostBaseline("/work/tree", KEY, "/tmp/x")).toBeNull();
    expect(breakdowns()).toHaveLength(0);
  });
});

describe("infracost where CI cannot give the sandbox and an agent can write the tree", () => {
  it("is not run: no probe, no host run, the key goes nowhere", async () => {
    state.route = "refused";
    const r = await runInfracostBreakdown("/work/tree", KEY);
    expect(r).toMatchObject({ status: -1, missing: false, refused: true });
    expect(r.stderr).toMatch(/not run: `infracost`/);
    expect(r.stderr).toMatch(/neither a pass nor a failure/);
    expect(state.calls).toHaveLength(0);
  });

  it("is not run for the base-branch baseline either", async () => {
    state.route = "refused";
    expect(await infracostBaseline("/work/tree", KEY, "/tmp/x")).toBeNull();
    expect(state.calls).toHaveLength(0);
  });
});

describe("infracost where no sandbox is called for", () => {
  it("runs on the host with the egress overlay admitting only the pricing host", async () => {
    state.route = "host";
    await runInfracostBreakdown("/work/tree", KEY, parseToolsNetwork("deny"));
    const run = breakdowns()[0];
    expect(run?.via).toBe("host");
    expect(run?.env).toMatchObject({
      INFRACOST_API_KEY: KEY,
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: `127.0.0.1,localhost,${PRICING}`,
    });
  });

  it("drops the overlay when the workflow opened infracost's network", async () => {
    state.route = "host";
    await runInfracostBreakdown("/work/tree", KEY, parseToolsNetwork("infracost=open"));
    expect(breakdowns()[0]?.env).toEqual({ INFRACOST_API_KEY: KEY });
  });
});

describe("the base-branch baseline", () => {
  it("runs in the sandbox on the detached worktree under the same allow-list", async () => {
    state.sandboxResult = {
      status: 0,
      stdout: JSON.stringify({ totalMonthlyCost: "5.00", currency: "USD" }),
      stderr: "",
      missing: false,
    };
    const baseline = await infracostBaseline("/work/tree", KEY, "/tmp/x");
    expect(baseline).toEqual({ totalMonthlyCost: 5, currency: "USD" });
    expect(breakdowns()[0]).toMatchObject({
      via: "sandbox",
      cwd: "/work/base",
      egressHosts: [PRICING],
    });
  });
});
