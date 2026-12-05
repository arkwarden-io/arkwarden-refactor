/**
 * The GitHub Actions `post:` hook's only job: persist a rotated Codex refresh
 * chain back to the ArkWarden secret store.
 *
 * It had no behavioural coverage at all — `entryPost.stdlibOnly.test.ts` asserts
 * the import graph and nothing else. That is the worst combination available: the
 * module runs after EVERY run, it moves a live credential, and by design it
 * swallows every failure so the finished workflow isn't flipped red. A bug here
 * is therefore invisible in CI and surfaces as "my Codex auth keeps breaking".
 *
 * So these pin the decisions, the payload, and — for the paths that must NOT
 * write — that no request was made at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fs, gha, cloud } = vi.hoisted(() => ({
  fs: { readFileSync: vi.fn() },
  gha: { getState: vi.fn(), info: vi.fn(), warning: vi.fn() },
  cloud: { cloudFetch: vi.fn() },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: fs.readFileSync };
});
vi.mock("#app/utils/github/ghaCore", () => gha);
vi.mock("#app/utils/cloud/cloudFetchCore", () => cloud);

// `detectCodexRefresh` is deliberately NOT mocked: it is the actual "did the
// chain rotate?" decision, and stubbing it would leave the only interesting
// branch — refreshed vs. unchanged — asserted against a fake.
const { runCodexWriteback } = await import("#app/utils/agent/codexWriteback");

const ORIGINAL_REFRESH = "refresh-token-v1";
const AUTH_PATH = "/home/runner/.local/share/opencode/auth.json";

const state = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    apiToken: "akw_test_token",
    authPath: AUTH_PATH,
    originalRefresh: ORIGINAL_REFRESH,
    ...over,
  });

/** An OpenCode auth.json whose openai entry carries `refresh`. */
const authFile = (refresh: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    openai: {
      type: "oauth",
      access: "access-token",
      refresh,
      accountId: "acct_123",
      ...over,
    },
  });

const okResponse = () => ({ ok: true, status: 200, text: async () => "" });

