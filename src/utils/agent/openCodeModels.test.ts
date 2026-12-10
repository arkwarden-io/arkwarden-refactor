import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync }));
const log = vi.hoisted(() => ({ info: vi.fn(), warning: vi.fn(), debug: vi.fn(), error: vi.fn() }));
vi.mock("#app/utils/cli", () => ({ log }));

/**
 * `opencode models` as the BYOK oracle. The module is memoised at module scope
 * on purpose (two consumers, one shell-out), so each case loads a FRESH copy —
 * otherwise a capture from one test would answer the next.
 *
 * What is pinned: the two-capture diff that names which models a stored Codex
 * credential unlocked; that a non-zero exit yields an EMPTY set plus a readable
 * failure reason (ANSI-stripped, or the spawn error when the child never wrote
 * stderr) — because an empty set reaching `validateAgentApiKey` without a reason
 * reads as "you have no key" when the runner is what is broken.
 */
async function fresh() {
  vi.resetModules();
  return import("#app/utils/agent/openCodeModels");
}

const ok = (stdout: string) => ({ status: 0, stdout, stderr: "", error: undefined });

beforeEach(() => {
  spawnSync.mockReset();
  log.info.mockReset();
  log.debug.mockReset();
});

describe("captureBaselineModels / captureAuthorizedModels", () => {
  it("runs `models` from an engine-owned empty directory, outside the checkout, with project config off and the engine's secrets withheld", async () => {
    const { existsSync, readdirSync } = await import("node:fs");
    vi.stubEnv("GITHUB_TOKEN", "ghs_secret");
    vi.stubEnv("GH_TOKEN", "ghs_secret2");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "oidc");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-kept");
    let cwdAtCall: string | undefined;
    let emptyAtCall = false;
    spawnSync.mockImplementation((_cmd: string, _args: string[], opts: { cwd?: string }) => {
      cwdAtCall = opts.cwd;
      emptyAtCall = !!opts.cwd && readdirSync(opts.cwd).length === 0;
      return ok("anthropic/claude-opus-5\n");
    });
    try {
      const m = await fresh();
      m.captureBaselineModels("/usr/bin/opencode");
      const opts = spawnSync.mock.calls[0]![2] as { cwd?: string; env: NodeJS.ProcessEnv };
      expect(cwdAtCall).toBeTruthy();
      expect(cwdAtCall).not.toBe(process.cwd());
      expect(emptyAtCall).toBe(true);
      expect(opts.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(opts.env.GITHUB_TOKEN).toBeUndefined();
      expect(opts.env.GH_TOKEN).toBeUndefined();
      expect(opts.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
      expect(opts.env.ANTHROPIC_API_KEY).toBe("sk-ant-kept");
      // the scratch directory is removed afterwards
      expect(existsSync(cwdAtCall!)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shells out to `<cli> models` with stderr captured, not inherited, and parses one model per line", async () => {
    const m = await fresh();
    spawnSync.mockReturnValue(ok("anthropic/claude-opus-5\n  openai/gpt-5 \n\n"));
    m.captureAuthorizedModels("/usr/bin/opencode");
    expect(spawnSync).toHaveBeenCalledWith(
      "/usr/bin/opencode",
      ["models"],
      expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }),
    );
    expect(m.getAuthorizedModels()).toEqual(new Set(["anthropic/claude-opus-5", "openai/gpt-5"]));
    expect(m.getModelsFailure()).toBeUndefined();
  });

  it("logs exactly the models the stored credential unlocked — the authorized minus baseline diff", async () => {
    const m = await fresh();
    spawnSync.mockReturnValueOnce(ok("anthropic/claude-opus-5\n"));
    m.captureBaselineModels("opencode");
    spawnSync.mockReturnValueOnce(ok("anthropic/claude-opus-5\nopenai/codex-5\nopenai/gpt-5\n"));
    m.captureAuthorizedModels("opencode");
    expect(log.info).toHaveBeenCalledWith(
      "» BYOK auth enabled 2 model(s): openai/codex-5, openai/gpt-5",
    );
  });

  it("stays silent when the credential unlocked nothing new", async () => {
    const m = await fresh();
    spawnSync.mockReturnValue(ok("anthropic/claude-opus-5\n"));
    m.captureBaselineModels("opencode");
    m.captureAuthorizedModels("opencode");
    expect(log.info).not.toHaveBeenCalled();
  });

  it("does not diff when no baseline was captured", async () => {
    const m = await fresh();
    spawnSync.mockReturnValue(ok("openai/gpt-5\n"));
    m.captureAuthorizedModels("opencode");
    expect(log.info).not.toHaveBeenCalled();
  });
});

describe("failure reasons", () => {
  it("yields an empty set and keeps opencode's stderr, ANSI-stripped, as the reason", async () => {
    const m = await fresh();
    spawnSync.mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "[91mError:[0m opencode.json: unknown key 'foo'\n",
      error: undefined,
    });
    m.captureAuthorizedModels("opencode");
    expect(m.getAuthorizedModels()).toEqual(new Set());
    expect(m.getModelsFailure()).toBe("Error: opencode.json: unknown key 'foo'");
  });

  it("falls back to the spawn error when the child died before writing stderr (timeout, ENOENT)", async () => {
    const m = await fresh();
    spawnSync.mockReturnValue({
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("spawnSync opencode ETIMEDOUT"),
    });
    m.captureAuthorizedModels("opencode");
    expect(m.getAuthorizedModels().size).toBe(0);
    expect(m.getModelsFailure()).toBe("spawnSync opencode ETIMEDOUT");
  });

  it("clears a previous failure once a later capture succeeds", async () => {
    const m = await fresh();
    spawnSync.mockReturnValueOnce({ status: 1, stdout: "", stderr: "boom", error: undefined });
    m.captureBaselineModels("opencode");
    expect(m.getModelsFailure()).toBe("boom");
    spawnSync.mockReturnValueOnce(ok("openai/gpt-5\n"));
    m.captureAuthorizedModels("opencode");
    expect(m.getModelsFailure()).toBeUndefined();
  });
});

describe("getAuthorizedModels", () => {
  it("throws before a capture — every consumer runs strictly after it, so this is a programming error", async () => {
    const m = await fresh();
    expect(() => m.getAuthorizedModels()).toThrow(/before captureAuthorizedModels/);
  });
});
