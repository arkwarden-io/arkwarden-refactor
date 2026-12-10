/**
 * Ordering of the `post:` hook's jobs. The Codex write-back and the terminal report both
 * authenticate with the run token, so the revoke must wait for BOTH: a revoke that lands
 * first turns the write-back into a 401 and strands the rotated refresh token.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const gates = vi.hoisted(() => ({
  writeback: undefined as undefined | Promise<unknown>,
  terminal: undefined as undefined | Promise<unknown>,
}));

vi.mock("#app/utils/agent/codexWriteback", () => ({
  runCodexWriteback: vi.fn(async () => {
    calls.push("writeback:start");
    await gates.writeback;
    calls.push("writeback:end");
  }),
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
  it("revokes the run token only after the slow Codex write-back has finished", async () => {
    let release: () => void = () => {};
    gates.writeback = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.terminal = Promise.resolve();

    await import("#app/entryPost");
    await vi.waitFor(() => expect(calls).toContain("terminal:end"));
    // let any (wrongly) unordered revoke run
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).not.toContain("revoke");

    release();
    await vi.waitFor(() => expect(calls).toContain("tempdir"));
    expect(calls.indexOf("revoke")).toBeGreaterThan(calls.indexOf("writeback:end"));
    expect(calls.indexOf("revoke")).toBeGreaterThan(calls.indexOf("terminal:end"));
    expect(calls.indexOf("tempdir")).toBeGreaterThan(calls.indexOf("revoke"));
  });

  it("still revokes and cleans up when the write-back throws", async () => {
    gates.writeback = Promise.reject(new Error("boom"));
    gates.terminal = Promise.resolve();

    await import("#app/entryPost");
    await vi.waitFor(() => expect(calls).toContain("tempdir"));
    expect(calls).toContain("revoke");
  });
});
