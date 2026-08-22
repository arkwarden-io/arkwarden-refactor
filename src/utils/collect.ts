/**
 * Grouping primitives, with the accumulation cost that the obvious spelling
 * hides.
 *
 * The idiom this replaces reads well and is quietly quadratic:
 *
 * ```ts
 * byKey.set(k, [...(byKey.get(k) ?? []), value]);
 * ```
 *
 * Every append REBUILDS the whole bucket, so filling one bucket with `k` items
 * copies 1 + 2 + … + k elements — O(k²) — and a scan whose findings cluster
 * (one rule firing across a large directory, one literal repeated through a
 * generated file) is exactly the case where `k` is large. The straight-line
 * `push` below is O(1) amortised per item and produces the identical array.
 *
 * Nothing here sorts. Determinism in this codebase is a property each caller
 * states explicitly — iterating a fixed registry, or sorting by a named key —
 * and a helper that imposed its own order would make that promise harder to
 * read, not easier.
 */

/**
 * Append `value` to `key`'s bucket, creating the bucket on first use.
 * Insertion-ordered, both across keys (`Map` iteration order) and within a
 * bucket.
 */
export function pushInto<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(value);
  else map.set(key, [value]);
}

/**
 * Group `items` by `keyOf` in one pass. The returned `Map` iterates in
 * first-seen key order, and each bucket in encounter order.
 */
export function groupBy<K, V>(items: Iterable<V>, keyOf: (item: V) => K): Map<K, V[]> {
  const out = new Map<K, V[]>();
  for (const item of items) pushInto(out, keyOf(item), item);
  return out;
}