/** Arrange the happy path; individual tests override one step. */
function arrangeRefreshed(): void {
  gha.getState.mockReturnValue(state());
  fs.readFileSync.mockReturnValue(authFile("refresh-token-v2"));
  cloud.cloudFetch.mockResolvedValue(okResponse());
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("runCodexWriteback — the write path", () => {
  it("PUTs the rotated chain to the runtime-secret endpoint", async () => {
    arrangeRefreshed();

    expect(await runCodexWriteback()).toBe("persisted");

    expect(cloud.cloudFetch).toHaveBeenCalledTimes(1);
    const sent = cloud.cloudFetch.mock.calls[0]?.[0];
    expect(sent.path).toBe("/api/runtime/secret");
    expect(sent.method).toBe("PUT");
  });

  it("authenticates with the token from state, as a bearer", async () => {
    arrangeRefreshed();
    await runCodexWriteback();

    const sent = cloud.cloudFetch.mock.calls[0]?.[0];
    expect(sent.headers.authorization).toBe("Bearer akw_test_token");
    expect(sent.headers["content-type"]).toBe("application/json");
  });

  it("sends the NEW refresh token, converted to Codex CLI shape", async () => {
    // The conversion is the whole point: OpenCode's `{openai:{access,refresh}}`
    // is not a shape the Codex CLI can load back.
    arrangeRefreshed();
    await runCodexWriteback();

    const body = JSON.parse(cloud.cloudFetch.mock.calls[0]?.[0].body);
    expect(body.name).toBe("CODEX_AUTH_JSON");

    const value = JSON.parse(body.value);
    expect(value.auth_mode).toBe("chatgpt");
    expect(value.tokens.refresh_token).toBe("refresh-token-v2");
    expect(value.tokens.access_token).toBe("access-token");
    expect(value.tokens.account_id).toBe("acct_123");
  });

  it("never sends the superseded refresh token", async () => {
    // Writing the OLD chain back would be worse than doing nothing: it would
    // overwrite a good stored credential with a spent one.
    arrangeRefreshed();
    await runCodexWriteback();

    expect(cloud.cloudFetch.mock.calls[0]?.[0].body).not.toContain(ORIGINAL_REFRESH);
  });

  it("reads the auth file named by state, not a guessed default", async () => {
    arrangeRefreshed();
    await runCodexWriteback();

    expect(fs.readFileSync).toHaveBeenCalledWith(AUTH_PATH, "utf8");
  });
});

describe("runCodexWriteback — the no-op paths write nothing", () => {
  it("skips silently when the main step saved no state", async () => {
    gha.getState.mockReturnValue("");

    expect(await runCodexWriteback()).toBe("no-state");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
    // A run that never used Codex is the common case — it must not warn.
    expect(gha.warning).not.toHaveBeenCalled();
  });

  it("warns and stops on malformed state rather than throwing", async () => {
    gha.getState.mockReturnValue("{not json");

    expect(await runCodexWriteback()).toBe("malformed-state");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
    expect(gha.warning).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["apiToken", { apiToken: "" }],
    ["authPath", { authPath: "" }],
    ["originalRefresh", { originalRefresh: "" }],
  ])("refuses to proceed when state is missing %s", async (_field, over) => {
    gha.getState.mockReturnValue(state(over));

    expect(await runCodexWriteback()).toBe("incomplete-state");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("stops when the auth file is absent — the agent never wrote one", async () => {
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    expect(await runCodexWriteback()).toBe("auth-file-missing");
    expect(fs.readFileSync).toHaveBeenCalledTimes(1);
    expect(gha.warning).not.toHaveBeenCalled();
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("stops when the auth file cannot be read", async () => {
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });

    expect(await runCodexWriteback()).toBe("auth-file-unreadable");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("surfaces a permission error as a warning rather than reading it as 'not found'", async () => {
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });

    expect(await runCodexWriteback()).toBe("auth-file-unreadable");
    expect(gha.warning).toHaveBeenCalledWith(expect.stringContaining("cannot read"));
    expect(gha.warning).toHaveBeenCalledWith(expect.stringContaining("EACCES"));
  });

  it("does NOT write when the chain never rotated", async () => {
    // The common case for a short run: OpenCode loaded the token and never had
    // to refresh it. Writing anyway would be a pointless secret-store round trip
    // on every single run.
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockReturnValue(authFile(ORIGINAL_REFRESH));

    expect(await runCodexWriteback()).toBe("unchanged");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("does NOT write when the auth file is unparseable or the wrong shape", async () => {
    gha.getState.mockReturnValue(state());

    for (const content of [
      "not json at all",
      JSON.stringify({}),
      JSON.stringify({ openai: { type: "api", key: "sk-x" } }),
      JSON.stringify({ openai: { type: "oauth", refresh: "v2" } }), // no access
    ]) {
      cloud.cloudFetch.mockClear();
      fs.readFileSync.mockReturnValue(content);
      expect(await runCodexWriteback(), content.slice(0, 40)).toBe("unchanged");
      expect(cloud.cloudFetch).not.toHaveBeenCalled();
    }
  });
});

describe("runCodexWriteback — failures stay best-effort", () => {
  it("reports a rejection without throwing, naming the status", async () => {
    // The workflow has already published its result; throwing here would flip a
    // green run red over a credential refresh the user can redo by hand.
    arrangeRefreshed();
    cloud.cloudFetch.mockResolvedValue({
      ok: false,
      status: 403,
      text: async () => "forbidden",
    });

    expect(await runCodexWriteback()).toBe("rejected");
    expect(gha.warning.mock.calls.at(-1)?.[0]).toContain("403");
  });

  it("logs a bounded slice of a rejection body", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => "x".repeat(5000),
    });

    await runCodexWriteback();
    expect(String(gha.warning.mock.calls.at(-1)?.[0]).length).toBeLessThan(300);
  });

  it("survives an error body that itself fails to read", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => {
        throw new Error("stream closed");
      },
    });

    expect(await runCodexWriteback()).toBe("rejected");
  });

  it("survives a transport failure", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockRejectedValue(new Error("ECONNRESET"));

    expect(await runCodexWriteback()).toBe("request-failed");
    expect(gha.warning.mock.calls.at(-1)?.[0]).toContain("ECONNRESET");
  });

  it("never leaks the api token or the refresh chain into a log line", async () => {
    // Post-hook logs land in the job log, which is public on a public repo.
    arrangeRefreshed();
    cloud.cloudFetch.mockRejectedValue(new Error("ECONNRESET"));
    await runCodexWriteback();

    const logged = [...gha.warning.mock.calls, ...gha.info.mock.calls]
      .map((c) => String(c[0]))
      .join("\n");
    expect(logged).not.toContain("akw_test_token");
    expect(logged).not.toContain("refresh-token-v2");
  });
});
