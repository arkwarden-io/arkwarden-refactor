import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as core from "@actions/core";
import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "#app/utils/cloud/apiFetch";
import {
  acquireNewToken,
  createOctokit,
  ensureGitHubToken,
  mintOidcToken,
  parseRepoContext,
  timeoutFetch,
  type UsageSummary,
  writeGitHubUsageSummaryToFile,
} from "#app/utils/github/github";
import { adoptHandedOffOidc, dropOidcCreds, HANDOFF_VAR } from "#app/utils/oidcHandoff";

vi.mock("#app/utils/cloud/apiFetch", () => ({
  apiFetch: vi.fn(),
}));

const retryState = vi.hoisted(() => ({
  lastOptions: undefined as
    | {
        label?: string;
        delaysMs?: readonly number[];
        shouldRetry?: (error: unknown) => boolean;
      }
    | undefined,
}));

vi.mock("@arkwarden/core/retry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/core/retry")>()),
  retry: vi.fn(
    async (
      fn: () => Promise<unknown>,
      options?: { label?: string; shouldRetry?: (error: unknown) => boolean },
    ) => {
      // the token exchange's own policy; the OIDC mint inside it retries on its own label
      if (options?.label !== "OIDC token request") retryState.lastOptions = options;
      return fn();
    },
  ),
}));

vi.mock("@actions/core", () => ({
  setSecret: vi.fn(),
}));

// the GitHub token service the OIDC request credentials point at
const oidcFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
  Response.json({ value: "oidc-token" }),
);

vi.mock("node:fs/promises", () => ({
  rename: vi.fn(async () => undefined),
}));

// the staging file is created by the safe-write helper (covered against a real directory in
// github.usageSummary.test.ts); here it only records what it was asked to write
vi.mock("@arkwarden/sandbox/seal", () => ({
  writeToolOutputFile: vi.fn((dir: string, name: string) => join(dir, name)),
}));

const apiFetchMock = vi.mocked(apiFetch);

function jsonResponse(body: unknown, init?: { status?: number; statusText?: string }): Response {
  const status = init?.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: init?.statusText ?? "OK",
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** a real Response: Octokit reads headers and content-type, which `jsonResponse` lacks */
function ghResponse(body: unknown, init?: { status?: number; statusText?: string }): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    statusText: init?.statusText ?? "OK",
    headers: { "content-type": "application/json" },
  });
}

function stubNoOidcEnv(): void {
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "");
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "");
  vi.stubEnv("GITHUB_ACTIONS", "");
  vi.stubEnv("GITHUB_APP_ID", "");
  vi.stubEnv("GITHUB_PRIVATE_KEY", "");
}

function stubOidcEnv(): void {
  vi.stubGlobal("fetch", oidcFetch);
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", "https://token.example/?api-version=2");
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "req-token");
}

const savedGithubToken = process.env.GITHUB_TOKEN;

beforeEach(() => {
  retryState.lastOptions = undefined;
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (savedGithubToken === undefined) {
    delete process.env.GITHUB_TOKEN;
  } else {
    process.env.GITHUB_TOKEN = savedGithubToken;
  }
});

describe("parseRepoContext", () => {
  it("parses owner and name from GITHUB_REPOSITORY", () => {
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    expect(parseRepoContext()).toEqual({ owner: "acme", name: "widgets" });
  });

  it("throws when GITHUB_REPOSITORY is unset", () => {
    vi.stubEnv("GITHUB_REPOSITORY", "");
    expect(() => parseRepoContext()).toThrow("GITHUB_REPOSITORY environment variable is required");
  });

  it("throws on a malformed value", () => {
    vi.stubEnv("GITHUB_REPOSITORY", "no-slash");
    expect(() => parseRepoContext()).toThrow("Invalid GITHUB_REPOSITORY format: no-slash");
  });

  it("throws when the repo part is empty", () => {
    vi.stubEnv("GITHUB_REPOSITORY", "acme/");
    expect(() => parseRepoContext()).toThrow("Invalid GITHUB_REPOSITORY format");
  });
});

