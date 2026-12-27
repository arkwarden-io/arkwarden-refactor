/** Wait until every promise has settled, either way, or until `ms` have passed. Never throws. */
export async function settleWithin(
  promises: Iterable<Promise<unknown> | undefined>,
  ms: number,
): Promise<void> {
  const pending = [...promises].filter((p) => p !== undefined);
  if (pending.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([Promise.allSettled(pending), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
