import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTHROPIC_FEDERATION_AUDIENCE,
  FEDERATION_REFRESH_MS,
  hasAnthropicFederationSession,
  refreshAnthropicFederationToken,
  startAnthropicFederation,
  stopAnthropicFederation,
} from "#app/utils/agent/anthropicFederation";
import { isByokSetupError } from "#app/utils/agent/apiKeys";

// writes pass through to the real filesystem; the wrappers let a test look at the token file at
// the moments a reader could
const fsSpy = vi.hoisted(() => ({ file: "", beforeTruncate: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    ftruncateSync: vi.fn((fd: number, length?: number) => {
      if (fsSpy.file) fsSpy.beforeTruncate.push(actual.readFileSync(fsSpy.file, "utf8"));
      actual.ftruncateSync(fd, length);
    }),
  };
});

const CREDS = {
  requestUrl: "https://actions.example/token?api-version=2.0",
  requestToken: "req-1",
};

/** the run federation is for: Claude Code on a model it sends to Anthropic */
const CLAUDE_ON_ANTHROPIC = {
  agent: "claude",
  model: "anthropic/claude-sonnet-4-5",
  managedProxy: false,
} as const;

let runnerTemp: string;
let minted = 0;
let fetchMock: ReturnType<typeof vi.fn>;

/** the GitHub token service: a distinct JWT per request, or the status given */
function stubTokenService(status = 200): void {
  fetchMock = vi.fn(async () =>
    status === 200
      ? new Response(JSON.stringify({ value: `jwt-${++minted}` }))
      : new Response("no", { status, statusText: "Forbidden" }),
  );
  vi.stubGlobal("fetch", fetchMock);
}

beforeEach(() => {
  minted = 0;
  runnerTemp = mkdtempSync(join(tmpdir(), "wif-runner-temp-"));
  vi.stubEnv("RUNNER_TEMP", runnerTemp);
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("ANTHROPIC_FEDERATION_RULE_ID", "fdrl_123");
  vi.stubEnv("ANTHROPIC_ORGANIZATION_ID", "org-456");
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
  ]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
  stubTokenService();
});

afterEach(() => {
  stopAnthropicFederation();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(runnerTemp, { recursive: true, force: true });
});

