import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "#app/utils/cli";
import {
  DEFAULT_RETRY_AFTER_CAP_MS,
  isTransientServerError,
  parseRetryAfter,
  retry,
} from "#app/utils/retry";

vi.mock("#app/utils/cli", () => ({
  log: {
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock("node:timers/promises", () => ({
  setTimeout: vi.fn(async () => undefined),
}));

const sleepMock = vi.mocked(sleep);
const logInfoMock = vi.mocked(log.info);

// the backoff now adds jitter (`base + random*base*0.5`). Pin Math.random to 0
// so the jittered delay collapses to its `base`, keeping the scheduled-delay assertions
// below deterministic; the jitter itself is exercised explicitly further down.
let randomSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  randomSpy.mockRestore();
  vi.clearAllMocks();
});

describe("retry", () => {
  it("returns the result on first success without sleeping", async () => {
    const fn = vi.fn(async () => "ok");
    await expect(retry(fn)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it("retries transient 'fetch failed' errors with default linear backoff", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");

    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleepMock).toHaveBeenNthCalledWith(1, 1000);
    expect(sleepMock).toHaveBeenNthCalledWith(2, 2000);
    expect(logInfoMock).toHaveBeenCalledWith(
      "» operation failed (attempt 1/3), retrying in 1000ms...",
    );
  });

  it("retries AbortError by name (default shouldRetry)", async () => {
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(abortError)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("retries ECONNRESET errors (default shouldRetry)", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("read ECONNRESET"))
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-transient errors", async () => {
    const fn = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(retry(fn)).rejects.toThrow("boom");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it("does not retry non-Error rejections (default shouldRetry)", async () => {
    const fn = vi.fn(async () => {
      throw "string failure";
    });
    await expect(retry(fn)).rejects.toBe("string failure");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("throws the last error after exhausting all attempts", async () => {
    const fn = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    await expect(retry(fn, { maxAttempts: 2 })).rejects.toThrow("fetch failed");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledTimes(1);
    expect(sleepMock).toHaveBeenCalledWith(1000);
  });

  it("uses delayMs as a linear backoff base", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("e1"))
      .mockRejectedValueOnce(new Error("e2"))
      .mockResolvedValueOnce("ok");

    await expect(retry(fn, { maxAttempts: 3, delayMs: 10, shouldRetry: () => true })).resolves.toBe(
      "ok",
    );

    expect(sleepMock).toHaveBeenNthCalledWith(1, 10);
    expect(sleepMock).toHaveBeenNthCalledWith(2, 20);
  });

  it("honors an explicit delaysMs schedule over maxAttempts", async () => {
    const fn = vi.fn(async () => {
      throw new Error("always");
    });
    await expect(
      retry(fn, { delaysMs: [5, 7], maxAttempts: 99, shouldRetry: () => true }),
    ).rejects.toThrow("always");

    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleepMock).toHaveBeenNthCalledWith(1, 5);
    expect(sleepMock).toHaveBeenNthCalledWith(2, 7);
  });

  it("uses the custom label in the retry log line", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce("ok");

    await retry(fn, { label: "token exchange", shouldRetry: () => true });

    expect(logInfoMock).toHaveBeenCalledWith(
      "» token exchange failed (attempt 1/3), retrying in 1000ms...",
    );
  });

  it("passes the thrown error to a custom shouldRetry and stops when it returns false", async () => {
    const error = new Error("fetch failed");
    const shouldRetry = vi.fn(() => false);
    const fn = vi.fn(async () => {
      throw error;
    });

    await expect(retry(fn, { shouldRetry })).rejects.toBe(error);
    expect(shouldRetry).toHaveBeenCalledWith(error);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // --- jitter + status-coded retry + Retry-After --------------------------

  it("adds jitter on top of the scheduled base (spread [base, 1.5×base))", async () => {
    randomSpy.mockReturnValue(0.5); // delay = round(1000 + 0.5 * 1000 * 0.5) = 1250
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");
    expect(sleepMock).toHaveBeenCalledWith(1250);
  });

  it("retries an error carrying a 429 status code (not just a message match)", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce({ status: 429 })
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledWith(1000); // random pinned to 0 ⇒ base
  });

  it("floors the backoff to a server-supplied Retry-After (retryAfterMs)", async () => {
    const tooBig: Error & { retryAfterMs?: number } = new Error("fetch failed");
    tooBig.retryAfterMs = 5000; // exceeds the 1000ms scheduled base ⇒ wins
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(tooBig)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");
    expect(sleepMock).toHaveBeenCalledWith(5000);
  });

  it("ignores a Retry-After smaller than the scheduled base", async () => {
    const small: Error & { retryAfterMs?: number } = new Error("fetch failed");
    small.retryAfterMs = 100; // below the 1000ms base ⇒ base wins
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(small)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");
    expect(sleepMock).toHaveBeenCalledWith(1000);
  });

  // --- Retry-After cap + header-derived hints (#1005) ---------------------

  it("caps an overlong Retry-After hint at the 20s default", async () => {
    const hostile: Error & { retryAfterMs?: number } = new Error("fetch failed");
    hostile.retryAfterMs = 5 * 60_000; // 5 minutes — would otherwise hang the run
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(hostile)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn)).resolves.toBe("ok");
    expect(sleepMock).toHaveBeenCalledWith(DEFAULT_RETRY_AFTER_CAP_MS);
  });

  it("honors a custom retryAfterCapMs", async () => {
    const big: Error & { retryAfterMs?: number } = new Error("fetch failed");
    big.retryAfterMs = 9_000;
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(big)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn, { retryAfterCapMs: 3_000 })).resolves.toBe("ok");
    // hint (9s) capped to 3s, then floored at the 1s scheduled base ⇒ 3s
    expect(sleepMock).toHaveBeenCalledWith(3_000);
  });

  it("reads a Retry-After delta-seconds response header off the error", async () => {
    const err = Object.assign(new Error("secondary rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "3" } },
    });
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn, { shouldRetry: () => true })).resolves.toBe("ok");
    expect(sleepMock).toHaveBeenCalledWith(3_000);
  });

  it("honors x-ratelimit-reset ONLY when x-ratelimit-remaining is 0", async () => {
    const resetEpoch = Math.floor((Date.now() + 4_000) / 1000);
    const exhausted = Object.assign(new Error("rate limited"), {
      status: 403,
      response: {
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetEpoch),
        },
      },
    });
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(exhausted)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn, { shouldRetry: () => true })).resolves.toBe("ok");
    // ~4s hint (floored at the 1s base, under the 20s cap) — allow slop for clock drift
    const slept = sleepMock.mock.calls[0]?.[0] as number;
    expect(slept).toBeGreaterThan(1_000);
    expect(slept).toBeLessThanOrEqual(DEFAULT_RETRY_AFTER_CAP_MS);
  });

  it("ignores x-ratelimit-reset when remaining > 0 (falls back to fixed backoff)", async () => {
    const notExhausted = Object.assign(new Error("permissions"), {
      status: 403,
      response: {
        headers: {
          "x-ratelimit-remaining": "17",
          "x-ratelimit-reset": String(Math.floor((Date.now() + 3_600_000) / 1000)),
        },
      },
    });
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(notExhausted)
      .mockResolvedValueOnce("ok");

    await expect(retry(fn, { shouldRetry: () => true })).resolves.toBe("ok");
    // reset header ignored ⇒ plain fixed base, not the ~1h-away reset
    expect(sleepMock).toHaveBeenCalledWith(1000);
  });
});

