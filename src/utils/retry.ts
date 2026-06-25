import { setTimeout as sleep } from "node:timers/promises";
import { log } from "#app/utils/cli";

export type RetryOptions = {
  maxAttempts?: number;
  delayMs?: number;
  /**
   * explicit delay schedule — one entry per retry (length N ⇒ N+1 attempts).
   * when set, overrides `maxAttempts` and `delayMs`. e.g. `[1_000, 3_000]`
   * means up to 3 attempts, sleeping 1s before retry 2 and 3s before retry 3.
   */
  delaysMs?: readonly number[];
  shouldRetry?: (error: unknown) => boolean;
  label?: string;
};

/** A numeric HTTP status carried on an error (some clients set `.status`/`.statusCode`). */
function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as { status?: unknown; statusCode?: unknown };
  if (typeof e.status === "number") return e.status;
  if (typeof e.statusCode === "number") return e.statusCode;
  return undefined;
}

/** A server-suggested retry delay in ms (Retry-After), if the error carries one. */
function retryAfterMsOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const r = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof r === "number" && Number.isFinite(r) && r >= 0 ? r : undefined;
}

/**
 * Parse an HTTP `Retry-After` header value into milliseconds. Accepts the two
 * RFC-9110 forms — delta-seconds (`"120"`) and an HTTP-date (`"Wed, 21 Oct 2026
 * 07:28:00 GMT"`) — and returns `undefined` for anything else. Callers that hold
 * the `Response` attach the result as `retryAfterMs` on the thrown error so
 * {@link retry} can floor its backoff to it.
 */
export function parseRetryAfter(
  value: string | null | undefined,
): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return undefined;
}

// Statuses worth retrying: rate-limit (429) + transient server errors (502/503/504).
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

const defaultShouldRetry = (error: unknown): boolean => {
  const status = statusOf(error);
  if (status !== undefined && RETRYABLE_STATUSES.has(status)) return true;
  if (!(error instanceof Error)) return false;
  return (
    error.name === "AbortError" ||
    error.message.includes("fetch failed") ||
    error.message.includes("ECONNRESET") ||
    error.message.includes("ETIMEDOUT") ||
    /\b(429|502|503|504)\b/.test(error.message)
  );
};

export async function retry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;
  const label = options.label ?? "operation";
  const delays = options.delaysMs
    ? Array.from(options.delaysMs)
    : Array.from(
        { length: (options.maxAttempts ?? 3) - 1 },
        (_, i) => (options.delayMs ?? 1000) * (i + 1),
      );
  const maxAttempts = delays.length + 1;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      if (attempt === maxAttempts || !shouldRetry(error)) {
        throw error;
      }

      const scheduled = delays[attempt - 1] ?? options.delayMs ?? 1000;
      const serverDelay = retryAfterMsOf(error);
      const base =
        serverDelay !== undefined
          ? Math.max(scheduled, serverDelay)
          : scheduled;
      const delay = Math.round(base + Math.random() * base * 0.5);
      log.info(
        `» ${label} failed (attempt ${attempt}/${maxAttempts}), retrying in ${delay}ms...`,
      );
      await sleep(delay);
    }
  }

  throw lastError;
}
