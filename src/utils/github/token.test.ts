import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getInputMock = vi.fn((_name: string): string => "");
const setSecretMock = vi.fn();
const acquireNewTokenMock = vi.fn();
const readOidcCredsMock = vi.fn<() => { requestUrl: string; requestToken: string } | undefined>();
const onExitSignalMock = vi.fn((_handler: unknown) => removeSignalHandlerMock);
const removeSignalHandlerMock = vi.fn();

const OIDC_CREDS = {
  requestUrl: "https://oidc.example/req?api-version=1",
  requestToken: "oidc-rt",
};

vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@actions/core")>()),
  getInput: (name: string) => getInputMock(name),
  setSecret: (value: string) => setSecretMock(value),
}));

vi.mock("#app/utils/github/github", () => ({
  acquireNewToken: (opts: unknown) => acquireNewTokenMock(opts),
  readOidcCreds: () => readOidcCredsMock(),
}));

const globalsState = { isGitHubActions: true };

const claimState = { redeemed: false };
vi.mock("#app/utils/cloud/runTokenClaim", () => ({
  runTokenClaimRedeemed: () => claimState.redeemed,
}));

vi.mock("#app/utils/globals", () => ({
  get isGitHubActions() {
    return globalsState.isGitHubActions;
  },
}));

vi.mock("@arkwarden/sandbox/exitHandler", () => ({
  onExitSignal: (handler: unknown) => onExitSignalMock(handler),
}));

// resolveTokens guards module-level token state with an assert, so each test
// imports a fresh module instance.
async function loadToken() {
  vi.resetModules();
  return await import("#app/utils/github/token");
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("GH_TOKEN", "");
  vi.stubEnv("GITHUB_TOKEN", "");
  vi.stubEnv("GITHUB_API_URL", "");
  // default: no stashed OIDC creds → no mid-run re-minters (matches off-CI). the
  // re-mint suites opt in via mockReturnValue(OIDC_CREDS).
  readOidcCredsMock.mockReturnValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  // clearAllMocks keeps implementations: put the job-token input back to "unset"
  getInputMock.mockImplementation(() => "");
  globalsState.isGitHubActions = true;
});

describe("getJobToken", () => {
  it("prefers the workflow token input", async () => {
    const { getJobToken } = await loadToken();
    getInputMock.mockReturnValueOnce("input-token");
    vi.stubEnv("GH_TOKEN", "gh-token");
    expect(getJobToken()).toBe("input-token");
  });

  it("falls back to GH_TOKEN when the input is empty", async () => {
    const { getJobToken } = await loadToken();
    vi.stubEnv("GH_TOKEN", "gh-token");
    vi.stubEnv("GITHUB_TOKEN", "actions-token");
    expect(getJobToken()).toBe("gh-token");
  });

  it("falls back to GITHUB_TOKEN when GH_TOKEN is unset", async () => {
    const { getJobToken } = await loadToken();
    vi.stubEnv("GITHUB_TOKEN", "actions-token");
    expect(getJobToken()).toBe("actions-token");
  });

  it("throws when no token source is available", async () => {
    const { getJobToken } = await loadToken();
    expect(() => getJobToken()).toThrow("token input is required");
  });
});

