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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
// A real directory, because the hook resolves the saved path (symlinks followed) and only
// reads one that sits under RUNNER_TEMP or the engine's data dir. Reads are still faked.
const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), "iw-codex-wb-")));
const RUNNER_TEMP = join(SCRATCH, "runner-temp");
const OUTSIDE = join(SCRATCH, "outside");
mkdirSync(join(RUNNER_TEMP, "opencode"), { recursive: true });
mkdirSync(OUTSIDE);
const AUTH_PATH = join(RUNNER_TEMP, "opencode", "auth.json");
writeFileSync(AUTH_PATH, "{}");
process.env.RUNNER_TEMP = RUNNER_TEMP;
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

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

/** Run the write-back, fast-forwarding its retry back-off. */
async function settle() {
  const pending = runCodexWriteback();
  await vi.runAllTimersAsync();
  return pending;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("runCodexWriteback — the write path", () => {
  it("PUTs the rotated chain to the runtime-secret endpoint", async () => {
    arrangeRefreshed();

    expect(await settle()).toBe("persisted");

    expect(cloud.cloudFetch).toHaveBeenCalledTimes(1);
    const sent = cloud.cloudFetch.mock.calls[0]?.[0];
    expect(sent.path).toBe("/api/runtime/secret");
    expect(sent.method).toBe("PUT");
  });

  it("authenticates with the token from state, as a bearer", async () => {
    arrangeRefreshed();
    await settle();

    const sent = cloud.cloudFetch.mock.calls[0]?.[0];
    expect(sent.headers.authorization).toBe("Bearer akw_test_token");
    expect(sent.headers["content-type"]).toBe("application/json");
  });

  it("sends the NEW refresh token, converted to Codex CLI shape", async () => {
    // The conversion is the whole point: OpenCode's `{openai:{access,refresh}}`
    // is not a shape the Codex CLI can load back.
    arrangeRefreshed();
    await settle();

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
    await settle();

    expect(cloud.cloudFetch.mock.calls[0]?.[0].body).not.toContain(ORIGINAL_REFRESH);
  });

  it("reads the auth file named by state, not a guessed default", async () => {
    arrangeRefreshed();
    await settle();

    expect(fs.readFileSync).toHaveBeenCalledWith(realpathSync(AUTH_PATH), "utf8");
  });
});

describe("runCodexWriteback — a saved path that is not ours is never read", () => {
  it("refuses an auth path outside RUNNER_TEMP and the data dir, without reading or writing", async () => {
    const stray = join(OUTSIDE, "auth.json");
    writeFileSync(stray, "{}");
    gha.getState.mockReturnValue(state({ authPath: stray }));

    expect(await settle()).toBe("untrusted-path");
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
    expect(gha.warning).toHaveBeenCalledWith(expect.stringContaining("outside"));
  });

  it("refuses a symlink under RUNNER_TEMP that leads out of it", async () => {
    const stray = join(OUTSIDE, "secret.json");
    writeFileSync(stray, "{}");
    const link = join(RUNNER_TEMP, "link.json");
    symlinkSync(stray, link);
    gha.getState.mockReturnValue(state({ authPath: link }));

    expect(await settle()).toBe("untrusted-path");
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("refuses a relative path", async () => {
    gha.getState.mockReturnValue(state({ authPath: "opencode/auth.json" }));

    expect(await settle()).toBe("untrusted-path");
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });

  it("treats a missing file under RUNNER_TEMP as nothing to write back, without reading", async () => {
    gha.getState.mockReturnValue(state({ authPath: join(RUNNER_TEMP, "opencode", "gone.json") }));

    expect(await settle()).toBe("auth-file-missing");
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(gha.warning).not.toHaveBeenCalled();
  });
});

describe("runCodexWriteback — the no-op paths write nothing", () => {
  it("skips silently when the main step saved no state", async () => {
    gha.getState.mockReturnValue("");

    expect(await settle()).toBe("no-state");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
    // A run that never used Codex is the common case — it must not warn.
    expect(gha.warning).not.toHaveBeenCalled();
  });

  it("warns and stops on malformed state rather than throwing", async () => {
    gha.getState.mockReturnValue("{not json");

    expect(await settle()).toBe("malformed-state");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
    expect(gha.warning).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["apiToken", { apiToken: "" }],
    ["authPath", { authPath: "" }],
    ["originalRefresh", { originalRefresh: "" }],
  ])("refuses to proceed when state is missing %s", async (_field, over) => {
    gha.getState.mockReturnValue(state(over));

    expect(await settle()).toBe("incomplete-state");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("stops when the auth file is absent — the agent never wrote one", async () => {
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    expect(await settle()).toBe("auth-file-missing");
    expect(fs.readFileSync).toHaveBeenCalledTimes(1);
    expect(gha.warning).not.toHaveBeenCalled();
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("stops when the auth file cannot be read", async () => {
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });

    expect(await settle()).toBe("auth-file-unreadable");
    expect(cloud.cloudFetch).not.toHaveBeenCalled();
  });

  it("surfaces a permission error as a warning rather than reading it as 'not found'", async () => {
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });

    expect(await settle()).toBe("auth-file-unreadable");
    expect(gha.warning).toHaveBeenCalledWith(expect.stringContaining("cannot read"));
    expect(gha.warning).toHaveBeenCalledWith(expect.stringContaining("EACCES"));
  });

  it("does NOT write when the chain never rotated", async () => {
    // The common case for a short run: OpenCode loaded the token and never had
    // to refresh it. Writing anyway would be a pointless secret-store round trip
    // on every single run.
    gha.getState.mockReturnValue(state());
    fs.readFileSync.mockReturnValue(authFile(ORIGINAL_REFRESH));

    expect(await settle()).toBe("unchanged");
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
      expect(await settle(), content.slice(0, 40)).toBe("unchanged");
      expect(cloud.cloudFetch).not.toHaveBeenCalled();
    }
  });
});

describe("runCodexWriteback — a lost request is retried, because the rotated token is unrecoverable", () => {
  const fail = (status: number, headers: Record<string, string> = {}) => ({
    ok: false,
    status,
    headers: new Headers(headers),
    text: async () => "",
  });

  it("retries a 503 and persists once Cloud recovers", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(okResponse());

    expect(await settle()).toBe("persisted");
    expect(cloud.cloudFetch).toHaveBeenCalledTimes(2);
  });

  it("retries a 429 and a network failure", async () => {
    arrangeRefreshed();
    cloud.cloudFetch
      .mockResolvedValueOnce(fail(429))
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce(okResponse());

    expect(await settle()).toBe("persisted");
    expect(cloud.cloudFetch).toHaveBeenCalledTimes(3);
  });

  it("gives up after three attempts and reports the last failure", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockResolvedValue(fail(503));

    expect(await settle()).toBe("rejected");
    expect(cloud.cloudFetch).toHaveBeenCalledTimes(3);
  });

  it("does not retry a definitive rejection", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockResolvedValue(fail(401));

    expect(await settle()).toBe("rejected");
    expect(cloud.cloudFetch).toHaveBeenCalledTimes(1);
  });

  it("honours Retry-After before the next attempt", async () => {
    arrangeRefreshed();
    cloud.cloudFetch
      .mockResolvedValueOnce(fail(429, { "retry-after": "4" }))
      .mockResolvedValueOnce(okResponse());

    const pending = runCodexWriteback();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cloud.cloudFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(cloud.cloudFetch).toHaveBeenCalledTimes(2);
    expect(await pending).toBe("persisted");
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

    expect(await settle()).toBe("rejected");
    expect(gha.warning.mock.calls.at(-1)?.[0]).toContain("403");
  });

  it("logs a bounded slice of a rejection body", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => "x".repeat(5000),
    });

    await settle();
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

    expect(await settle()).toBe("rejected");
  });

  it("survives a transport failure", async () => {
    arrangeRefreshed();
    cloud.cloudFetch.mockRejectedValue(new Error("ECONNRESET"));

    expect(await settle()).toBe("request-failed");
    expect(gha.warning.mock.calls.at(-1)?.[0]).toContain("ECONNRESET");
  });

  it("never leaks the api token or the refresh chain into a log line", async () => {
    // Post-hook logs land in the job log, which is public on a public repo.
    arrangeRefreshed();
    cloud.cloudFetch.mockRejectedValue(new Error("ECONNRESET"));
    await settle();

    const logged = [...gha.warning.mock.calls, ...gha.info.mock.calls]
      .map((c) => String(c[0]))
      .join("\n");
    expect(logged).not.toContain("akw_test_token");
    expect(logged).not.toContain("refresh-token-v2");
  });
});
