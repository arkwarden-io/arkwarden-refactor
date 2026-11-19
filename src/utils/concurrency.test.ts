import { describe, expect, it, vi } from "vitest";
import { mapWithConcurrency, mapWithConcurrencySettled, serialized } from "#app/utils/concurrency";

/** Resolve after `ms`, recording peak overlap through the shared counter. */
function tracker() {
  let inFlight = 0;
  let peak = 0;
  return {
    get peak() {
      return peak;
    },
    async run<T>(ms: number, value: T): Promise<T> {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight -= 1;
      return value;
    },
  };
}

describe("mapWithConcurrency", () => {
  it("returns results in INPUT order, not completion order", async () => {
    // The first item is the slowest, so a naive push-on-resolve would return it last.
    const out = await mapWithConcurrency([30, 1, 1, 1], 4, async (ms, i) => {
      await new Promise((r) => setTimeout(r, ms));
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3]);
  });

  it("runs items in parallel up to the limit", async () => {
    const t = tracker();
    await mapWithConcurrency(
      Array.from({ length: 12 }, (_, i) => i),
      4,
      (i) => t.run(5, i),
    );
    expect(t.peak).toBe(4);
  });

  it("never exceeds the limit even when items finish at wildly different times", async () => {
    const t = tracker();
    const durations = [40, 1, 1, 1, 1, 30, 1, 1, 1, 1];
    await mapWithConcurrency(durations, 3, (ms) => t.run(ms, ms));
    expect(t.peak).toBeLessThanOrEqual(3);
  });

  it("does not stall behind one slow item — the fast ones keep flowing", async () => {
    // A chunked implementation would idle two of three workers while the 60ms item
    // ran. With a shared cursor, the nine fast items finish alongside it.
    // On fake timers, so a loaded runner cannot stretch the clock it is judged by.
    vi.useFakeTimers();
    try {
      const t = tracker();
      const started = Date.now();
      const done = mapWithConcurrency([60, 5, 5, 5, 5, 5, 5, 5, 5, 5], 3, (ms) => t.run(ms, ms));
      await vi.runAllTimersAsync();
      await done;
      // Serial would be 105ms; chunks of three would be 75ms. The shared cursor
      // finishes the nine fast items alongside the slow one, in exactly its 60ms.
      expect(Date.now() - started).toBe(60);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles an empty list without spawning a worker", async () => {
    const out = await mapWithConcurrency([], 4, async () => {
      throw new Error("must not run");
    });
    expect(out).toEqual([]);
  });

  it("clamps a zero, negative or fractional limit to at least one", async () => {
    for (const limit of [0, -3, 0.4, Number.NaN]) {
      const out = await mapWithConcurrency([1, 2, 3], limit, async (n) => n * 2);
      expect(out).toEqual([2, 4, 6]);
    }
  });

  it("never spawns more workers than there are items", async () => {
    const t = tracker();
    await mapWithConcurrency([1, 2], 50, (n) => t.run(5, n));
    expect(t.peak).toBeLessThanOrEqual(2);
  });

  it("propagates a rejection, like Promise.all", async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      }),
    ).rejects.toThrow("boom");
  });

  it("passes the index to the mapper", async () => {
    const out = await mapWithConcurrency(["a", "b", "c"], 2, async (v, i) => `${i}:${v}`);
    expect(out).toEqual(["0:a", "1:b", "2:c"]);
  });
});

describe("mapWithConcurrencySettled", () => {
  it("keeps the successes and records the failures, in input order", async () => {
    const out = await mapWithConcurrencySettled([1, 2, 3, 4], 2, async (n) => {
      if (n % 2 === 0) throw new Error(`bad ${n}`);
      return n * 10;
    });
    expect(out.map((r) => r.ok)).toEqual([true, false, true, false]);
    expect(out[0]).toEqual({ ok: true, value: 10 });
    expect((out[1] as { error: Error }).error).toBeInstanceOf(Error);
    expect(out[2]).toEqual({ ok: true, value: 30 });
  });

  it("never rejects, even when every item fails", async () => {
    const out = await mapWithConcurrencySettled([1, 2], 2, async () => {
      throw new Error("all bad");
    });
    expect(out.every((r) => !r.ok)).toBe(true);
  });

  it("still bounds concurrency", async () => {
    const t = tracker();
    await mapWithConcurrencySettled(
      Array.from({ length: 10 }, (_, i) => i),
      3,
      (i) => t.run(5, i),
    );
    expect(t.peak).toBeLessThanOrEqual(3);
  });
});

describe("serialized", () => {
  it("runs calls with the same key one at a time, in call order", async () => {
    const owner = {};
    const order: string[] = [];
    const slow = serialized(owner, "k", async () => {
      order.push("slow:start");
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("slow:end");
      return 1;
    });
    const fast = serialized(owner, "k", async () => {
      order.push("fast");
      return 2;
    });

    await expect(Promise.all([slow, fast])).resolves.toEqual([1, 2]);
    expect(order).toEqual(["slow:start", "slow:end", "fast"]);
  });

  it("lets a later call see what an earlier one recorded", async () => {
    const owner = {};
    const seen = new Set<string>();
    const results: string[] = [];
    const attempt = () =>
      serialized(owner, "dedupe", async () => {
        if (seen.has("reply")) return "skipped";
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.add("reply");
        return "created";
      }).then((r) => results.push(r));

    await Promise.all([attempt(), attempt()]);

    expect(results).toEqual(["created", "skipped"]);
  });

  it("does not let a rejected call block the next one", async () => {
    const owner = {};
    const failed = serialized(owner, "k", async () => {
      throw new Error("boom");
    });
    const next = serialized(owner, "k", async () => "ok");

    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ok");
  });

  it("keeps separate keys and separate owners independent", async () => {
    const a = {};
    const b = {};
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocked = serialized(a, "k", () => gate);
    const otherKey = serialized(a, "other", async () => "free");
    const otherOwner = serialized(b, "k", async () => "free");

    await expect(otherKey).resolves.toBe("free");
    await expect(otherOwner).resolves.toBe("free");
    release();
    await blocked;
  });
});
