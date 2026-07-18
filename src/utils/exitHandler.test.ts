import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Signal teardown. This runs on cancellation — the path where a run is killed
 * mid-flight and best-effort cleanup (token revocation, temp files) has to fire
 * before the process goes away. It installs real `process.on` listeners and calls
 * `process.exit`, so every case re-imports the module fresh and stubs both.
 */
async function load() {
  vi.resetModules();
  return await import("#app/utils/exitHandler");
}

/** Captures the SIGINT/SIGTERM listeners the module installs. */
function captureListeners() {
  const listeners = new Map<string, (signal: never) => Promise<void>>();
  vi.spyOn(process, "on").mockImplementation(((event: string, fn: never) => {
    listeners.set(event, fn as never);
    return process;
  }) as never);
  return listeners;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("onExitSignal", () => {
  it("runs registered handlers on SIGTERM, then exits with 128+signal", async () => {
    const listeners = captureListeners();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const { onExitSignal } = await load();
    const handler = vi.fn();
    onExitSignal(handler);

    await listeners.get("SIGTERM")?.("SIGTERM" as never);

    expect(handler).toHaveBeenCalledWith("SIGTERM");
    expect(exitSpy).toHaveBeenCalledWith(128 + os.constants.signals.SIGTERM);
  });

  it("still exits when a handler rejects — cleanup is best-effort", async () => {
    const listeners = captureListeners();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const { onExitSignal } = await load();
    // A throwing handler must not strand the process or skip the others.
    onExitSignal(() => {
      throw new Error("cleanup blew up");
    });
    const second = vi.fn();
    onExitSignal(second);

    await listeners.get("SIGINT")?.("SIGINT" as never);

    expect(second).toHaveBeenCalledWith("SIGINT");
    expect(exitSpy).toHaveBeenCalledWith(128 + os.constants.signals.SIGINT);
  });

  it("dispose() removes the handler so it no longer fires", async () => {
    const listeners = captureListeners();
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const { onExitSignal } = await load();
    const handler = vi.fn();
    const dispose = onExitSignal(handler);
    dispose();

    await listeners.get("SIGINT")?.("SIGINT" as never);

    expect(handler).not.toHaveBeenCalled();
  });

  it("installs the process listeners only once across registrations", async () => {
    const onSpy = vi.spyOn(process, "on").mockImplementation((() => process) as never);

    const { onExitSignal } = await load();
    onExitSignal(vi.fn());
    onExitSignal(vi.fn());
    onExitSignal(vi.fn());

    // two signals, registered on the first call only
    expect(onSpy.mock.calls.filter(([e]) => e === "SIGINT" || e === "SIGTERM")).toHaveLength(2);
  });

  it("exitWithSignal maps the signal to the conventional 128+n code", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const { exitWithSignal } = await load();

    exitWithSignal("SIGINT");
    expect(exitSpy).toHaveBeenCalledWith(128 + os.constants.signals.SIGINT);
  });
});
