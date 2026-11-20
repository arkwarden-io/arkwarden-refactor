import { describe, expect, it, vi } from "vitest";
import { settleDependencyInstallation } from "#app/mcp/dependencySettle";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

describe("settleDependencyInstallation", () => {
  it("returns at once when nothing was started", async () => {
    await expect(settleDependencyInstallation({})).resolves.toBeUndefined();
  });

  it.each(["completed", "failed"] as const)(
    "returns at once for an installation that is %s",
    async (status) => {
      // a promise that never settles would hang the call if it were awaited
      const promise = new Promise<never[]>(() => undefined);
      await expect(
        settleDependencyInstallation({ dependencyInstallation: { status, promise, results: [] } }),
      ).resolves.toBeUndefined();
    },
  );

  it("waits for an installation in progress to end", async () => {
    let finish: () => void = () => undefined;
    const promise = new Promise<never[]>((resolve) => {
      finish = () => resolve([]);
    });
    let settled = false;
    const waiting = settleDependencyInstallation({
      dependencyInstallation: { status: "in_progress", promise, results: undefined },
    }).then(() => {
      settled = true;
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    finish();
    await waiting;
    expect(settled).toBe(true);
  });

  it("does not throw when the installation fails", async () => {
    await expect(
      settleDependencyInstallation({
        dependencyInstallation: {
          status: "in_progress",
          promise: Promise.reject(new Error("killed")),
          results: undefined,
        },
      }),
    ).resolves.toBeUndefined();
  });
});