describe("startAnthropicFederation: minting", () => {
  it("writes the job's OIDC token for Anthropic into a private file and names it for Claude Code", async () => {
    await using handle = await startAnthropicFederation({
      creds: CREDS,
      route: CLAUDE_ON_ANTHROPIC,
    });

    expect(handle).toBeDefined();
    const file = handle?.tokenFile ?? "";
    expect(readFileSync(file, "utf8")).toBe("jwt-1");
    expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe(file);

    // asked for the audience Anthropic's guide names, with the job's request token
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `${CREDS.requestUrl}&audience=${encodeURIComponent(ANTHROPIC_FEDERATION_AUDIENCE)}`,
    );
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer req-1");

    // 0600 in a 0700 directory under the runner's temp dir, outside any workspace
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(dirname(dirname(file))).toBe(runnerTemp);
  });

  it("deletes the file and unsets the variable when the run ends", async () => {
    const handle = await startAnthropicFederation({ creds: CREDS, route: CLAUDE_ON_ANTHROPIC });
    const file = handle?.tokenFile ?? "";
    expect(existsSync(file)).toBe(true);

    await handle?.[Symbol.asyncDispose]();

    expect(existsSync(file)).toBe(false);
    expect(existsSync(dirname(file))).toBe(false);
    expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    expect(hasAnthropicFederationSession()).toBe(false);
  });

  it("does nothing when federation is not configured", async () => {
    vi.stubEnv("ANTHROPIC_FEDERATION_RULE_ID", "");
    vi.stubEnv("ANTHROPIC_ORGANIZATION_ID", "");
    await expect(
      startAnthropicFederation({ creds: CREDS, route: CLAUDE_ON_ANTHROPIC }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
  });

  it("does nothing when only one of the rule and the organisation is set", async () => {
    vi.stubEnv("ANTHROPIC_ORGANIZATION_ID", "");
    await expect(
      startAnthropicFederation({ creds: CREDS, route: CLAUDE_ON_ANTHROPIC }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves a token file the workflow named alone", async () => {
    vi.stubEnv("ANTHROPIC_IDENTITY_TOKEN_FILE", "/run/secrets/anthropic-token");
    await expect(
      startAnthropicFederation({ creds: CREDS, route: CLAUDE_ON_ANTHROPIC }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe("/run/secrets/anthropic-token");
  });
});

describe("startAnthropicFederation: refresh", () => {
  it("replaces the token on a timer well inside the token's five minutes", async () => {
    expect(FEDERATION_REFRESH_MS).toBeLessThanOrEqual(150_000);
    vi.useFakeTimers();
    await using handle = await startAnthropicFederation({
      creds: CREDS,
      route: CLAUDE_ON_ANTHROPIC,
    });
    const file = handle?.tokenFile ?? "";

    await vi.advanceTimersByTimeAsync(FEDERATION_REFRESH_MS);
    expect(readFileSync(file, "utf8")).toBe("jwt-2");
    await vi.advanceTimersByTimeAsync(FEDERATION_REFRESH_MS);
    expect(readFileSync(file, "utf8")).toBe("jwt-3");
  });

  it("rewrites the same file in place, so the sandbox's pinned inode still names it", async () => {
    await using handle = await startAnthropicFederation({
      creds: CREDS,
      route: CLAUDE_ON_ANTHROPIC,
    });
    const file = handle?.tokenFile ?? "";
    const before = statSync(file).ino;

    await expect(refreshAnthropicFederationToken()).resolves.toBe(true);

    expect(statSync(file).ino).toBe(before);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("jwt-2");
  });

  it("never shows a reader an empty or shorter-than-valid file while it swaps the token", async () => {
    const tokens = ["a".repeat(300), "b".repeat(40), "c".repeat(500), "d".repeat(500)];
    let n = 0;
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ value: tokens[n++] })));
    vi.stubGlobal("fetch", fetchMock);
    await using handle = await startAnthropicFederation({
      creds: CREDS,
      route: CLAUDE_ON_ANTHROPIC,
    });
    const file = handle?.tokenFile ?? "";
    fsSpy.file = file;
    fsSpy.beforeTruncate = [];
    vi.mocked(writeFileSync).mockClear();

    for (const next of tokens.slice(1)) {
      await expect(refreshAnthropicFederationToken()).resolves.toBe(true);
      expect(readFileSync(file, "utf8")).toBe(next);
    }

    // the new bytes were laid over the old ones and the file cut to length afterwards: before the cut
    // it already begins with the whole new token (and is as long as it, or the old one if longer)
    expect(fsSpy.beforeTruncate).toHaveLength(3);
    fsSpy.beforeTruncate.forEach((seen, i) => {
      const next = tokens[i + 1] ?? "";
      expect(seen.startsWith(next)).toBe(true);
      expect(seen.length).toBeGreaterThanOrEqual(next.length);
    });
    // a truncating open of the live file is the empty window itself
    expect(vi.mocked(writeFileSync).mock.calls.filter(([path]) => path === file)).toEqual([]);
    fsSpy.file = "";
  });

  it("stops refreshing once the run ends", async () => {
    vi.useFakeTimers();
    const handle = await startAnthropicFederation({ creds: CREDS, route: CLAUDE_ON_ANTHROPIC });
    await handle?.[Symbol.asyncDispose]();
    fetchMock.mockClear();

    await vi.advanceTimersByTimeAsync(FEDERATION_REFRESH_MS * 3);

    expect(fetchMock).not.toHaveBeenCalled();
    await expect(refreshAnthropicFederationToken()).resolves.toBe(false);
  });

  it("keeps the last token when a refresh fails, and recovers on the next", async () => {
    vi.useFakeTimers();
    await using handle = await startAnthropicFederation({
      creds: CREDS,
      route: CLAUDE_ON_ANTHROPIC,
    });
    const file = handle?.tokenFile ?? "";

    stubTokenService(403);
    await vi.advanceTimersByTimeAsync(FEDERATION_REFRESH_MS);
    expect(readFileSync(file, "utf8")).toBe("jwt-1");

    stubTokenService(200);
    await vi.advanceTimersByTimeAsync(FEDERATION_REFRESH_MS);
    expect(readFileSync(file, "utf8")).toBe("jwt-2");
  });

  it("shares one mint between concurrent callers", async () => {
    await using _handle = await startAnthropicFederation({
      creds: CREDS,
      route: CLAUDE_ON_ANTHROPIC,
    });
    fetchMock.mockClear();

    const [a, b] = await Promise.all([
      refreshAnthropicFederationToken(),
      refreshAnthropicFederationToken(),
    ]);

    expect([a, b]).toEqual([true, true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when no federation session is running", async () => {
    await expect(refreshAnthropicFederationToken()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("startAnthropicFederation: refusing a run that cannot be keyless", () => {
  it.each(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"])(
    "fails early when %s is also set, because it would silently win",
    async (name) => {
      vi.stubEnv(name, "sk-ant-leftover");
      const error = await startAnthropicFederation({
        creds: CREDS,
        route: CLAUDE_ON_ANTHROPIC,
      }).catch((e: Error) => e);

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(name);
      expect(message).toMatch(/ignore federation|would not be keyless/);
      // a PR comment carries it, not just the job summary
      expect(isByokSetupError(message)).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    },
  );

  it("fails early, naming the permission, when the job has no OIDC request credentials", async () => {
    const error = await startAnthropicFederation({
      creds: undefined,
      route: CLAUDE_ON_ANTHROPIC,
    }).catch((e: Error) => e);

    expect((error as Error).message).toContain("id-token: write");
    expect(isByokSetupError((error as Error).message)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hasAnthropicFederationSession()).toBe(false);
  });

  it("outside GitHub Actions says to bring a token file instead", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "");
    const error = await startAnthropicFederation({
      creds: undefined,
      route: CLAUDE_ON_ANTHROPIC,
    }).catch((e: Error) => e);
    expect((error as Error).message).toContain("ANTHROPIC_IDENTITY_TOKEN_FILE");
  });

  it.each([408, 429, 503])(
    "starts after the token service answers %i once, instead of aborting the run",
    async (status) => {
      let calls = 0;
      fetchMock = vi.fn(async () =>
        ++calls === 1
          ? new Response("later", {
              status,
              statusText: "Try again",
              headers: { "retry-after": "0" },
            })
          : new Response(JSON.stringify({ value: "jwt-after-retry" })),
      );
      vi.stubGlobal("fetch", fetchMock);

      await using handle = await startAnthropicFederation({
        creds: CREDS,
        route: CLAUDE_ON_ANTHROPIC,
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(readFileSync(handle?.tokenFile ?? "", "utf8")).toBe("jwt-after-retry");
    },
  );

  it("fails with the token service's refusal and leaves no file behind", async () => {
    stubTokenService(403);
    const error = await startAnthropicFederation({
      creds: CREDS,
      route: CLAUDE_ON_ANTHROPIC,
    }).catch((e: Error) => e);

    expect((error as Error).message).toMatch(/could not mint the job's OIDC token.*403/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // a refusal is not retried
    expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    expect(readdirSync(runnerTemp)).toEqual([]);
  });
});

describe("startAnthropicFederation: only for a run that uses Anthropic through Claude Code", () => {
  it.each([
    ["opencode", "anthropic/claude-sonnet-4-5"],
    ["opencode", undefined],
    ["claude", "openai/gpt-5"],
    ["claude", "amazon-bedrock/anthropic.claude-3"],
    ["claude", "google-vertex-anthropic/claude-x"],
  ] as const)("does not start for the %s harness on model %s", async (agent, model) => {
    const handle = await startAnthropicFederation({
      creds: CREDS,
      route: { agent, model, managedProxy: false },
    });

    expect(handle).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    expect(hasAnthropicFederationSession()).toBe(false);
  });

  it.each(["anthropic/claude-sonnet-4-5", undefined])(
    "starts for Claude Code on %s",
    async (model) => {
      await using handle = await startAnthropicFederation({
        creds: CREDS,
        route: { agent: "claude", model, managedProxy: false },
      });

      expect(handle).toBeDefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("leaves a run on the managed proxy alone: its ANTHROPIC_AUTH_TOKEN wins, so no token is minted and it is not a conflict", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "tmpx_minted_by_the_router");

    const handle = await startAnthropicFederation({
      creds: CREDS,
      route: { agent: "claude", model: "anthropic/claude-sonnet-4-5", managedProxy: true },
    });

    expect(handle).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
  });

  it("does not call a key the run will not use a conflict", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-for-another-harness");

    await expect(
      startAnthropicFederation({
        creds: CREDS,
        route: { agent: "opencode", model: "openai/gpt-5", managedProxy: false },
      }),
    ).resolves.toBeUndefined();
  });
});
