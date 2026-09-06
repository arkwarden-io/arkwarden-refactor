import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CodexAuthBody,
  decodeJwtExpMs,
  OAuthInvalidGrantError,
  parseCodexAuthBody,
  refreshCodexAuthBody,
  stringifyCodexAuthBody,
} from "#app/utils/agent/codexOAuth";

/**
 * The Codex OAuth refresh — imported by the Cloud through `infraweaver/internal`
 * and run under a row lock there, so its contract is shared by two products and
 * had no test in either. `fetch` is the seam. The 4xx/5xx split is the whole
 * point of `OAuthInvalidGrantError`: a revoked token must NOT be retried, a
 * flaky provider must.
 */
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

function stubFetch(impl: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return impl(String(url), init);
  }) as typeof fetch;
  return calls;
}

const body: CodexAuthBody = {
  auth_mode: "chatgpt",
  tokens: {
    access_token: "old-access",
    refresh_token: "old-refresh",
    id_token: "old-id",
    account_id: "acct-1",
  },
  last_refresh: "2026-01-01T00:00:00.000Z",
};

describe("refreshCodexAuthBody", () => {
  it("POSTs a refresh_token grant with the shared client id, form-encoded, with a 10s timeout", async () => {
    const calls = stubFetch(
      () =>
        new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh" }), {
          status: 200,
        }),
    );
    await refreshCodexAuthBody(body);
    expect(calls[0]!.url).toBe("https://auth.openai.com/oauth/token");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("old-refresh");
    expect(form.get("client_id")).toBe("app_EMoamEEZ73f0CkXaXp7hrann");
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns the rotated body, keeping id_token/account_id when the provider omits them, with a fresh last_refresh", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-05T12:00:00.000Z") });
    stubFetch(
      () =>
        new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh" }), {
          status: 200,
        }),
    );
    expect(await refreshCodexAuthBody(body)).toEqual({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "new-access",
        refresh_token: "new-refresh",
        id_token: "old-id",
        account_id: "acct-1",
      },
      last_refresh: "2026-09-05T12:00:00.000Z",
    });
  });

  it("prefers a NEW id_token from the provider, and omits absent optionals rather than writing undefined", async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({ access_token: "a", refresh_token: "r", id_token: "new-id" }),
          { status: 200 },
        ),
    );
    const rotated = await refreshCodexAuthBody({
      auth_mode: "chatgpt",
      tokens: { access_token: "x", refresh_token: "y" },
    });
    expect(rotated.tokens).toEqual({ access_token: "a", refresh_token: "r", id_token: "new-id" });
    expect("account_id" in rotated.tokens).toBe(false);
  });

  it("throws OAuthInvalidGrantError with the status and body on a 4xx — a revoked token is not retried", async () => {
    stubFetch(() => new Response('{"error":"invalid_grant"}', { status: 400 }));
    const err = await refreshCodexAuthBody(body).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthInvalidGrantError);
    expect((err as OAuthInvalidGrantError).status).toBe(400);
    expect((err as Error).message).toBe(
      'Codex token refresh failed: 400 {"error":"invalid_grant"}',
    );
  });

  it("throws a plain Error on a 5xx — the provider, not the grant, is at fault", async () => {
    stubFetch(() => new Response("upstream down", { status: 503 }));
    const err = await refreshCodexAuthBody(body).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OAuthInvalidGrantError);
    expect((err as Error).message).toBe("Codex token refresh failed: 503 upstream down");
  });

  it("still names the status when the error body cannot be read", async () => {
    stubFetch(() => {
      // `Response.text` is read-only, so override it on the instance rather
      // than assigning through the (declared readonly) property.
      const res = new Response("", { status: 401 });
      Object.defineProperty(res, "text", {
        value: async () => {
          throw new Error("boom");
        },
      });
      return res;
    });
    await expect(refreshCodexAuthBody(body)).rejects.toThrow(/401 $/);
  });
});

describe("decodeJwtExpMs", () => {
  const jwt = (payload: unknown) =>
    `hdr.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

  it("returns exp in milliseconds", () => {
    expect(decodeJwtExpMs(jwt({ exp: 1_700_000_000 }))).toBe(1_700_000_000_000);
  });

  it("returns null for a non-JWT, an unparseable payload, or a missing/invalid exp", () => {
    expect(decodeJwtExpMs("not-a-jwt")).toBeNull();
    expect(decodeJwtExpMs("a.b")).toBeNull();
    expect(decodeJwtExpMs("hdr.!!!.sig")).toBeNull();
    expect(decodeJwtExpMs(jwt({}))).toBeNull();
    expect(decodeJwtExpMs(jwt({ exp: "soon" }))).toBeNull();
    expect(decodeJwtExpMs(jwt({ exp: Number.POSITIVE_INFINITY }))).toBeNull();
  });
});

describe("parseCodexAuthBody / stringifyCodexAuthBody", () => {
  it("round-trips a full body, and drops unknown fields", () => {
    const text = stringifyCodexAuthBody(body);
    expect(text.endsWith("\n")).toBe(true);
    expect(parseCodexAuthBody(text)).toEqual(body);
    expect(
      parseCodexAuthBody(
        JSON.stringify({ ...body, extra: 1, tokens: { ...body.tokens, junk: true } }),
      ),
    ).toEqual(body);
  });

  it("returns null for every shape it cannot trust", () => {
    const cases = [
      "{not json",
      "null",
      "42",
      JSON.stringify({ auth_mode: "apikey", tokens: body.tokens }),
      JSON.stringify({ auth_mode: "chatgpt" }),
      JSON.stringify({ auth_mode: "chatgpt", tokens: "x" }),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "", refresh_token: "r" } }),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "a" } }),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "a", refresh_token: 7 } }),
    ];
    for (const raw of cases) expect(parseCodexAuthBody(raw), raw).toBeNull();
  });

  it("keeps optionals only when they are strings", () => {
    const parsed = parseCodexAuthBody(
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "a", refresh_token: "r", id_token: 5, account_id: "acct" },
        last_refresh: 12,
      }),
    );
    expect(parsed).toEqual({
      auth_mode: "chatgpt",
      tokens: { access_token: "a", refresh_token: "r", account_id: "acct" },
    });
  });
});
