import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchOidcIdToken, mintOidcToken } from "#app/utils/github/github";

vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@actions/core")>()),
  setSecret: vi.fn(),
}));

// the real retry policy (attempts, which errors), with the waits shrunk so the test does not sleep
vi.mock("@arkwarden/core/retry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/core/retry")>();
  type Options = NonNullable<Parameters<typeof actual.retry>[1]>;
  return {
    ...actual,
    retry: <T>(fn: () => Promise<T>, options: Options = {}) =>
      actual.retry(fn, {
        ...options,
        ...(options.delaysMs ? { delaysMs: options.delaysMs.map(() => 1) } : {}),
        retryAfterCapMs: 0,
      }),
  };
});

const CREDS = { requestUrl: "https://token.example/?api-version=2", requestToken: "req" };
let fetchMock: ReturnType<typeof vi.fn>;

function respond(status: number, headers: Record<string, string> = {}): Response {
  return status === 200
    ? Response.json({ value: "oidc-token" })
    : new Response("no", { status, statusText: "Status", headers });
}

/** answer the given statuses in order, repeating the last one */
function serve(...statuses: number[]): void {
  let n = 0;
  fetchMock.mockImplementation(async () =>
    respond(statuses[Math.min(n++, statuses.length - 1)] ?? 200),
  );
}

beforeEach(() => {
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", CREDS.requestUrl);
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", CREDS.requestToken);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("mintOidcToken: which failures are asked again", () => {
  it.each([408, 429, 500, 502, 503])(
    "asks again after a %i and returns the token",
    async (status) => {
      serve(status, 200);

      await expect(mintOidcToken("aud")).resolves.toBe("oidc-token");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each([400, 401, 403, 404])("does not ask again after a %i", async (status) => {
    serve(status);

    await expect(mintOidcToken("aud")).rejects.toThrow(String(status));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after a bounded number of attempts on a persistent 429", async () => {
    serve(429);

    await expect(mintOidcToken("aud")).rejects.toThrow(/429/);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("fetchOidcIdToken: the failure it throws", () => {
  it("carries the status and the Retry-After the retry helper honours, and keeps its message", async () => {
    fetchMock.mockResolvedValueOnce(respond(429, { "retry-after": "5" }));

    const error = await fetchOidcIdToken(CREDS, "aud").catch((e: unknown) => e);

    expect((error as Error).message).toMatch(/OIDC token request failed: 429/);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 5000 });
  });

  it("carries no Retry-After when the service sent none", async () => {
    fetchMock.mockResolvedValueOnce(respond(503));

    const error = await fetchOidcIdToken(CREDS, "aud").catch((e: unknown) => e);

    expect(error).toMatchObject({ status: 503, retryAfterMs: undefined });
  });
});
