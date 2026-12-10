/**
 * `conftest` evaluates the Rego the tree holds, and OPA can read files and make requests from
 * it. It runs in the sandbox with no route out, or, where CI has none to give in a run with an
 * agent, not at all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  route: "sandbox" as "sandbox" | "host" | "refused",
  calls: [] as { cmd: string; args: string[]; cwd: string }[],
  result: { status: 0, stdout: "", stderr: "", missing: false } as {
    status: number;
    stdout: string;
    stderr: string;
    missing: boolean;
  },
  spawned: [] as string[],
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    default: actual,
    spawnSync: (cmd: string) => {
      state.spawned.push(cmd);
      return { status: 0, stdout: "[]", stderr: "" };
    },
  };
});

// the host run names conftest by absolute path from outside the checkout (workspaceTool.ts); here the
// name stands for "found", and nothing else is spawned to work that out
vi.mock("#app/mcp/workspaceTool", () => ({ workspaceToolBinary: (name: string) => name }));

vi.mock("#app/mcp/terraform/treeTools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/treeTools")>();
  return {
    ...actual,
    treeToolRoute: () => state.route,
    runTreeToolSandboxedSync: (cmd: string, args: string[], cwd: string) => {
      state.calls.push({ cmd, args, cwd });
      return state.result;
    },
  };
});

const { runConftest } = await import("#app/mcp/policy");

const PASS = JSON.stringify([
  { filename: "plan.json", namespace: "main", successes: 2, failures: [], warnings: [] },
]);

afterEach(() => {
  state.route = "sandbox";
  state.calls.length = 0;
  state.spawned.length = 0;
  state.result = { status: 0, stdout: "", stderr: "", missing: false };
});

describe("runConftest", () => {
  it("runs in the sandbox, never on the host, where one can be given", () => {
    state.result = { status: 0, stdout: PASS, stderr: "", missing: false };
    const run = runConftest("/work", "/work/policy", "/work/plan.json", ["--all-namespaces"]);
    expect(run).toMatchObject({ ok: true, result: { passed: true, tested: 2 } });
    expect(state.spawned).toEqual([]);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toMatchObject({ cmd: "conftest", cwd: "/work" });
    expect(state.calls[0]?.args).toEqual([
      "test",
      "--output",
      "json",
      "--all-namespaces",
      "-p",
      "/work/policy",
      "/work/plan.json",
    ]);
  });

  it("reports conftest as not installed when the sandbox cannot find it", () => {
    state.result = { status: -1, stdout: "", stderr: "conftest: not found on PATH", missing: true };
    expect(runConftest("/work", "/work/policy", "/work/plan.json")).toMatchObject({
      ok: false,
      code: "conftest_not_installed",
    });
  });

  it("reads a policy denial from the sandbox as a denial, not an error", () => {
    state.result = {
      status: 1,
      stdout: JSON.stringify([
        {
          filename: "plan.json",
          namespace: "main",
          successes: 1,
          failures: [{ msg: "no public buckets" }],
          warnings: [],
        },
      ]),
      stderr: "",
      missing: false,
    };
    expect(runConftest("/work", "/work/policy", "/work/plan.json")).toMatchObject({
      ok: true,
      result: { passed: false },
    });
  });

  it("is not run where CI has no sandbox and an agent can write the tree", () => {
    state.route = "refused";
    const run = runConftest("/work", "/work/policy", "/work/plan.json");
    expect(run).toMatchObject({ ok: false, code: "conftest_failed" });
    expect((run as { message: string }).message).toMatch(/not run: `conftest`/);
    expect(state.spawned).toEqual([]);
    expect(state.calls).toEqual([]);
  });

  it("runs on the host where no sandbox is called for", () => {
    state.route = "host";
    runConftest("/work", "/work/policy", "/work/plan.json");
    expect(state.spawned).toEqual(["conftest"]);
    expect(state.calls).toEqual([]);
  });
});
