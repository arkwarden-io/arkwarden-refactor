/**
 * Bounded parallelism over a list.
 *
 * The engine does a lot of independent, latency-bound I/O against GitHub and the
 * filesystem — downloading a PR body's screenshots, pulling the logs of every
 * failed CI job, reading every `.tf` file under a root. Each of those was written
 * as a `for … await` loop, which costs the SUM of its items even though nothing in
 * them depends on anything else.
 *
 * `Promise.all` over the whole list is the wrong correction. These run inside a
 * CI job alongside the agent: unbounded fan-out spikes memory (every response body
 * is buffered), and against a remote it reads as abuse — GitHub's secondary rate
 * limit counts CONCURRENT requests, not just their rate, and trips as a 403 that
 * looks nothing like throttling. A small fixed ceiling gets nearly all of the
 * wall-clock win with none of that.
 */

/**
 * Map `fn` over `items`, at most `limit` at a time.
 *
 * Results come back in INPUT order regardless of completion order, so a caller can
 * zip them against the input by index. A rejection propagates (the remaining
 * workers stop pulling), matching `Promise.all` — callers that want per-item
 * failure isolation should return a result object from `fn` rather than throwing.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  // A shared cursor rather than pre-sliced chunks: chunking would make every
  // worker wait for the slowest item in its own chunk, which is exactly the
  // serialisation this exists to remove when item durations vary (they do — one
  // 40 MB job log next to nine small ones).
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * `mapWithConcurrency` that never rejects: each item resolves to
 * `{ ok: true, value }` or `{ ok: false, error }`.
 *
 * For the best-effort sweeps — one unreadable file or one 404 asset must not lose
 * the other nineteen results. Keeps the failures rather than dropping them, so the
 * caller can still log what it could not do instead of silently returning less.
 */
export type Settled<R> = { ok: true; value: R } | { ok: false; error: unknown };

export async function mapWithConcurrencySettled<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<Settled<R>[]> {
  return mapWithConcurrency(items, limit, async (item, index) => {
    try {
      return { ok: true as const, value: await fn(item, index) };
    } catch (error) {
      return { ok: false as const, error };
    }
  });
}

const serialQueues = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Run `fn` after every earlier call with the same `owner` and `name` has
 * settled, one at a time and in call order.
 *
 * Check-then-write guards (a reply dedupe, "create the progress comment once",
 * the per-run PR cap) await a GitHub call between the check and the record, so
 * two identical tool calls issued in parallel both pass the check. Running such
 * a section through here makes the second call see the first one's record. A
 * rejected call does not block the next one.
 */
export function serialized<T>(owner: object, name: string, fn: () => Promise<T>): Promise<T> {
  let queues = serialQueues.get(owner);
  if (!queues) {
    queues = new Map();
    serialQueues.set(owner, queues);
  }
  const previous = queues.get(name) ?? Promise.resolve();
  const run = previous.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(name, tail);
  // drop the entry once nothing newer queued behind this call
  void tail.then(() => {
    if (queues.get(name) === tail) queues.delete(name);
  });
  return run;
}
