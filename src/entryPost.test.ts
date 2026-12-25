/**
 * Ordering of the `post:` hook's jobs. The terminal report authenticates with the run token,
 * so the revoke must wait for it, and the temp dir is removed last.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const gates = vi.hoisted(() => ({
  terminal: undefined as undefined | Promise<unknown>,
}));

vi.mock("#app/utils/cloud/runTerminalStatus", () => ({
  reportTerminalStatus: vi.fn(async () => {
    calls.push("terminal:start");
    await gates.terminal;
    calls.push("terminal:end");
  }),
}));
vi.mock("#app/utils/cloud/runTokenRevoke", () => ({
  revokeRunToken: vi.fn(async () => {
    calls.push("revoke");
  }),
}));
vi.mock("#app/utils/setup/managedSettingsCleanup", () => ({
  cleanupManagedSettings: vi.fn(() => {
    calls.push("managed");
  }),
}));
vi.mock("#app/utils/setup/tempDirCleanup", () => ({
  cleanupTempDir: vi.fn(() => {
    calls.push("tempdir");
  }),
}));
vi.mock("#app/utils/github/ghaCore", () => ({ warning: vi.fn(), info: vi.fn() }));

beforeEach(() => {
  calls.length = 0;
  vi.resetModules();
});

describe("entryPost ordering", () => {
  it("revokes the run token only after the slow terminal report has finished", async () => {
    let release: () => void = () => {};
    gates.terminal = new Promise<void>((resolve) => {
      release = resolve;
    });

    await import("#app/entryPost");
    await vi.waitFor(() => expect(calls).toContain("managed"));
    // let any (wrongly) unordered revoke run
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).not.toContain("revoke");

    release();
    await vi.waitFor(() => expect(calls).toContain("tempdir"));
    expect(calls.indexOf("revoke")).toBeGreaterThan(calls.indexOf("terminal:end"));
    expect(calls.indexOf("tempdir")).toBeGreaterThan(calls.indexOf("revoke"));
  });

  it("still revokes and cleans up when the terminal report throws", async () => {
    gates.terminal = Promise.reject(new Error("boom"));

    await import("#app/entryPost");
    await vi.waitFor(() => expect(calls).toContain("tempdir"));
    expect(calls).toContain("revoke");
  });
});