describe("resolveTokens with external GH_TOKEN", () => {
  it("uses the external token for both git and MCP and masks it", async () => {
    const token = await loadToken();
    vi.stubEnv("GH_TOKEN", "external-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(ref.gitToken).toBe("external-token");
    expect(ref.mcpToken).toBe("external-token");
    expect(setSecretMock).toHaveBeenCalledWith("external-token");
    expect(acquireNewTokenMock).not.toHaveBeenCalled();
    expect(token.getGitHubInstallationToken()).toBe("external-token");

    await ref[Symbol.asyncDispose]();
    // dispose clears the stored value but does NOT revoke the user's own token
    expect(fetchMock).not.toHaveBeenCalled();
    expect(() => token.getGitHubInstallationToken()).toThrow(/tokens not set/);
  });
});

describe("resolveTokens keeps GitHub credentials the user chose away from Cloud", () => {
  it("withholds an external GH_TOKEN from Cloud until dispose", async () => {
    const token = await loadToken();
    const { isWithheldFromCloud } = await import("#app/utils/cloud/withheldCredentials");
    vi.stubEnv("GH_TOKEN", "external-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(isWithheldFromCloud("external-token")).toBe(true);

    await ref[Symbol.asyncDispose]();
    expect(isWithheldFromCloud("external-token")).toBe(false);
  });

  it("withholds the workflow job token on the claim path until dispose", async () => {
    claimState.redeemed = true;
    const token = await loadToken();
    const { isWithheldFromCloud } = await import("#app/utils/cloud/withheldCredentials");
    getInputMock.mockImplementation(
      (name) => ({ token: "job-token", api_token: "akw_run" })[name as string] ?? "",
    );

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(isWithheldFromCloud("job-token")).toBe(true);
    // the run token is what Cloud is meant to receive
    expect(isWithheldFromCloud("akw_run")).toBe(false);

    await ref[Symbol.asyncDispose]();
    expect(isWithheldFromCloud("job-token")).toBe(false);
  });

  it("does not withhold a token minted for this run", async () => {
    claimState.redeemed = false;
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock.mockResolvedValue("ghs_minted");
    const token = await loadToken();
    const { isWithheldFromCloud } = await import("#app/utils/cloud/withheldCredentials");

    await token.resolveTokens({ push: "enabled" });
    expect(isWithheldFromCloud("ghs_minted")).toBe(false);
  });
});

// The split-job form: a separate identity job holds `id-token` and passes a run token
// in as `api_token`; this job, the one that runs the model, has none. There is nothing to
// mint an installation token with, so the run acts as the workflow's own GITHUB_TOKEN,
// but only when the workflow opted in by passing that run token.
describe("resolveTokens without an OIDC identity in the job", () => {
  function inputs(values: Record<string, string>): void {
    getInputMock.mockImplementation((name) => values[name] ?? "");
  }

  // the split-job form: the claim the identity job returned was redeemed for a run token
  beforeEach(() => {
    claimState.redeemed = true;
  });

  it("is refused for an org token in api_token, which is not a redeemed claim", async () => {
    claimState.redeemed = false;
    const token = await loadToken();
    inputs({ token: "job-token", api_token: "akw_org_token" });
    acquireNewTokenMock.mockRejectedValueOnce(new Error("missing `permissions: id-token: write`"));

    await expect(token.resolveTokens({ push: "enabled" })).rejects.toThrow("id-token: write");
    expect(setSecretMock).not.toHaveBeenCalledWith("job-token");
    expect(() => token.getGitHubInstallationToken()).toThrow(/tokens not set/);
  });

  it("is refused when the workflow did not pass a run token (fails closed, as before)", async () => {
    claimState.redeemed = false;
    const token = await loadToken();
    inputs({ token: "job-token" });
    acquireNewTokenMock.mockRejectedValueOnce(new Error("missing `permissions: id-token: write`"));

    await expect(token.resolveTokens({ push: "enabled" })).rejects.toThrow("id-token: write");
    // the job token was neither adopted nor registered as the run's credential
    expect(acquireNewTokenMock).toHaveBeenCalled();
    expect(setSecretMock).not.toHaveBeenCalledWith("job-token");
    expect(() => token.getGitHubInstallationToken()).toThrow(/tokens not set/);
  });

  it("gives no write credential to a run with push disabled", async () => {
    const token = await loadToken();
    inputs({ token: "job-token", api_token: "akw_run" });

    await expect(token.resolveTokens({ push: "disabled" })).rejects.toThrow(
      "push: disabled cannot run without id-token",
    );
    expect(acquireNewTokenMock).not.toHaveBeenCalled();
    expect(setSecretMock).not.toHaveBeenCalledWith("job-token");
    expect(() => token.getGitHubInstallationToken()).toThrow(/tokens not set/);
  });

  for (const push of ["enabled", "restricted"] as const) {
    it(`acts as the job token for git and MCP when the workflow opted in with push ${push}`, async () => {
      const token = await loadToken();
      inputs({ token: "job-token", api_token: "akw_run" });

      const ref = await token.resolveTokens({ push });
      expect(ref.gitToken).toBe("job-token");
      expect(ref.mcpToken).toBe("job-token");
      expect(setSecretMock).toHaveBeenCalledWith("job-token");
      expect(acquireNewTokenMock).not.toHaveBeenCalled();
      expect(token.getGitHubInstallationToken()).toBe("job-token");
      // nothing to re-mint with, so no refresher
      expect(token.getMcpTokenRefresh()).toBeUndefined();
      expect(ref.refreshGitToken).toBeUndefined();

      await ref[Symbol.asyncDispose]();
      // the job token is not ours to revoke
      expect(fetchMock).not.toHaveBeenCalled();
      expect(() => token.getGitHubInstallationToken()).toThrow(/tokens not set/);
    });
  }

  it("still mints installation tokens when the job has an OIDC identity", async () => {
    const token = await loadToken();
    inputs({ token: "job-token", api_token: "akw_run" });
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(ref.gitToken).toBe("git-token");
    expect(ref.mcpToken).toBe("mcp-token");
    await ref[Symbol.asyncDispose]();
  });
});

describe("resolveTokens with acquired installation tokens", () => {
  it("acquires a read-only git token when push is disabled", async () => {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "disabled" });
    expect(acquireNewTokenMock).toHaveBeenNthCalledWith(1, {
      permissions: { contents: "read" },
    });
    expect(ref.gitToken).toBe("git-token");
    expect(ref.mcpToken).toBe("mcp-token");
    await ref[Symbol.asyncDispose]();
  });

  it("acquires a write git token (with workflows) when push is enabled", async () => {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(acquireNewTokenMock).toHaveBeenNthCalledWith(1, {
      permissions: { contents: "write", workflows: "write" },
    });
    expect(acquireNewTokenMock).toHaveBeenNthCalledWith(2, {
      permissions: {
        contents: "write",
        pull_requests: "write",
        issues: "write",
        checks: "read",
        actions: "read",
        statuses: "read",
      },
    });
    expect(setSecretMock).toHaveBeenCalledWith("git-token");
    expect(setSecretMock).toHaveBeenCalledWith("mcp-token");
    expect(token.getGitHubInstallationToken()).toBe("mcp-token");
    await ref[Symbol.asyncDispose]();
  });

  it("mints the MCP token again without statuses: read when the installation refuses it", async () => {
    const token = await loadToken();
    const refused = Object.assign(new Error("permissions not granted"), {
      name: "TokenExchangeError",
      status: 422,
    });
    acquireNewTokenMock
      .mockResolvedValueOnce("git-token")
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(acquireNewTokenMock).toHaveBeenNthCalledWith(2, {
      permissions: expect.objectContaining({ statuses: "read" }),
    });
    const retried = acquireNewTokenMock.mock.calls[2]?.[0] as { permissions: object };
    expect(retried.permissions).toEqual({
      contents: "write",
      pull_requests: "write",
      issues: "write",
      checks: "read",
      actions: "read",
    });
    expect(token.getGitHubInstallationToken()).toBe("mcp-token");
    await ref[Symbol.asyncDispose]();
  });

  it.each([
    "write_permissions_not_allowed_for_event",
    "write_permissions_not_allowed_for_ref",
    "write_tokens_not_enabled",
  ])("surfaces %s instead of blaming the statuses permission", async (code) => {
    const token = await loadToken();
    const refused = Object.assign(new Error(`${code}: Cloud will not mint a write token`), {
      name: "TokenExchangeError",
      status: 403,
    });
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockRejectedValueOnce(refused);

    await expect(token.resolveTokens({ push: "enabled" })).rejects.toBe(refused);
    // no second mint without statuses: it would be refused the same way
    expect(acquireNewTokenMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a token exchange that failed for another reason", async () => {
    const token = await loadToken();
    acquireNewTokenMock
      .mockResolvedValueOnce("git-token")
      .mockRejectedValueOnce(new Error("Token exchange timed out after 30000ms"));

    await expect(token.resolveTokens({ push: "enabled" })).rejects.toThrow("timed out");
    expect(acquireNewTokenMock).toHaveBeenCalledTimes(2);
  });

  it("asks for no workflows permission when the run is steered by an outsider", async () => {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "restricted", workflows: false });
    expect(acquireNewTokenMock).toHaveBeenNthCalledWith(1, {
      permissions: { contents: "write" },
    });
    await ref[Symbol.asyncDispose]();
  });

  it("skips secret masking outside GitHub Actions", async () => {
    const token = await loadToken();
    globalsState.isGitHubActions = false;
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(setSecretMock).not.toHaveBeenCalled();
    await ref[Symbol.asyncDispose]();
  });

  it("skips masking the external token outside GitHub Actions", async () => {
    const token = await loadToken();
    globalsState.isGitHubActions = false;
    vi.stubEnv("GH_TOKEN", "external-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(setSecretMock).not.toHaveBeenCalled();
    await ref[Symbol.asyncDispose]();
  });

  it("rejects a second resolveTokens call while tokens are live", async () => {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValue("some-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    await expect(token.resolveTokens({ push: "enabled" })).rejects.toThrow(
      /tokens are already resolved/,
    );
    await ref[Symbol.asyncDispose]();
  });

  it("dispose revokes both tokens and removes the exit-signal handler", async () => {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "restricted" });
    expect(onExitSignalMock).toHaveBeenCalledTimes(1);

    await ref[Symbol.asyncDispose]();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const tokensRevoked = fetchMock.mock.calls.map(
      (call) => (call[1] as RequestInit).headers as Record<string, string>,
    );
    expect(tokensRevoked.map((h) => h.authorization).sort()).toEqual([
      "token git-token",
      "token mcp-token",
    ]);
    expect(removeSignalHandlerMock).toHaveBeenCalledTimes(1);
    expect(() => token.getGitHubInstallationToken()).toThrow(/tokens not set/);
  });

  it("concurrent dispose calls share the in-flight revocation", async () => {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    await Promise.all([ref[Symbol.asyncDispose](), ref[Symbol.asyncDispose]()]);

    // 2 revocations total, not 4 — the second dispose awaited the first
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("resolveTokens — mid-run re-minting (#891/#972)", () => {
  const GIT_WRITE_PERMS = { contents: "write", workflows: "write" } as const;
  const MCP_PERMS = {
    contents: "write",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    actions: "read",
    statuses: "read",
  } as const;

  it("exposes no re-minters without stashed OIDC creds", async () => {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(ref.refreshGitToken).toBeUndefined();
    expect(token.getMcpTokenRefresh()).toBeUndefined();
    await ref[Symbol.asyncDispose]();
  });

  it("exposes no re-minters on the external GH_TOKEN path even with OIDC creds present", async () => {
    const token = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    vi.stubEnv("GH_TOKEN", "external-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(ref.refreshGitToken).toBeUndefined();
    expect(token.getMcpTokenRefresh()).toBeUndefined();
    await ref[Symbol.asyncDispose]();
  });

  it("refreshGitToken re-mints with the git perms + stashed OIDC, masks, and revokes the stale token", async () => {
    const token = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock
      .mockResolvedValueOnce("git-token")
      .mockResolvedValueOnce("mcp-token")
      .mockResolvedValueOnce("git-token-2");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(ref.refreshGitToken).toBeDefined();

    const fresh = await ref.refreshGitToken?.("git-token");
    expect(fresh).toBe("git-token-2");
    // the re-mint carries the same git permissions plus the stashed OIDC creds so
    // it works after main.ts scrubs the ACTIONS_ID_TOKEN_REQUEST_* env vars.
    expect(acquireNewTokenMock).toHaveBeenNthCalledWith(3, {
      permissions: GIT_WRITE_PERMS,
      oidc: OIDC_CREDS,
    });
    expect(setSecretMock).toHaveBeenCalledWith("git-token-2");
    // the superseded token is revoked (fire-and-forget DELETE)
    const revoked = fetchMock.mock.calls.map(
      (c) => (c[1] as RequestInit).headers as Record<string, string>,
    );
    expect(revoked.some((h) => h.authorization === "token git-token")).toBe(true);

    await ref[Symbol.asyncDispose]();
  });

  it("exposes gitToken as a LIVE getter — reflects the token after a mid-run re-mint (#964)", async () => {
    const token = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock
      .mockResolvedValueOnce("git-token")
      .mockResolvedValueOnce("mcp-token")
      .mockResolvedValueOnce("git-token-2");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(ref.gitToken).toBe("git-token");

    await ref.refreshGitToken?.("git-token");
    // the getter must return the freshly re-minted token, not the snapshot
    // captured at resolveTokens time — push/tags/delete tools read it per call.
    expect(ref.gitToken).toBe("git-token-2");
    await ref[Symbol.asyncDispose]();
  });

  it("single-flights concurrent refreshGitToken callers on the same stale token", async () => {
    const token = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock
      .mockResolvedValueOnce("git-token")
      .mockResolvedValueOnce("mcp-token")
      .mockResolvedValueOnce("git-token-2");

    const ref = await token.resolveTokens({ push: "enabled" });
    const [a, b] = await Promise.all([
      ref.refreshGitToken?.("git-token"),
      ref.refreshGitToken?.("git-token"),
    ]);
    expect(a).toBe("git-token-2");
    expect(b).toBe("git-token-2");
    // exactly one re-mint (calls 1-2 are the initial mints) despite two callers
    expect(acquireNewTokenMock).toHaveBeenCalledTimes(3);
    await ref[Symbol.asyncDispose]();
  });

  it("returns the current git token without minting when the stale token was already superseded", async () => {
    const token = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock
      .mockResolvedValueOnce("git-token")
      .mockResolvedValueOnce("mcp-token")
      .mockResolvedValueOnce("git-token-2");

    const ref = await token.resolveTokens({ push: "enabled" });
    await ref.refreshGitToken?.("git-token"); // currentGitToken → git-token-2

    const again = await ref.refreshGitToken?.("git-token"); // stale ≠ current → no mint
    expect(again).toBe("git-token-2");
    expect(acquireNewTokenMock).toHaveBeenCalledTimes(3); // no 4th acquire
    await ref[Symbol.asyncDispose]();
  });

  it("getMcpTokenRefresh re-mints the MCP token and updates getGitHubInstallationToken", async () => {
    const token = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock
      .mockResolvedValueOnce("git-token")
      .mockResolvedValueOnce("mcp-token")
      .mockResolvedValueOnce("mcp-token-2");

    const ref = await token.resolveTokens({ push: "enabled" });
    const refresh = token.getMcpTokenRefresh();
    expect(refresh).toBeDefined();
    expect(token.getGitHubInstallationToken()).toBe("mcp-token");

    const fresh = await refresh?.("mcp-token");
    expect(fresh).toBe("mcp-token-2");
    expect(acquireNewTokenMock).toHaveBeenNthCalledWith(3, {
      permissions: MCP_PERMS,
      oidc: OIDC_CREDS,
    });
    // the in-memory MCP token (read by raw-token consumers via the getter) advances
    expect(token.getGitHubInstallationToken()).toBe("mcp-token-2");
    await ref[Symbol.asyncDispose]();
  });

  it.each(["git", "MCP"])("revokes a %s token that lands after dispose", async (kind) => {
    const { getMcpTokenRefresh, resolveTokens } = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock.mockResolvedValueOnce("git-tok").mockResolvedValueOnce("mcp-tok");
    const ref = await resolveTokens({ push: "restricted" });

    const mint = Promise.withResolvers<string>();
    acquireNewTokenMock.mockReturnValueOnce(mint.promise);
    const refresh =
      kind === "git" ? ref.refreshGitToken?.("git-tok") : getMcpTokenRefresh()?.("mcp-tok");
    const refused = expect(refresh).rejects.toThrow("tokens already disposed");
    const disposed = ref[Symbol.asyncDispose]();
    mint.resolve("late-tok");
    await Promise.all([refused, disposed]);

    const revoked = fetchMock.mock.calls.map(
      ([, init]) => new Headers((init as RequestInit).headers).get("authorization") ?? "",
    );
    expect(revoked).toHaveLength(3);
    for (const token of ["git-tok", "mcp-tok", "late-tok"]) {
      expect(revoked.some((header) => header.includes(token))).toBe(true);
    }
    expect(ref.gitToken).toBe("git-tok");
  });

  it("does not hold a finished run for a re-mint that never answers", async () => {
    vi.useFakeTimers();
    try {
      const { resolveTokens } = await loadToken();
      readOidcCredsMock.mockReturnValue(OIDC_CREDS);
      acquireNewTokenMock.mockResolvedValueOnce("git-tok").mockResolvedValueOnce("mcp-tok");
      const ref = await resolveTokens({ push: "restricted" });
      acquireNewTokenMock.mockReturnValueOnce(new Promise(() => {}));
      void ref.refreshGitToken?.("git-tok");
      let done = false;
      const disposed = ref[Symbol.asyncDispose]().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      await disposed;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose clears the MCP re-minter", async () => {
    const token = await loadToken();
    readOidcCredsMock.mockReturnValue(OIDC_CREDS);
    acquireNewTokenMock.mockResolvedValueOnce("git-token").mockResolvedValueOnce("mcp-token");

    const ref = await token.resolveTokens({ push: "enabled" });
    expect(token.getMcpTokenRefresh()).toBeDefined();
    await ref[Symbol.asyncDispose]();
    expect(token.getMcpTokenRefresh()).toBeUndefined();
  });
});

describe("revokeGitHubInstallationToken", () => {
  it("DELETEs the installation token with auth headers", async () => {
    const { revokeGitHubInstallationToken } = await loadToken();
    await revokeGitHubInstallationToken("revoke-me");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/installation/token",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ authorization: "token revoke-me" }),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("reports a non-2xx revocation as a failure, not a success", async () => {
    const { revokeGitHubInstallationToken } = await loadToken();
    const { log } = await import("#app/utils/cli");
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: "Bad credentials" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(revokeGitHubInstallationToken("revoke-me")).resolves.toBeUndefined();
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining("Failed to revoke installation token"),
    );
  });

  it("honors GITHUB_API_URL for GitHub Enterprise Server", async () => {
    const { revokeGitHubInstallationToken } = await loadToken();
    vi.stubEnv("GITHUB_API_URL", "https://ghe.example.com/api/v3");
    await revokeGitHubInstallationToken("revoke-me");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://ghe.example.com/api/v3/installation/token",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("swallows revocation failures instead of throwing", async () => {
    const { revokeGitHubInstallationToken } = await loadToken();
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    await expect(revokeGitHubInstallationToken("revoke-me")).resolves.toBeUndefined();
  });

  it("swallows non-Error revocation rejections too", async () => {
    const { revokeGitHubInstallationToken } = await loadToken();
    fetchMock.mockRejectedValueOnce("string failure");
    await expect(revokeGitHubInstallationToken("revoke-me")).resolves.toBeUndefined();
  });
});

// Every mode's code access is a decision: a new mode fails here until it gets a row.
const CONTENTS_BY_MODE: Record<string, "read" | "write"> = {
  Build: "write",
  AddressReviews: "write",
  Review: "read",
  IncrementalReview: "read",
  TerraformCodeReview: "read",
  SummarizePr: "read",
  Plan: "read",
  Fix: "write",
  ResolveConflicts: "write",
  Assess: "read",
  Remediate: "write",
  RefreshRemediation: "write",
  Refactor: "write",
  RemediateAndRefactor: "write",
  PolicyGate: "read",
  UpdateDependencies: "write",
  ModernizeDeprecated: "write",
  CostOptimization: "write",
  DriftDetect: "read",
  ComplianceAudit: "read",
  Task: "write",
};

describe("resolveTokens permissions per mode", () => {
  const api = {
    pull_requests: "write",
    issues: "write",
    checks: "read",
    actions: "read",
    statuses: "read",
  };

  async function requested(
    params: Parameters<Awaited<ReturnType<typeof loadToken>>["resolveTokens"]>[0],
  ) {
    const token = await loadToken();
    acquireNewTokenMock.mockResolvedValue("t");
    const ref = await token.resolveTokens(params);
    await ref[Symbol.asyncDispose]();
    const [git, mcp] = acquireNewTokenMock.mock.calls.map(
      (call) => (call[0] as { permissions: object }).permissions,
    );
    return { git, mcp };
  }

  const read = { git: { contents: "read" }, mcp: { contents: "read", ...api } };
  const write = {
    git: { contents: "write", workflows: "write" },
    mcp: { contents: "write", ...api },
  };

  it("has a decision for every mode", async () => {
    const { BUILTIN_MODE_NAMES } = await import("#app/modes");
    expect(Object.keys(CONTENTS_BY_MODE)).toEqual(BUILTIN_MODE_NAMES);
  });

  it.each(Object.entries(CONTENTS_BY_MODE))("%s asks for contents: %s", async (mode, level) => {
    expect(await requested({ push: "restricted", mode })).toEqual(level === "read" ? read : write);
  });

  it("keeps the write when no mode is pinned: the agent may pick one that writes", async () => {
    expect(await requested({ push: "restricted" })).toEqual(write);
  });

  it.each([undefined, "Remediate"])("asks for no write under push: disabled (%s)", async (mode) => {
    expect(await requested({ push: "disabled", mode })).toEqual(read);
  });

  it.each(["restricted", "disabled"] as const)(
    "gives @arkwarden apply the API write it commits with (push: %s)",
    async (push) => {
      const { git, mcp } = await requested({ push, mode: "TerraformCodeReview", apply: true });
      expect(git).toEqual(read.git);
      expect(mcp).toEqual(write.mcp);
    },
  );
});