describe("mintOidcToken", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mint-oidc-"));
  });
  afterEach(() => {
    dropOidcCreds();
    rmSync(dir, { recursive: true, force: true });
  });

  /** what the entry point's re-exec leaves for the process that runs the engine */
  function handOff(): void {
    const sub = join(dir, "iw-oidc-test");
    mkdirSync(sub, { mode: 0o700 });
    writeFileSync(
      join(sub, "creds.json"),
      JSON.stringify({ requestUrl: "https://handed.example/?v=1", requestToken: "handed-token" }),
      { mode: 0o600 },
    );
    vi.stubEnv(HANDOFF_VAR, join(sub, "creds.json"));
    adoptHandedOffOidc();
  }

  it("mints from the credentials a re-exec handed over when the environment has none", async () => {
    stubNoOidcEnv();
    vi.stubGlobal("fetch", oidcFetch);
    handOff();

    await expect(mintOidcToken("aud")).resolves.toBe("oidc-token");

    expect(oidcFetch).toHaveBeenCalledWith(
      "https://handed.example/?v=1&audience=aud",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer handed-token" }),
      }),
    );
  });

  it("cannot mint once the credentials are dropped, and says what the job lacks", async () => {
    stubNoOidcEnv();
    vi.stubGlobal("fetch", oidcFetch);
    handOff();
    dropOidcCreds();

    await expect(mintOidcToken("aud")).rejects.toThrow(/id-token: write/);
    expect(oidcFetch).not.toHaveBeenCalled();
  });

  it("does not repeat a request the token service refused", async () => {
    stubOidcEnv();
    oidcFetch.mockResolvedValueOnce(new Response("no", { status: 403, statusText: "Forbidden" }));

    await expect(mintOidcToken("aud")).rejects.toThrow(/403/);
    expect(oidcFetch).toHaveBeenCalledTimes(1);
  });
});

