import { beforeEach, describe, expect, it, vi } from "vitest";

const runTfAsyncMock = vi.hoisted(() => vi.fn());
vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/terraform/subprocess")>()),
  runTfAsync: runTfAsyncMock,
}));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import { planOneRoot } from "#app/mcp/terraform/tools/plan";

const CHANGES =
  '{"type":"planned_change","change":{"action":"create","resource":{"addr":"aws_s3_bucket.b"}}}\n' +
  '{"type":"change_summary","changes":{"add":1,"change":0,"remove":0,"operation":"plan"}}\n';

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "", missing: false });

/** the terraform subcommands (`init`, `plan`, `show`) the root was driven with, in order. */
const subcommands = () => runTfAsyncMock.mock.calls.map((c) => (c[0] as string[])[0]);

beforeEach(() => {
  runTfAsyncMock.mockReset();
});

describe("planOneRoot — one plan, rendered, not three", () => {
  it("renders the PR text from the saved plan instead of running a third plan", async () => {
    runTfAsyncMock.mockImplementation(async (args: string[]) => {
      if (args[0] === "plan") return ok(CHANGES);
      if (args[0] === "show" && args.includes("-no-color"))
        return ok("  # aws_s3_bucket.b will be created\n");
      return ok("{}");
    });

    const outcome = await planOneRoot("/repo/root", {}, "/tmp/run");

    expect(outcome.planText).toContain("aws_s3_bucket.b will be created");
    // init, the analysed plan, the text show, the pairing show, and the stability
    // re-plan: two plans in all, where there used to be three
    expect(subcommands().filter((s) => s === "plan")).toHaveLength(2);
    const textShow = runTfAsyncMock.mock.calls.find(
      (c) => (c[0] as string[])[0] === "show" && (c[0] as string[]).includes("-no-color"),
    );
    expect((textShow?.[0] as string[] | undefined)?.[2]).toMatch(/\.tfplan$/);
  });

  it("still runs a text plan when there is no tmpdir to save a plan in", async () => {
    runTfAsyncMock.mockImplementation(async (args: string[]) => {
      if (args[0] === "plan" && args.includes("-json")) return ok(CHANGES);
      if (args[0] === "plan") return ok("Plan: 1 to add, 0 to change, 0 to destroy.\n");
      return ok("{}");
    });

    const outcome = await planOneRoot("/repo/root", {});

    expect(outcome.planText).toContain("Plan: 1 to add");
  });
});
