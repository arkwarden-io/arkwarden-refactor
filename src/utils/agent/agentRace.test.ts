import { TIMEOUT_DISABLED } from "@arkwarden/core/time";
import { describe, expect, it, vi } from "vitest";
import { raceAgentRun, runBudgetMs } from "#app/utils/agent/agentRace";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

/** An activity watchdog that never fires — the agent decides the race. */
function quietWatchdog() {
  const promise = new Promise<never>(() => {});
  promise.catch(() => {});
  return { promise };
}

/** An activity watchdog that rejects after `ms`. */
function firingWatchdog(ms: number, message = "agent produced no output") {
  const promise = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(message)), ms).unref?.();
  });
  promise.catch(() => {});
  return { promise };
}

function resolvesIn<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

function rejectAfter(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
}

describe("raceAgentRun", () => {
  it("returns the agent result when the agent finishes first", async () => {
    const result = await raceAgentRun({
      agentPromise: resolvesIn(5, { success: true }),
      activityTimeout: quietWatchdog(),
      timeout: "1h",
    });
    expect(result).toEqual({ success: true });
  });

  it("propagates the agent's own rejection", async () => {
    await expect(
      raceAgentRun({
        agentPromise: rejectAfter(5, "agent exploded"),
        activityTimeout: quietWatchdog(),
        timeout: "1h",
      }),
    ).rejects.toThrow("agent exploded");
  });

  it("rejects with a timeout message naming the configured duration", async () => {
    // Fake timers so the 30s deadline elapses instantly. The message matters: it
    // is what a user reads in the job log, and it has to name the duration they
    // actually configured rather than the internal default.
    vi.useFakeTimers();
    try {
      const race = raceAgentRun({
        agentPromise: new Promise<never>(() => {}),
        activityTimeout: quietWatchdog(),
        timeout: "30s",
      });
      const assertion = expect(race).rejects.toThrow(/timed out after 30s/);
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the activity watchdog win when the agent goes quiet", async () => {
    await expect(
      raceAgentRun({
        agentPromise: resolvesIn(5_000, { success: true }),
        activityTimeout: firingWatchdog(5),
        timeout: "1h",
      }),
    ).rejects.toThrow("agent produced no output");
  });

  it("with --notimeout, only the activity watchdog can end the run", async () => {
    // No deadline at all: a run measured in days is a legitimate ask. Idleness is
    // still bounded, which is the distinction --notimeout is meant to express.
    await expect(
      raceAgentRun({
        agentPromise: resolvesIn(5_000, { success: true }),
        activityTimeout: firingWatchdog(5),
        timeout: TIMEOUT_DISABLED,
      }),
    ).rejects.toThrow("agent produced no output");
  });

  it("with --notimeout, a fast agent still wins normally", async () => {
    const result = await raceAgentRun({
      agentPromise: resolvesIn(5, "done"),
      activityTimeout: quietWatchdog(),
      timeout: TIMEOUT_DISABLED,
    });
    expect(result).toBe("done");
  });

  it("falls back to 1h on an unparseable timeout instead of firing instantly", async () => {
    // The failure this guards: a bad flag resolving to 0ms would reject
    // immediately and present as "the agent died on startup", with nothing
    // pointing at the flag.
    const { log } = await import("#app/utils/cli");
    const result = await raceAgentRun({
      agentPromise: resolvesIn(5, "done"),
      activityTimeout: quietWatchdog(),
      timeout: "not-a-duration",
    });
    expect(result).toBe("done");
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining("using 1h"));
  });

  it("falls back to 1h on a zero timeout", async () => {
    const result = await raceAgentRun({
      agentPromise: resolvesIn(5, "done"),
      activityTimeout: quietWatchdog(),
      timeout: "0s",
    });
    expect(result).toBe("done");
  });

  it("does not leave the deadline timer armed after the agent wins", async () => {
    // A surviving timer keeps the event loop alive past the point main() is ready
    // to exit, and fires its rejection into a process that has already reported.
    vi.useFakeTimers();
    try {
      const agentPromise = Promise.resolve("done");
      const race = raceAgentRun({
        agentPromise,
        activityTimeout: quietWatchdog(),
        timeout: "1h",
      });
      await vi.advanceTimersByTimeAsync(0);
      await expect(race).resolves.toBe("done");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not crash the process when a losing agent rejects afterwards", async () => {
    // The stranded-promise case: the watchdog wins, then the agent rejects into a
    // promise nobody is awaiting. Unobserved, Node terminates the process and
    // main()'s error reporting never runs.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        raceAgentRun({
          agentPromise: rejectAfter(20, "late agent failure"),
          activityTimeout: firingWatchdog(5),
          timeout: "1h",
        }),
      ).rejects.toThrow("agent produced no output");
      // Let the stranded rejection land and any unhandled-rejection tick run.
      await new Promise((r) => setTimeout(r, 60));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not crash the process when the deadline loses", async () => {
    // The mirror case: the agent wins, and the cleared deadline must not surface
    // as an unobserved rejection either.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await raceAgentRun({
        agentPromise: resolvesIn(5, "done"),
        activityTimeout: quietWatchdog(),
        timeout: "1h",
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  describe("with a job deadline", () => {
    const run = (over: Partial<Parameters<typeof raceAgentRun>[0]>) =>
      raceAgentRun({
        agentPromise: new Promise<never>(() => {}),
        activityTimeout: quietWatchdog(),
        timeout: "1h",
        ...over,
      });

    it("stops the run at the job's deadline when it comes before the run timer, and says why", async () => {
      vi.useFakeTimers();
      try {
        const race = run({ jobDeadline: { remainingMs: 18 * 60_000, timeoutMinutes: 20 } });
        const assertion = expect(race).rejects.toThrow(
          /^run stopped ahead of the job's timeout-minutes \(20\)/,
        );
        await vi.advanceTimersByTimeAsync(18 * 60_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the run timer in charge when it ends first", async () => {
      vi.useFakeTimers();
      try {
        const race = run({
          timeout: "10m",
          jobDeadline: { remainingMs: 18 * 60_000, timeoutMinutes: 20 },
        });
        const assertion = expect(race).rejects.toThrow(/timed out after 10m/);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("still applies under --notimeout, which lifts only the run timer", async () => {
      vi.useFakeTimers();
      try {
        const race = run({
          timeout: TIMEOUT_DISABLED,
          jobDeadline: { remainingMs: 5 * 60_000, timeoutMinutes: 7 },
        });
        const assertion = expect(race).rejects.toThrow(/job's timeout-minutes \(7\)/);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("applies the default one-hour run timer when the given one is unusable", async () => {
      vi.useFakeTimers();
      try {
        const race = run({
          timeout: "not-a-duration",
          jobDeadline: { remainingMs: 90 * 60_000, timeoutMinutes: 120 },
        });
        const assertion = expect(race).rejects.toThrow(/timed out after 1h/);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("lets a fast agent win and leaves no timer armed", async () => {
      vi.useFakeTimers();
      try {
        const race = run({
          agentPromise: Promise.resolve("done"),
          jobDeadline: { remainingMs: 60_000, timeoutMinutes: 3 },
        });
        await vi.advanceTimersByTimeAsync(0);
        await expect(race).resolves.toBe("done");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("runBudgetMs", () => {
  it("is the shorter of the run timer and the job's deadline", () => {
    expect(runBudgetMs("30m", { remainingMs: 10 * 60_000 })).toBe(10 * 60_000);
    expect(runBudgetMs("30m", { remainingMs: 90 * 60_000 })).toBe(30 * 60_000);
  });

  it("falls back to the one-hour default on an unusable timer, and is unbounded with none", () => {
    expect(runBudgetMs("nonsense", undefined)).toBe(3_600_000);
    expect(runBudgetMs(undefined, undefined)).toBe(3_600_000);
    expect(runBudgetMs(TIMEOUT_DISABLED, undefined)).toBe(Infinity);
    expect(runBudgetMs(TIMEOUT_DISABLED, { remainingMs: 5_000 })).toBe(5_000);
  });
});