describe("isTransientServerError", () => {
  it("treats HTTP 5xx as transient", () => {
    expect(isTransientServerError({ status: 500 })).toBe(true);
    expect(isTransientServerError({ status: 502 })).toBe(true);
    expect(isTransientServerError({ status: 503 })).toBe(true);
  });

  it("treats deterministic 4xx as non-transient (fails fast)", () => {
    expect(isTransientServerError({ status: 404 })).toBe(false);
    expect(isTransientServerError({ status: 401 })).toBe(false);
    expect(isTransientServerError({ status: 422 })).toBe(false);
  });

  it("treats network-class errors as transient", () => {
    expect(isTransientServerError(new Error("fetch failed"))).toBe(true);
    expect(isTransientServerError(new Error("read ECONNRESET"))).toBe(true);
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isTransientServerError(abort)).toBe(true);
  });

  it("is false for a plain non-network Error and non-Error values", () => {
    expect(isTransientServerError(new Error("bad request"))).toBe(false);
    expect(isTransientServerError("nope")).toBe(false);
    expect(isTransientServerError(null)).toBe(false);
  });
});

describe("parseRetryAfter", () => {
  it("parses delta-seconds into ms", () => {
    expect(parseRetryAfter("120")).toBe(120_000);
    expect(parseRetryAfter("0")).toBe(0);
  });

  it("parses an HTTP-date into a non-negative ms offset", () => {
    const future = new Date(Date.now() + 30_000).toUTCString();
    const ms = parseRetryAfter(future);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(30_000);
    // a past date floors to 0, never negative
    expect(parseRetryAfter(new Date(Date.now() - 60_000).toUTCString())).toBe(0);
  });

  it("returns undefined for empty or unparseable values", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});