describe("acquireNewToken — OIDC path", () => {
  it("exchanges the OIDC token and appends the target repo to the repos param", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(jsonResponse({ token: "installation-token" }));

    await expect(acquireNewToken()).resolves.toBe("installation-token");

    expect(oidcFetch).toHaveBeenCalledWith(
      "https://token.example/?api-version=2&audience=arkwarden-api",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer req-token" }),
      }),
    );
    expect(core.setSecret).toHaveBeenCalledWith("oidc-token");
    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/github/installation-token?repos=widgets",
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer oidc-token",
        }),
      }),
    );
  });

  it("merges explicit repos with the target repo and sends permissions in the body", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(jsonResponse({ token: "t" }));

    await acquireNewToken({
      repos: ["other"],
      permissions: { contents: "write" },
    });

    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/github/installation-token?repos=other,widgets",
        body: JSON.stringify({ permissions: { contents: "write" } }),
      }),
    );
  });

  it("omits the repos param when no repos are known", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "");
    apiFetchMock.mockResolvedValue(jsonResponse({ token: "t" }));

    await acquireNewToken();

    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/api/github/installation-token" }),
    );
  });

  it("explains a refused write grant, naming the cause and the fix and keeping the code", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
    apiFetchMock.mockResolvedValue(
      jsonResponse({ error: "write_permissions_not_allowed_for_event" }, { status: 403 }),
    );

    const error = await acquireNewToken({ permissions: { contents: "write" } }).catch(
      (e: unknown) => e as Error,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("write_permissions_not_allowed_for_event");
    expect(message).toContain("`pull_request`");
    expect(message).toContain("contents: write");
    expect(message).toContain("claim:<id>");
    expect(message).toContain("examples/terraform-code-review-cloud.yml");
    expect(message).toContain("GH_TOKEN");
    expect((error as { status?: number }).status).toBe(403);
    // a refusal by design is not retried
    expect(retryState.lastOptions?.shouldRetry?.(error)).toBe(false);
  });

  it("explains a write grant refused off the default branch, and does not retry it", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(
      jsonResponse({ error: "write_permissions_not_allowed_for_ref" }, { status: 403 }),
    );

    const error = await acquireNewToken({ permissions: { contents: "write" } }).catch(
      (e: unknown) => e as Error,
    );

    const message = (error as Error).message;
    expect(message).toMatch(/^write_permissions_not_allowed_for_ref: .*default branch/s);
    expect(message).toContain("claim:<id>");
    expect(message).toContain("GH_TOKEN");
    expect(retryState.lastOptions?.shouldRetry?.(error)).toBe(false);
  });

  it("says where to turn write tokens on, and does not retry", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(
      jsonResponse({ error: "write_tokens_not_enabled" }, { status: 403 }),
    );

    const error = await acquireNewToken({ permissions: { contents: "write" } }).catch(
      (e: unknown) => e as Error,
    );

    const message = (error as Error).message;
    expect(message).toMatch(/^write_tokens_not_enabled: .*acme\/widgets/s);
    expect(message).toContain('"Allow write tokens" on the repository\'s page in ArkWarden Cloud');
    expect(retryState.lastOptions?.shouldRetry?.(error)).toBe(false);
  });

  it("words the refusal without an event when the runner names none", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    vi.stubEnv("GITHUB_EVENT_NAME", "");
    apiFetchMock.mockResolvedValue(
      jsonResponse({ error: "write_permissions_not_allowed_for_event" }, { status: 403 }),
    );

    await expect(acquireNewToken()).rejects.toThrow(
      /^write_permissions_not_allowed_for_event: .* for this event/s,
    );
  });

  it("surfaces the server-provided error message on a non-2xx response", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(
      jsonResponse({ error: "app not installed — visit https://example/install" }, { status: 404 }),
    );

    await expect(acquireNewToken()).rejects.toThrow(
      "app not installed — visit https://example/install",
    );
  });

  it("falls back to a generic message when the error field is not a string", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(
      jsonResponse({ error: 42 }, { status: 503, statusText: "Service Unavailable" }),
    );

    await expect(acquireNewToken()).rejects.toThrow(
      "Token exchange failed: 503 Service Unavailable",
    );
  });

  it("falls back to a generic message when the error body is not JSON", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      statusText: "Bad Gateway",
      json: async () => {
        throw new Error("not json");
      },
    } as unknown as Response);

    await expect(acquireNewToken()).rejects.toThrow("Token exchange failed: 502 Bad Gateway");
  });

  it("leaves the timeout to apiFetch's default rather than passing its own signal", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(jsonResponse({ token: "t" }));

    await acquireNewToken();

    expect(apiFetchMock.mock.calls[0]?.[0]).not.toHaveProperty("signal");
  });

  it("waits out an outage at the start of a run, but not while a tool call waits on a re-mint", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockImplementation(async () => jsonResponse({ token: "t" }));
    const total = () => (retryState.lastOptions?.delaysMs ?? []).reduce((sum, ms) => sum + ms, 0);
    await acquireNewToken();
    expect(total()).toBeGreaterThanOrEqual(120_000);
    await acquireNewToken({
      oidc: { requestUrl: "https://oidc.example/req?v=1", requestToken: "rt" },
    });
    expect(total()).toBeLessThanOrEqual(5_000);
  });

  it("maps the default timeout's TimeoutError to a retryable timeout message", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    // what fetch rejects with when AbortSignal.timeout() fires
    apiFetchMock.mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError"));

    const error = await acquireNewToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Token exchange timed out after 30000ms");
    expect(retryState.lastOptions?.shouldRetry?.(error)).toBe(true);
  });

  it("retries 5xx and 429 token-exchange failures but not 4xx", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");

    const errorForStatus = async (status: number): Promise<unknown> => {
      apiFetchMock.mockResolvedValueOnce(jsonResponse({ error: `status ${status}` }, { status }));
      return acquireNewToken().then(
        () => {
          throw new Error("expected acquireNewToken to reject");
        },
        (error: unknown) => error,
      );
    };

    const notFound = await errorForStatus(404);
    const serverError = await errorForStatus(500);
    const rateLimited = await errorForStatus(429);

    const shouldRetry = retryState.lastOptions?.shouldRetry;
    if (!shouldRetry) throw new Error("expected retry options to have been captured");

    expect(shouldRetry(notFound)).toBe(false);
    expect(shouldRetry(serverError)).toBe(true);
    expect(shouldRetry(rateLimited)).toBe(true);
  });

  it("retries plain network errors by message, but not unrelated errors", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    apiFetchMock.mockResolvedValue(jsonResponse({ token: "t" }));
    await acquireNewToken();

    const shouldRetry = retryState.lastOptions?.shouldRetry;
    if (!shouldRetry) throw new Error("expected retry options to have been captured");

    expect(shouldRetry(new Error("fetch failed"))).toBe(true);
    expect(shouldRetry(new Error("Token exchange timed out after 30000ms"))).toBe(true);
    expect(shouldRetry(new Error("read ECONNRESET"))).toBe(true);
    expect(shouldRetry(new Error("connect ETIMEDOUT"))).toBe(true);
    expect(shouldRetry(new Error("schema validation failed"))).toBe(false);
    expect(shouldRetry("not an error")).toBe(false);
  });
});

describe("acquireNewToken — no OIDC", () => {
  it("explains the missing id-token permission when running in GitHub Actions", async () => {
    stubNoOidcEnv();
    vi.stubEnv("GITHUB_ACTIONS", "true");

    await expect(acquireNewToken()).rejects.toThrow(
      "missing `permissions: id-token: write` on the ArkWarden workflow job",
    );
  });

  it("requires GitHub App credentials for local development", async () => {
    stubNoOidcEnv();

    await expect(acquireNewToken()).rejects.toThrow(
      "GITHUB_APP_ID and GITHUB_PRIVATE_KEY must be set",
    );
  });
});

describe("acquireNewToken — GitHub App path (local dev)", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  function stubAppEnv(): void {
    stubNoOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    vi.stubEnv("GITHUB_APP_ID", "12345");
    // encode with literal \n to exercise the unescaping in acquireTokenViaGitHubApp
    vi.stubEnv("GITHUB_PRIVATE_KEY", privateKey.replace(/\n/g, "\\n"));
  }

  it("signs a JWT, finds the installation with repo access, and mints a token", async () => {
    stubAppEnv();
    const tokensByInstallation: Record<string, string[]> = {
      "11": ["tmp-11"],
      "22": ["tmp-22", "final-22"],
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/app/installations") {
        const headers = init?.headers as Record<string, string>;
        // a real three-segment JWT must be presented
        expect(headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/i);
        return ghResponse([
          { id: 11, account: { login: "someone-else", type: "User" } },
          { id: 22, account: { login: "acme", type: "Organization" } },
        ]);
      }
      const tokenMatch = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (tokenMatch) {
        const queue = tokensByInstallation[tokenMatch[1] ?? ""] ?? [];
        const token = queue.shift();
        return ghResponse({ token, expires_at: "soon" });
      }
      if (path === "/installation/repositories") {
        const headers = init?.headers as Record<string, string>;
        if (headers.authorization === "token tmp-22") {
          return ghResponse({
            repositories: [{ owner: { login: "ACME" }, name: "Widgets" }],
          });
        }
        return ghResponse({
          repositories: [{ owner: { login: "someone-else" }, name: "x" }],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(acquireNewToken({ permissions: { contents: "write" } })).resolves.toBe("final-22");

    // the final mint carries the requested permissions in the body
    const finalCall = fetchMock.mock.calls.at(-1);
    if (!finalCall) throw new Error("expected a final access_tokens call");
    expect(finalCall[1]?.body).toBe(JSON.stringify({ permissions: { contents: "write" } }));
  });

  it("resolves the installation in ONE call via /repos/{owner}/{repo}/installation", async () => {
    // The probe loop costs two calls per installation (mint a token, list its
    // repositories) and grows with the App's install count, not with anything
    // about this repo. The direct endpoint answers the same question once.
    stubAppEnv();
    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/repos/acme/widgets/installation") {
        return ghResponse({ id: 77 });
      }
      if (path === "/app/installations/77/access_tokens") {
        return ghResponse({ token: "final-77", expires_at: "later" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(acquireNewToken()).resolves.toBe("final-77");
    // Never enumerated installations at all.
    const paths = fetchMock.mock.calls.map((c) => new URL(c[0] as string).pathname);
    expect(paths).not.toContain("/app/installations");
    expect(paths).not.toContain("/installation/repositories");
  });

  it("falls back to the probe loop when the direct lookup 404s", async () => {
    // The direct endpoint 404s for an App whose installation reaches the repo
    // through a repository SELECTION rather than a direct grant, so the loop has
    // to stay — and it is also what produces the useful diagnosis when nothing
    // has access at all.
    stubAppEnv();
    const fetchMock = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      const path = new URL(url).pathname;
      if (path === "/repos/acme/widgets/installation") {
        return ghResponse({ message: "Not Found" }, { status: 404, statusText: "Not Found" });
      }
      if (path === "/app/installations") {
        return ghResponse([{ id: 22, account: { login: "acme", type: "Organization" } }]);
      }
      if (path === "/app/installations/22/access_tokens") {
        return ghResponse({ token: "tmp-22", expires_at: "soon" });
      }
      if (path === "/installation/repositories") {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        expect(headers.authorization).toBe("token tmp-22");
        return ghResponse({ repositories: [{ owner: { login: "acme" }, name: "widgets" }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(acquireNewToken()).resolves.toBe("tmp-22");
    const paths = fetchMock.mock.calls.map((c) => new URL(c[0] as string).pathname);
    expect(paths).toContain("/app/installations");
  });

  it("throws when no installation has access to the target repository", async () => {
    stubAppEnv();
    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/app/installations") {
        return ghResponse([{ id: 11, account: { login: "someone-else", type: "User" } }]);
      }
      if (path.endsWith("/access_tokens")) {
        return ghResponse({ token: "tmp", expires_at: "soon" });
      }
      if (path === "/installation/repositories") {
        // checkRepositoryAccess swallows this failure and reports no access
        return ghResponse({ message: "boom" }, { status: 500, statusText: "Server Error" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(acquireNewToken()).rejects.toThrow(
      "No installation found with access to acme/widgets",
    );
  });

  it("surfaces the last mint error alongside the not-found diagnosis", async () => {
    // A systemic failure (bad App private key, clock skew) makes EVERY mint fail.
    // The bare "no installation found" message sends the reader off to reinstall a
    // correctly-installed App, so the underlying error must ride along.
    stubAppEnv();
    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/app/installations") {
        return ghResponse([{ id: 11, account: { login: "acme", type: "Organization" } }]);
      }
      if (path.endsWith("/access_tokens")) {
        return ghResponse(
          { message: "A JSON web token could not be decoded" },
          { status: 401, statusText: "Unauthorized" },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(acquireNewToken()).rejects.toThrow(
      /No installation found with access to acme\/widgets\..*Last error while probing 1 installation\(s\):/s,
    );
  });

  it("skips installations whose token mint fails and keeps searching", async () => {
    stubAppEnv();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/app/installations") {
        return ghResponse([
          { id: 11, account: { login: "a", type: "User" } },
          { id: 22, account: { login: "acme", type: "Organization" } },
        ]);
      }
      if (path === "/app/installations/11/access_tokens") {
        return ghResponse({ message: "nope" }, { status: 403, statusText: "Forbidden" });
      }
      if (path === "/app/installations/22/access_tokens") {
        return ghResponse({ token: "t22", expires_at: "soon" });
      }
      if (path === "/installation/repositories") {
        const headers = init?.headers as Record<string, string>;
        expect(headers.authorization).toBe("token t22");
        return ghResponse({
          repositories: [{ owner: { login: "acme" }, name: "widgets" }],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(acquireNewToken()).resolves.toBe("t22");
  });

  it("ensureGitHubToken exports the minted app token when no token exists", async () => {
    stubAppEnv();
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    const tokens = ["tmp-22", "final-22"];
    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/app/installations") {
        return ghResponse([{ id: 22, account: { login: "acme", type: "Organization" } }]);
      }
      if (path === "/app/installations/22/access_tokens") {
        return ghResponse({ token: tokens.shift(), expires_at: "soon" });
      }
      if (path === "/installation/repositories") {
        return ghResponse({
          repositories: [{ owner: { login: "acme" }, name: "widgets" }],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await ensureGitHubToken();

    // with no permissions requested, the final mint has the same scope as the
    // probe's, so createAppAuth's token cache hands back the probe token
    expect(process.env.GITHUB_TOKEN).toBe("tmp-22");
    expect(tokens).toEqual(["final-22"]);
  });
});

describe("ensureGitHubToken", () => {
  it("always mints a fresh token when OIDC is available", async () => {
    stubOidcEnv();
    vi.stubEnv("GITHUB_REPOSITORY", "acme/widgets");
    vi.stubEnv("GITHUB_TOKEN", "stale-runner-token");
    apiFetchMock.mockResolvedValue(jsonResponse({ token: "fresh-token" }));

    await ensureGitHubToken();

    expect(process.env.GITHUB_TOKEN).toBe("fresh-token");
  });

  it("keeps an existing GITHUB_TOKEN when OIDC is unavailable", async () => {
    stubNoOidcEnv();
    vi.stubEnv("GITHUB_TOKEN", "existing");

    await ensureGitHubToken();

    expect(process.env.GITHUB_TOKEN).toBe("existing");
    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it("accepts GH_TOKEN as an existing credential", async () => {
    stubNoOidcEnv();
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "gh-existing");

    await ensureGitHubToken();

    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it("propagates acquisition failures when no token source exists", async () => {
    stubNoOidcEnv();
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");

    await expect(ensureGitHubToken()).rejects.toThrow(
      "GITHUB_APP_ID and GITHUB_PRIVATE_KEY must be set",
    );
  });
});

describe("writeGitHubUsageSummaryToFile", () => {
  async function writtenSummary(path: string): Promise<UsageSummary> {
    await writeGitHubUsageSummaryToFile(path);
    const call = vi.mocked(writeToolOutputFile).mock.calls.at(-1);
    if (!call) throw new Error("expected writeToolOutputFile to have been called");
    return JSON.parse(String(call[2])) as UsageSummary;
  }

  it("writes the summary atomically via a temp file in the same directory", async () => {
    const target = join("out", "usage.json");
    const summary = await writtenSummary(target);

    const expectedTmp = join(dirname(target), `.usage-summary-${process.pid}.tmp`);
    expect(writeToolOutputFile).toHaveBeenCalledWith(
      dirname(target),
      `.usage-summary-${process.pid}.tmp`,
      expect.any(String),
    );
    expect(rename).toHaveBeenCalledWith(expectedTmp, target);
    expect(summary.version).toBe(1);
    expect(summary.github.core).toMatchObject({
      requestCount: expect.any(Number),
    });
    expect(summary.github.graphql).toMatchObject({
      requestCount: expect.any(Number),
    });
  });

  it("tracks octokit request usage from rate-limit headers, including error responses", async () => {
    const target = join("out", "usage.json");
    const before = await writtenSummary(target);

    const octokit = createOctokit("test-token");

    const okFetch = vi.fn(
      async () =>
        new Response("{}", {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-resource": "core",
            "x-ratelimit-remaining": "42",
            "x-ratelimit-reset": "100",
          },
        }),
    );
    await octokit.request("GET /zen", { request: { fetch: okFetch } });

    const middle = await writtenSummary(target);
    expect(middle.github.core.requestCount).toBe(before.github.core.requestCount + 1);
    expect(middle.github.core.rateLimitRemaining).toBe(42);
    expect(middle.github.core.rateLimitResetMs).toBe(100_000);

    // a failing request still records usage from the error response headers
    const errorFetch = vi.fn(
      async () =>
        new Response('{"message":"not found"}', {
          status: 404,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-resource": "core",
            "x-ratelimit-remaining": "7",
          },
        }),
    );
    await expect(
      octokit.request("GET /missing", { request: { fetch: errorFetch } }),
    ).rejects.toThrow();

    // a response without the resource header is ignored
    const headerlessFetch = vi.fn(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await octokit.request("GET /zen", { request: { fetch: headerlessFetch } });

    // a resource without rate-limit headers counts the request but keeps nulls
    const graphqlFetch = vi.fn(
      async () =>
        new Response("{}", {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-resource": "graphql",
          },
        }),
    );
    await octokit.request("GET /zen", { request: { fetch: graphqlFetch } });

    // a plain network failure carries no response and records nothing
    const brokenFetch = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    await expect(
      octokit.request("GET /zen", {
        request: { fetch: brokenFetch, retries: 0 },
      }),
    ).rejects.toThrow();

    const after = await writtenSummary(target);
    expect(after.github.core.requestCount).toBe(before.github.core.requestCount + 2);
    expect(after.github.core.rateLimitRemaining).toBe(7);
    // reset header was absent on the error response — previous value sticks
    expect(after.github.core.rateLimitResetMs).toBe(100_000);
    expect(after.github.graphql.requestCount).toBe(before.github.graphql.requestCount + 1);
    expect(after.github.graphql.rateLimitRemaining).toBeNull();
    expect(after.github.graphql.rateLimitResetMs).toBeNull();
  });

  it("retries a primary rate-limited request once via the throttling plugin", async () => {
    const octokit = createOctokit("test-token");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('{"message":"API rate limit exceeded"}', {
          status: 403,
          headers: {
            "content-type": "application/json",
            "retry-after": "0",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "0",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const response = await octokit.request("GET /zen", {
      request: { fetch: fetchMock },
    });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a secondary rate-limited request once via the throttling plugin", {
    timeout: 10_000,
  }, async () => {
    const octokit = createOctokit("test-token");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('{"message":"You have exceeded a secondary rate limit"}', {
          status: 403,
          // "0" is falsy and makes the plugin fall back to a 60s wait — use 1s
          headers: {
            "content-type": "application/json",
            "retry-after": "1",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const response = await octokit.request("GET /zen", {
      request: { fetch: fetchMock },
    });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("createOctokit — installation-token refresh on 401 (#891)", () => {
  function recordingFetch(...responses: Response[]) {
    const seenAuth: (string | undefined)[] = [];
    let i = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth.push(headers.authorization);
      const res = responses[Math.min(i, responses.length - 1)];
      i += 1;
      return res;
    });
    return { fetchMock, seenAuth };
  }

  const unauthorized = () =>
    new Response('{"message":"Bad credentials"}', {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  const ok = () =>
    new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  it("sends the token as the Authorization header (auth lives in the hook, not the constructor)", async () => {
    const octokit = createOctokit("tok-1");
    const { fetchMock, seenAuth } = recordingFetch(ok());

    await octokit.request("GET /zen", {
      request: { fetch: fetchMock, retries: 0 },
    });

    expect(seenAuth[0]).toBe("token tok-1");
  });

  it("re-acquires a fresh token on a 401 and replays the request with it", async () => {
    const refreshAuth = vi.fn(async (_stale: string) => "tok-2");
    const octokit = createOctokit("tok-1", refreshAuth);
    const { fetchMock, seenAuth } = recordingFetch(unauthorized(), ok());

    const res = await octokit.request("GET /zen", {
      request: { fetch: fetchMock, retries: 0 },
    });

    expect(res.status).toBe(200);
    // refreshAuth single-flights on the token that was actually sent
    expect(refreshAuth).toHaveBeenCalledWith("tok-1");
    expect(seenAuth).toEqual(["token tok-1", "token tok-2"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws the 401 unchanged when no refresher is wired", async () => {
    const octokit = createOctokit("tok-1");
    const { fetchMock } = recordingFetch(unauthorized());

    await expect(
      octokit.request("GET /zen", {
        request: { fetch: fetchMock, retries: 0 },
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("retries the refresh exactly once — a second 401 surfaces to the caller", async () => {
    const refreshAuth = vi.fn(async () => "tok-2");
    const octokit = createOctokit("tok-1", refreshAuth);
    const { fetchMock } = recordingFetch(unauthorized(), unauthorized());

    await expect(
      octokit.request("GET /zen", {
        request: { fetch: fetchMock, retries: 0 },
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(refreshAuth).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("timeoutFetch — every GitHub request is bounded", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("always sends a signal, and keeps the caller's own abort", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        seen.push(init?.signal ?? undefined);
        return new Response("{}");
      }),
    );

    await timeoutFetch("https://api.github.com/zen");
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(seen[0]?.aborted).toBe(false);

    const controller = new AbortController();
    await timeoutFetch("https://api.github.com/zen", { signal: controller.signal });
    controller.abort();
    expect(seen[1]?.aborted).toBe(true);
  });
});
