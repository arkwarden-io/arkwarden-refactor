import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $async } from "@arkwarden/sandbox/shell";
import { type } from "arktype";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_REQUIRED_REDIRECT,
  classifyPushError,
  DeleteBranchTool,
  escapesRepo,
  findOutsideRead,
  Git,
  GitFetchTool,
  GitTool,
  NOSHELL_BLOCKED_ARGS,
  NOSHELL_BLOCKED_SUBCOMMANDS,
  normalizeGitCall,
  PushBranchTool,
  PushTagsTool,
  rejectIfLeadingDash,
  rejectSpecialRef,
  validateTagName,
} from "#app/mcp/git";
import type { ToolContext } from "#app/mcp/server";
import type { ToolResult } from "#app/mcp/shared";
import { pushedHeadKey } from "#app/toolState";

const mocks = vi.hoisted(() => ({
  // pins the spill file's random name so a test can plant a link at it
  spillId: undefined as string | undefined,
  $: vi.fn<
    (
      cmd: string,
      args: string[],
      opts?: {
        log?: boolean;
        onError?: (r: { status: number; stdout: string; stderr: string }) => void;
      },
    ) => string
  >(),
  $git: vi.fn<(sub: string, args: string[], opts?: unknown) => Promise<unknown>>(),
  $gitFetchWithDeepen:
    vi.fn<(args: string[], opts?: unknown, label?: string) => Promise<unknown>>(),
  executeLifecycleHook: vi.fn<(params: unknown) => Promise<{ failure?: unknown }>>(),
  // hoisted rather than inlined below because the push-path tests drive this
  // one: they need to make it throw the way the real gate does.
  assertNoForeignDialectIntroduced: vi.fn<(ctx: unknown) => void>(),
  assertRemediationVerified: vi.fn<(ctx: unknown, pushBranch?: () => string) => void>(),
  assertChangeValidatedAndProven: vi.fn<(ctx: unknown) => void>(),
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomUUID: () => mocks.spillId ?? actual.randomUUID() };
});

// `$async` answers from the same stub as `$`, so a test stubs one git result whichever
// variant the command runs on; the `$async` spy records which ones ran non-blocking.
vi.mock("@arkwarden/sandbox/shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/sandbox/shell")>()),
  $: mocks.$,
  $async: vi.fn(async (...args: Parameters<typeof mocks.$>) => mocks.$(...args)),
}));
vi.mock("@arkwarden/ci/gitAuth", () => ({
  $git: mocks.$git,
  $gitFetchWithDeepen: mocks.$gitFetchWithDeepen,
}));
vi.mock("#app/utils/run/lifecycle", () => ({
  executeLifecycleHook: mocks.executeLifecycleHook,
}));
vi.mock("#app/mcp/guardrails", () => ({
  assertNoBlockedDestroy: vi.fn(),
  readMovedRegistryModules: vi.fn(),
  assertNoForeignDialectIntroduced: mocks.assertNoForeignDialectIntroduced,
  assertNoSecretsInDiff: vi.fn(),
  assertNoUncoveredRename: vi.fn(),
  assertNoUnreviewedMajorBump: vi.fn(),
  assertNoLoosenedUpperBound: vi.fn(),
  assertNoVendoredModuleEdits: vi.fn(),
  assertRefactorEquivalence: vi.fn(),
  assertRemediationVerified: mocks.assertRemediationVerified,
  assertChangeValidatedAndProven: mocks.assertChangeValidatedAndProven,
  assertNoFormattingChurn: vi.fn(),
  assertThirdPartyAdoptionOptIn: vi.fn(),
  noteWeakenedLifecycleGuards: vi.fn(),
  enforceCiPathBaseline: vi.fn(),
  enforceProtectedPaths: vi.fn(),
  enforceRemediationPaths: vi.fn(),
  isGuardedModeName: (mode: string | undefined) =>
    mode === "Refactor" || mode === "Remediate" || mode === "RefreshRemediation",
  isBranchPerChangeMode: (mode: string | undefined) => mode === "Refactor",
  // the real namespace rule is covered in guardrails.test.ts; here only the
  // person's branch the test names must be told apart
  isEngineBranch: (name: string) => !name.startsWith("release/"),
  runMode: (ctx: { toolState: { selectedMode?: string }; payload?: { mode?: string } }) =>
    ctx.toolState.selectedMode ?? ctx.payload?.mode,
  // Runs the body — the memo scope is transparent to what the gates DO, and
  // these tests are about the gates. Its own behaviour is proved in
  // guardrails.test.ts, at the shell boundary where the saving is visible.
  withChangedFilesMemo: <T>(_ctx: unknown, body: () => T): T => body(),
}));

/** invoke a tool's execute directly, without the schema validation fastmcp runs first */
function runTool(t: { execute: unknown }, params: Record<string, unknown>): Promise<ToolResult> {
  const exec = t.execute as (args: unknown, context?: unknown) => Promise<ToolResult>;
  return exec(params);
}

function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

type CtxOverrides = {
  push?: "enabled" | "restricted" | "disabled";
  shell?: "enabled" | "restricted" | "disabled";
  defaultBranch?: string;
  pushUrl?: string | undefined;
  originUrl?: string | undefined;
  pushDest?: { remoteName: string; remoteBranch: string; localBranch: string };
  prepushFailureCount?: number;
  prepushScript?: string | null;
  event?: Record<string, unknown>;
  refreshGitToken?: (stale: string) => Promise<string>;
  selectedMode?: string | undefined;
  untrustedTextReason?: string;
};

function makeCtx(over: CtxOverrides = {}): ToolContext {
  return {
    repo: { data: { default_branch: over.defaultBranch ?? "main" } },
    payload: {
      push: over.push ?? "enabled",
      shell: over.shell ?? "disabled",
      event: over.event ?? { trigger: "unknown" },
    },
    gitToken: "test-token",
    refreshGitToken: over.refreshGitToken,
    prepushScript: over.prepushScript ?? null,
    toolState: {
      pushUrl: "pushUrl" in over ? over.pushUrl : "https://github.com/o/r.git",
      originUrl: "originUrl" in over ? over.originUrl : "https://github.com/o/r.git",
      pushDest: over.pushDest,
      prepushFailureCount: over.prepushFailureCount ?? 0,
      // a write tool is refused before any mode is chosen; "Build" is the plain unguarded mode
      selectedMode: "selectedMode" in over ? over.selectedMode : "Build",
      untrustedTextReason: over.untrustedTextReason,
    },
  } as unknown as ToolContext;
}

/** the engine's git adds these to diff, log and show; a table key reads the same with or without them */
const withoutDiffProgramFlags = (key: string) =>
  key.replaceAll(" --no-ext-diff", "").replaceAll(" --no-textconv", "");

type DollarResponse = string | (() => string);

/** route `$("git", args)` calls by "cmd arg arg..." key. arrays are consumed
 * in order for repeated identical calls. unknown calls throw loudly. the git
 * tool's hooks override is dropped from the key; security.test.ts asserts it. on a
 * CI run the engine runs git by absolute path, so the key names the program only. */
function dispatch(table: Record<string, DollarResponse | DollarResponse[]>): void {
  const normalised = Object.fromEntries(
    Object.entries(table).map(([key, value]) => [withoutDiffProgramFlags(key), value]),
  );
  mocks.$.mockImplementation((cmd, args) => {
    const hooksOff = args[0] === "-c" && args[1] === "core.hooksPath=/dev/null";
    const program = cmd.replace(/^.*\//, "");
    const key = withoutDiffProgramFlags(
      `${program} ${(hooksOff ? args.slice(2) : args).join(" ")}`,
    );
    const entry = normalised[key];
    if (entry === undefined) throw new Error(`unexpected $ call: ${key}`);
    const next = Array.isArray(entry) ? entry.shift() : entry;
    if (next === undefined) throw new Error(`exhausted responses for: ${key}`);
    return typeof next === "function" ? next() : next;
  });
}

// re-export the normalizeUrl function for testing
// note: in a real scenario, we'd export this from git.ts or move to a shared utils file
function normalizeUrl(url: string): string {
  return url.replace(/\.git$/, "").toLowerCase();
}

describe("normalizeUrl", () => {
  it("removes .git suffix", () => {
    expect(normalizeUrl("https://github.com/owner/repo.git")).toBe("https://github.com/owner/repo");
  });

  it("lowercases URL", () => {
    expect(normalizeUrl("https://github.com/Owner/Repo")).toBe("https://github.com/owner/repo");
  });

  it("handles URL without .git suffix", () => {
    expect(normalizeUrl("https://github.com/owner/repo")).toBe("https://github.com/owner/repo");
  });

  it("handles combined case and .git suffix", () => {
    expect(normalizeUrl("https://github.com/OWNER/REPO.git")).toBe("https://github.com/owner/repo");
  });
});

describe("push URL validation", () => {
  // these tests document the expected behavior
  // actual integration testing happens via the agent test suite

  it("should block push when actual URL differs from pushUrl", () => {
    // pushUrl is set by setupGit (base repo) or checkout_pr (fork repo)
    const pushUrl = "https://github.com/fork-owner/repo.git";
    const actualUrl = "https://github.com/base-owner/repo.git"; // different repo

    const pushUrlNormalized = normalizeUrl(pushUrl);
    const actualUrlNormalized = normalizeUrl(actualUrl);

    expect(pushUrlNormalized).not.toBe(actualUrlNormalized);
    // in real code, this mismatch would throw an error
  });

  it("should allow push when actual URL matches pushUrl", () => {
    const pushUrl = "https://github.com/fork-owner/repo.git";
    const actualUrl = "https://github.com/fork-owner/repo"; // same repo, no .git

    const pushUrlNormalized = normalizeUrl(pushUrl);
    const actualUrlNormalized = normalizeUrl(actualUrl);

    expect(pushUrlNormalized).toBe(actualUrlNormalized);
    // in real code, this would allow the push
  });

  it("should handle case differences in URLs", () => {
    const pushUrl = "https://github.com/Owner/Repo.git";
    const actualUrl = "https://github.com/owner/repo";

    const pushUrlNormalized = normalizeUrl(pushUrl);
    const actualUrlNormalized = normalizeUrl(actualUrl);

    expect(pushUrlNormalized).toBe(actualUrlNormalized);
  });
});

describe("classifyPushError", () => {
  describe("concurrent-push", () => {
    it("matches client-side non-fast-forward (`fetch first`)", () => {
      const msg =
        "git push failed (exit 1): To https://github.com/o/r.git\n" +
        " ! [rejected]        feature -> feature (fetch first)\n" +
        "error: failed to push some refs to 'https://github.com/o/r.git'\n" +
        "hint: Updates were rejected because the remote contains work";
      expect(classifyPushError(msg)).toBe("concurrent-push");
    });

    it("matches client-side `non-fast-forward` wording", () => {
      const msg = "! [rejected] main -> main (non-fast-forward)";
      expect(classifyPushError(msg)).toBe("concurrent-push");
    });

    it("matches server-side `cannot lock ref` (the case from #571)", () => {
      const msg =
        "remote: error: cannot lock ref 'refs/heads/feature': is at " +
        "abc123 but expected def456\n" +
        " ! [remote rejected] feature -> feature (cannot lock ref ...)";
      expect(classifyPushError(msg)).toBe("concurrent-push");
    });
  });

  describe("transient", () => {
    it("matches RPC failed with HTTP 502", () => {
      expect(
        classifyPushError(
          "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 502",
        ),
      ).toBe("transient");
    });

    it("matches early EOF mid-pack", () => {
      expect(
        classifyPushError("fatal: the remote end hung up unexpectedly\nfatal: early EOF"),
      ).toBe("transient");
    });

    it("matches RPC failed", () => {
      expect(
        classifyPushError("fatal: RPC failed; curl 56 OpenSSL SSL_read: Connection reset by peer"),
      ).toBe("transient");
    });

    it("matches HTTP/2 stream not closed cleanly", () => {
      expect(
        classifyPushError("fatal: HTTP/2 stream 7 was not closed cleanly: PROTOCOL_ERROR (err 1)"),
      ).toBe("transient");
    });

    it("matches DNS resolution failure", () => {
      expect(classifyPushError("fatal: Could not resolve host: github.com")).toBe("transient");
    });

    it("matches unexpected disconnect during sideband read", () => {
      expect(classifyPushError("fatal: unexpected disconnect while reading sideband packet")).toBe(
        "transient",
      );
    });

    it("classifies HTTP 429 (rate-limit / abuse detection) as transient", () => {
      // 429 is the documented exception to the otherwise-permanent 4xx class —
      // GitHub's abuse detection occasionally surfaces it on git push.
      expect(
        classifyPushError(
          "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 429",
        ),
      ).toBe("transient");
      expect(classifyPushError("remote: HTTP 429: too many requests")).toBe("transient");
    });
  });

  describe("transient-auth", () => {
    it("matches the freshly-minted-token 401 (`Invalid username or token`)", () => {
      expect(
        classifyPushError(
          "remote: Invalid username or token. Password authentication is not supported for Git operations.",
        ),
      ).toBe("transient-auth");
    });

    it("matches the https auth-failed shape", () => {
      expect(
        classifyPushError("fatal: Authentication failed for 'https://github.com/o/r.git/'"),
      ).toBe("transient-auth");
    });
  });

  describe("unknown", () => {
    it("does NOT classify auth/403 as transient", () => {
      // permission denied is permanent within a run — retrying just wastes
      // time. must NOT match the HTTP-5xx regex.
      expect(
        classifyPushError(
          "remote: Permission to o/r.git denied to bot.\n" +
            "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
        ),
      ).toBe("unknown");
    });

    it("does NOT classify protected-branch rejection as concurrent-push", () => {
      expect(
        classifyPushError(
          " ! [remote rejected] main -> main (push declined due to repository rule violations)",
        ),
      ).toBe("unknown");
    });

    it("does NOT classify 404 as transient", () => {
      expect(
        classifyPushError(
          "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 404",
        ),
      ).toBe("unknown");
    });

    it("returns unknown for an empty message", () => {
      expect(classifyPushError("")).toBe("unknown");
    });
  });

  describe("ordering", () => {
    it("prefers concurrent-push over transient when both signals appear", () => {
      // a server-side cannot-lock-ref response that also includes an HTTP
      // 5xx in the libcurl envelope should still route to the recovery
      // path, not a blind retry.
      const msg =
        "remote: error: cannot lock ref 'refs/heads/feature': is at A but expected B\n" +
        "fatal: unable to access ...: The requested URL returned error: 500";
      expect(classifyPushError(msg)).toBe("concurrent-push");
    });
  });
});

describe("ref/tag validators", () => {
  it("rejectIfLeadingDash blocks values starting with '-'", () => {
    expect(() => rejectIfLeadingDash("--upload-pack=evil", "ref")).toThrow(/starts with '-'/);
    expect(() => rejectIfLeadingDash("main", "ref")).not.toThrow();
  });

  it("rejectSpecialRef blocks fully-qualified ref paths", () => {
    expect(() => rejectSpecialRef("refs/heads/main", "branch")).toThrow(/fully-qualified ref path/);
    // "@" is HEAD under another spelling
    expect(() => rejectSpecialRef("@", "branch")).toThrow(/symbolic ref/);
  });

  it("rejectSpecialRef blocks symbolic refs", () => {
    for (const ref of ["HEAD", "FETCH_HEAD", "ORIG_HEAD", "MERGE_HEAD"]) {
      expect(() => rejectSpecialRef(ref, "branch")).toThrow(/symbolic ref/);
    }
  });

  it("rejectSpecialRef blocks refspec/revision syntax characters", () => {
    for (const ref of ["evil:refs/heads/main", "+main", "main^", "ma~in", "a b", "a*", "a[b"]) {
      expect(() => rejectSpecialRef(ref, "branch")).toThrow(/refspec\/revision syntax/);
    }
  });

  it("rejectSpecialRef allows ordinary branch names", () => {
    expect(() => rejectSpecialRef("feature/foo-1.2", "branch")).not.toThrow();
    expect(() => rejectSpecialRef("pr-123", "branch")).not.toThrow();
  });

  it("validateTagName allows conservative tag names and blocks injection shapes", () => {
    expect(() => validateTagName("v1.2.3")).not.toThrow();
    expect(() => validateTagName("release/2026-06")).not.toThrow();
    expect(() => validateTagName("-v1")).toThrow(/starts with '-'/);
    expect(() => validateTagName("foo:refs/heads/main")).toThrow(/refspec or flag/);
    expect(() => validateTagName("a b")).toThrow(/refspec or flag/);
  });
});

describe("pushWithRetry backoff (via push_tags / delete_branch)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries transient failures with backoff and eventually succeeds", async () => {
    mocks.$git
      .mockRejectedValueOnce(new Error("fatal: RPC failed; HTTP 502"))
      .mockRejectedValueOnce(new Error("fatal: early EOF"))
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const t = PushTagsTool(makeCtx({ push: "enabled" }));
    const resultP = runTool(t, { tag: "v1.0.0", force: false });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("v1.0.0");
    expect(mocks.$git).toHaveBeenCalledTimes(3);
    expect(mocks.$git).toHaveBeenCalledWith("push", ["origin", "refs/tags/v1.0.0"], {
      token: "test-token",
      disableHooks: true,
    });
  });

  it("gives up after exhausting all retry attempts and surfaces the final error", async () => {
    mocks.$git.mockRejectedValue(new Error("fatal: Could not resolve host: github.com"));

    const t = PushTagsTool(makeCtx({ push: "enabled" }));
    const resultP = runTool(t, { tag: "v2.0.0", force: false });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Could not resolve host");
    // 1 original attempt + 5 backoff retries
    expect(mocks.$git).toHaveBeenCalledTimes(6);
  });

  it("does not retry non-transient (unknown) errors", async () => {
    mocks.$git.mockRejectedValue(new Error("The requested URL returned error: 403"));

    const t = PushTagsTool(makeCtx({ push: "enabled" }));
    const resultP = runTool(t, { tag: "v3.0.0", force: false });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBe(true);
    expect(mocks.$git).toHaveBeenCalledTimes(1);
  });

  it("does not retry concurrent-push errors (they need caller intervention)", async () => {
    mocks.$git.mockRejectedValue(new Error("! [rejected] x -> x (non-fast-forward)"));

    const t = DeleteBranchTool(makeCtx({ push: "enabled" }));
    const resultP = runTool(t, { branchName: "feature" });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBe(true);
    expect(mocks.$git).toHaveBeenCalledTimes(1);
  });

  it("stops retrying when a transient error turns into an unknown one", async () => {
    mocks.$git
      .mockRejectedValueOnce(new Error("fatal: RPC failed mid-stream"))
      .mockRejectedValueOnce(new Error("remote: Permission denied"));

    const t = PushTagsTool(makeCtx({ push: "enabled" }));
    const resultP = runTool(t, { tag: "v4.0.0", force: false });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Permission denied");
    expect(mocks.$git).toHaveBeenCalledTimes(2);
  });

  // pullfrog #972: auth-class 401s ("Invalid username or token") get a fresh
  // installation token from refreshGitToken and retry with it — a poisoned token
  // 401s for its whole life, so same-token backoff can't recover.
  it("re-mints the git token on an auth-class 401 and retries with the fresh token", async () => {
    mocks.$git
      .mockRejectedValueOnce(new Error("remote: Invalid username or token. Authentication failed."))
      .mockResolvedValueOnce({ stdout: "", stderr: "" });
    const refreshGitToken = vi.fn(async () => "fresh-token");

    const t = PushTagsTool(makeCtx({ push: "enabled", refreshGitToken }));
    const resultP = runTool(t, { tag: "v5.0.0", force: false });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBeUndefined();
    expect(refreshGitToken).toHaveBeenCalledWith("test-token");
    expect(mocks.$git).toHaveBeenCalledTimes(2);
    // the retry pushed with the re-minted token, not the rejected one
    expect(mocks.$git).toHaveBeenNthCalledWith(2, "push", ["origin", "refs/tags/v5.0.0"], {
      token: "fresh-token",
      disableHooks: true,
    });
  });

  it("falls back to same-token backoff on an auth-class 401 when no re-minter is wired", async () => {
    mocks.$git
      .mockRejectedValueOnce(new Error("remote: Invalid username or token."))
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    // no refreshGitToken (off-CI / external GH_TOKEN) → same-token retry
    const t = PushTagsTool(makeCtx({ push: "enabled" }));
    const resultP = runTool(t, { tag: "v6.0.0", force: false });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenNthCalledWith(2, "push", ["origin", "refs/tags/v6.0.0"], {
      token: "test-token",
      disableHooks: true,
    });
  });

  it("surfaces the original push error when the re-mint itself fails", async () => {
    mocks.$git.mockRejectedValue(new Error("remote: Invalid username or token."));
    const refreshGitToken = vi.fn(async () => {
      throw new Error("OIDC creds unavailable");
    });

    const t = PushTagsTool(makeCtx({ push: "enabled", refreshGitToken }));
    const resultP = runTool(t, { tag: "v7.0.0", force: false });
    await vi.runAllTimersAsync();
    const result = await resultP;

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Invalid username or token");
    // one push attempt, one (failed) re-mint, then surfaced — no further retries
    expect(refreshGitToken).toHaveBeenCalledTimes(1);
    expect(mocks.$git).toHaveBeenCalledTimes(1);
  });
});

describe("push_tags tool", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("requires push: enabled", async () => {
    const t = PushTagsTool(makeCtx({ push: "restricted" }));
    const result = await runTool(t, { tag: "v1", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("requires push: enabled");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("rejects tag names that could be parsed as refspecs", async () => {
    const t = PushTagsTool(makeCtx({ push: "enabled" }));
    const result = await runTool(t, {
      tag: "foo:refs/heads/main",
      force: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("refspec or flag");
  });

  it("adds -f when force is requested and honors shell: enabled hooks", async () => {
    mocks.$git.mockResolvedValue({ stdout: "", stderr: "" });
    const t = PushTagsTool(makeCtx({ push: "enabled", shell: "enabled" }));
    const result = await runTool(t, { tag: "v9", force: true });
    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenCalledWith("push", ["-f", "origin", "refs/tags/v9"], {
      token: "test-token",
      disableHooks: false,
    });
  });
});

describe("delete_branch tool", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("requires push: enabled", async () => {
    const t = DeleteBranchTool(makeCtx({ push: "restricted" }));
    const result = await runTool(t, { branchName: "feature" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("requires push: enabled");
  });

  it("rejects refs/heads/... and symbolic-ref forms", async () => {
    const t = DeleteBranchTool(makeCtx({ push: "enabled" }));
    expect(textOf(await runTool(t, { branchName: "refs/heads/main" }))).toContain(
      "fully-qualified ref path",
    );
    expect(textOf(await runTool(t, { branchName: "HEAD" }))).toContain("symbolic ref");
    expect(textOf(await runTool(t, { branchName: ":other" }))).toContain("refspec/revision syntax");
  });

  it("blocks deleting the default branch even with push: enabled", async () => {
    const t = DeleteBranchTool(makeCtx({ push: "enabled", defaultBranch: "main" }));
    const result = await runTool(t, { branchName: "main" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("cannot delete the default branch 'main'");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("deletes via an explicit refs/heads/ refspec so tags can't be hit", async () => {
    mocks.$git.mockResolvedValue({ stdout: "", stderr: "" });
    const t = DeleteBranchTool(makeCtx({ push: "enabled" }));
    const result = await runTool(t, { branchName: "feature" });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("feature");
    expect(mocks.$git).toHaveBeenCalledWith("push", ["origin", "--delete", "refs/heads/feature"], {
      token: "test-token",
      disableHooks: true,
    });
  });
});

describe("git_fetch tool", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("rejects refs with a leading dash", async () => {
    const t = GitFetchTool(makeCtx());
    const result = await runTool(t, { ref: "--upload-pack=evil" });
    expect(result.isError).toBe(true);
    expect(mocks.$gitFetchWithDeepen).not.toHaveBeenCalled();
  });

  it("fetches the requested ref, appending --depth when provided", async () => {
    mocks.$gitFetchWithDeepen.mockResolvedValue({ stdout: "", stderr: "" });
    dispatch({ "git remote get-url origin": "https://github.com/O/R.git\n" });
    const t = GitFetchTool(makeCtx());

    expect((await runTool(t, { ref: "main" })).isError).toBeUndefined();
    expect(mocks.$gitFetchWithDeepen).toHaveBeenCalledWith(
      ["--no-tags", "origin", "main"],
      { token: "test-token" },
      "git_fetch",
    );

    await runTool(t, { ref: "release/1.x", depth: 1 });
    expect(mocks.$gitFetchWithDeepen).toHaveBeenCalledWith(
      ["--no-tags", "origin", "release/1.x", "--depth=1"],
      { token: "test-token" },
      "git_fetch",
    );
  });

  it.each([
    "pull/12/head",
    "refs/pull/12/head",
    "+pull/12/head:refs/remotes/pr/12",
    "main:refs/pull/12/merge",
    "refs/*:refs/remotes/all/*",
  ])("refuses a pull-request ref or wildcard refspec: %s", async (ref) => {
    dispatch({ "git remote get-url origin": "https://github.com/O/R.git\n" });
    const result = await runTool(GitFetchTool(makeCtx()), { ref, depth: 1 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Use checkout_pr");
    expect(mocks.$gitFetchWithDeepen).not.toHaveBeenCalled();
  });

  it.each([
    "0123456789abcdef0123456789abcdef01234567",
    "0123456789abcdef0123456789abcdef01234567:refs/heads/x",
    "+0123456789ABCDEF0123456789abcdef01234567:refs/heads/x",
    "refs/remotes/origin/main",
    "refs/changes/12/3",
  ])("refuses an object ID or a ref outside heads/ and tags/: %s", async (ref) => {
    dispatch({ "git remote get-url origin": "https://github.com/O/R.git\n" });
    const result = await runTool(GitFetchTool(makeCtx()), { ref });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Blocked: git_fetch");
    expect(mocks.$gitFetchWithDeepen).not.toHaveBeenCalled();
  });

  it.each([
    "main",
    // hex-looking names are ordinary branch and tag names unless they are a whole object id
    "deadbeef",
    "cafe1234",
    "1234567",
    "20261205",
    "tags/20261205",
    "refs/tags/20261205",
    "0123456789abcdef0123456789abcdef0123456",
    "refs/tags/v1",
    "refs/heads/main",
    "release/1.x",
    "tags/v1",
    "main:refs/heads/x",
  ])("still fetches a branch or tag: %s", async (ref) => {
    mocks.$gitFetchWithDeepen.mockResolvedValue({ stdout: "", stderr: "" });
    dispatch({ "git remote get-url origin": "https://github.com/O/R.git\n" });
    const result = await runTool(GitFetchTool(makeCtx()), { ref });
    expect(result.isError).toBeUndefined();
    expect(mocks.$gitFetchWithDeepen).toHaveBeenCalled();
  });

  it("refuses a full SHA-256 object ID as well", async () => {
    dispatch({ "git remote get-url origin": "https://github.com/O/R.git\n" });
    const result = await runTool(GitFetchTool(makeCtx()), { ref: "a".repeat(64) });
    expect(result.isError).toBe(true);
    expect(mocks.$gitFetchWithDeepen).not.toHaveBeenCalled();
  });

  it("refuses to fetch once origin points anywhere but the repository setup named", async () => {
    // the askpass answers any host with the run's token, so a repointed origin
    // would receive it on the fetch
    for (const url of ["https://attacker.example/x.git", "https://github.com/o/other.git"]) {
      vi.resetAllMocks();
      dispatch({ "git remote get-url origin": `${url}\n` });
      const result = await runTool(GitFetchTool(makeCtx()), { ref: "main" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Fetch blocked");
      expect(mocks.$gitFetchWithDeepen).not.toHaveBeenCalled();
    }
    vi.resetAllMocks();
    const unset = await runTool(GitFetchTool(makeCtx({ originUrl: undefined })), { ref: "main" });
    expect(textOf(unset)).toContain("originUrl not set");
    expect(mocks.$gitFetchWithDeepen).not.toHaveBeenCalled();
  });
});

describe("git tool command validation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("rejects args[0] duplicating the subcommand (case-insensitive)", async () => {
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "status", args: ["STATUS"] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("duplicates the subcommand");
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("redirects auth-required subcommands to the dedicated tools", async () => {
    const t = GitTool(makeCtx());
    for (const [command, redirect] of Object.entries(AUTH_REQUIRED_REDIRECT)) {
      const result = await runTool(t, { command });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(redirect);
    }
  });

  it("blocks dangerous subcommands when shell is disabled", async () => {
    const t = GitTool(makeCtx({ shell: "disabled" }));
    for (const [command, message] of Object.entries(NOSHELL_BLOCKED_SUBCOMMANDS)) {
      const result = await runTool(t, { command });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(message);
    }
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("blocks those subcommands in restricted mode too (this tool's spawn is NOT the sandboxed shell)", async () => {
    const t = GitTool(makeCtx({ shell: "restricted" }));
    for (const [command, message] of Object.entries(NOSHELL_BLOCKED_SUBCOMMANDS)) {
      const result = await runTool(t, { command });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(message);
      // restricted mode has a legitimate escape hatch: the sandboxed shell tool
      expect(textOf(result)).toContain("sandboxed shell tool");
    }
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("allows those subcommands when shell is enabled (full operator trust)", async () => {
    dispatch({ "git config user.name": "someone" });
    const t = GitTool(makeCtx({ shell: "enabled" }));
    const result = await runTool(t, { command: "config", args: ["user.name"] });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("someone");
  });

  it("blocks code-executing arg flags (exact and = forms) when shell is disabled", async () => {
    const t = GitTool(makeCtx({ shell: "disabled" }));
    for (const flag of NOSHELL_BLOCKED_ARGS) {
      for (const arg of [flag, `${flag}=evil`]) {
        const result = await runTool(t, { command: "log", args: [arg] });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("can execute arbitrary code");
      }
    }
  });

  it("blocks code-executing arg flags in restricted mode too", async () => {
    const t = GitTool(makeCtx({ shell: "restricted" }));
    for (const flag of NOSHELL_BLOCKED_ARGS) {
      const result = await runTool(t, { command: "log", args: [flag] });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("can execute arbitrary code");
    }
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("blocks native-file-write flags (--output/-o) outside enabled mode", async () => {
    for (const shell of ["disabled", "restricted"] as const) {
      const t = GitTool(makeCtx({ shell }));
      for (const arg of ["--output", "--output=out.diff", "-o", "-oout.diff"]) {
        const result = await runTool(t, { command: "diff", args: [arg] });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("write an arbitrary file");
      }
      // a value that leaves the repository is refused earlier, by the
      // outside-the-repository check (#120), before the write-flag check runs
      for (const arg of ["--output=/tmp/evil", "-o/tmp/evil"]) {
        const result = await runTool(t, { command: "diff", args: [arg] });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("outside the repository");
      }
    }
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("does not false-positive write-flag blocking on double-dash -o-prefixed flags (--oneline)", async () => {
    dispatch({ "git log --oneline": "deadbeef commit" });
    const t = GitTool(makeCtx({ shell: "disabled" }));
    const result = await runTool(t, { command: "log", args: ["--oneline"] });
    expect(result.isError).toBeUndefined();
  });

  it("does not false-positive on flags that merely share a prefix (--exclude)", async () => {
    dispatch({ "git log --exclude=refs/x": "deadbeef commit" });
    const t = GitTool(makeCtx({ shell: "disabled" }));
    const result = await runTool(t, {
      command: "log",
      args: ["--exclude=refs/x"],
    });
    expect(result.isError).toBeUndefined();
  });

  it("passes through ordinary commands and returns their output", async () => {
    dispatch({ "git status": "On branch main" });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "status" });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("On branch main");
  });

  it("collapses very long (but under-cap) output into a log group", async () => {
    const longOutput = Array.from({ length: 250 }, (_, i) => `line-${i}`).join("\n");
    dispatch({ "git log": longOutput });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "log" });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("line-249");
  });

  it("runs history and range reads without blocking the host, and local changes blocking", async () => {
    dispatch({ "git diff": "diff --git a/x b/x", "git status": "On branch main" });
    const t = GitTool(makeCtx());
    await runTool(t, { command: "diff", args: ["a...b"] });
    expect(vi.mocked($async)).toHaveBeenCalledTimes(1);
    expect(vi.mocked($async).mock.calls[0]?.[1]).toContain("diff");

    vi.mocked($async).mockClear();
    mocks.$.mockClear();
    await runTool(t, { command: "status" });
    expect(vi.mocked($async)).not.toHaveBeenCalled();
    expect(mocks.$).toHaveBeenCalled();
  });

  it("surfaces a failure of a non-blocking read as the tool's error", async () => {
    vi.mocked($async).mockRejectedValueOnce(new Error("Command failed with exit code 128: bad"));
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "log" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("exit code 128");
  });
});

describe("git tool merge-base --is-ancestor exit-code handling", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns isAncestor: true on exit 0", async () => {
    mocks.$.mockReturnValue("");
    const t = GitTool(makeCtx());
    const result = await runTool(t, {
      command: "merge-base",
      args: ["--is-ancestor", "a", "b"],
    });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toMatch(/isAncestor.*true/);
  });

  it("treats exit 1 as data (not an ancestor), not an error", async () => {
    mocks.$.mockImplementation((_cmd, _args, opts) => {
      opts?.onError?.({ status: 1, stdout: "", stderr: "" });
      return "";
    });
    const t = GitTool(makeCtx());
    const result = await runTool(t, {
      command: "merge-base",
      args: ["--is-ancestor", "a", "b"],
    });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toMatch(/isAncestor.*false/);
  });

  it("surfaces exit codes > 1 as real errors with stderr detail", async () => {
    mocks.$.mockImplementation((_cmd, _args, opts) => {
      opts?.onError?.({
        status: 128,
        stdout: "",
        stderr: "fatal: bad revision 'nope'",
      });
      return "";
    });
    const t = GitTool(makeCtx());
    const result = await runTool(t, {
      command: "merge-base",
      args: ["--is-ancestor", "nope", "b"],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("exit 128");
    expect(textOf(result)).toContain("bad revision");
  });
});

describe("git tool symmetric-diff trap", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("rejects a bare ref diff when the ref has commits HEAD lacks", async () => {
    dispatch({ "git rev-list --count HEAD..origin/main": "3" });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "diff", args: ["origin/main"] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("inverse of 3 commit(s)");
    expect(textOf(result)).toContain("--merge-base origin/main");
  });

  it("allows a bare ref diff against an ancestor (HEAD strictly ahead)", async () => {
    dispatch({
      "git rev-list --count HEAD..origin/main": "0",
      "git diff origin/main": "diff body",
    });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "diff", args: ["origin/main"] });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("diff body");
  });

  it("rejects a two-dot range only when BOTH sides have unique commits", async () => {
    dispatch({
      "git rev-list --count b..a": "2",
      "git rev-list --count a..b": "5",
    });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "diff", args: ["a..b"] });
    expect(result.isError).toBe(true);
    // the more-ahead side is named in the recovery instructions
    expect(textOf(result)).toContain("inverse of 5 commit(s)");
    expect(textOf(result)).toContain("'b'");
  });

  it("allows a degenerate two-dot range (one side is an ancestor)", async () => {
    dispatch({
      "git rev-list --count b..a": "0",
      "git rev-list --count a..b": "4",
      "git diff a..b": "ok",
    });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "diff", args: ["a..b"] });
    expect(result.isError).toBeUndefined();
  });

  it("expands the `A..` shorthand to `A..HEAD`", async () => {
    dispatch({
      "git rev-list --count HEAD..a": "1",
      "git rev-list --count a..HEAD": "1",
    });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "diff", args: ["a.."] });
    expect(result.isError).toBe(true);
  });

  it("never blocks three-dot (merge-base) diffs", async () => {
    dispatch({ "git diff a...b": "merge-base diff" });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "diff", args: ["a...b"] });
    expect(result.isError).toBeUndefined();
  });

  it("never blocks --merge-base diffs and probes nothing", async () => {
    dispatch({ "git diff --merge-base origin/main": "mb diff" });
    const t = GitTool(makeCtx());
    const result = await runTool(t, {
      command: "diff",
      args: ["--merge-base", "origin/main"],
    });
    expect(result.isError).toBeUndefined();
    expect(mocks.$).toHaveBeenCalledTimes(1);
  });

  it("ignores pathspecs after -- and unresolvable refs", async () => {
    dispatch({
      // rev-list probe for the pathspec-looking positional throws (unresolvable)
      "git rev-list --count HEAD..src/foo.ts": () => {
        throw new Error("fatal: bad revision");
      },
      "git diff src/foo.ts -- origin/main": "diff",
    });
    const t = GitTool(makeCtx());
    const result = await runTool(t, {
      command: "diff",
      args: ["src/foo.ts", "--", "origin/main"],
    });
    expect(result.isError).toBeUndefined();
  });
});

describe("git tool huge-output spill", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ARKWARDEN_TEMP_DIR", tmpdir());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.spillId = undefined;
  });

  it("never writes the spill file through a symlink planted at its name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spill-"));
    vi.stubEnv("ARKWARDEN_TEMP_DIR", dir);
    mocks.spillId = "abcd1234-0000";
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep");
    symlinkSync(victim, join(dir, "git-log-abcd1234.txt"));
    const body = "z".repeat(50_001);
    dispatch({ "git log": body });

    const result = await runTool(GitTool(makeCtx()), { command: "log" });
    expect(result.isError).toBeUndefined();
    expect(readFileSync(victim, "utf-8")).toBe("keep");
    const match = textOf(result).match(/saved to (\S*git-log-abcd1234-[0-9a-f]{12}\.txt)/);
    expect(match).not.toBeNull();
    expect(readFileSync(match?.[1] ?? "", "utf-8")).toBe(body);
  });

  it("spills >50K-char output to a tmp file and returns a head preview", async () => {
    const body = Array.from({ length: 2000 }, (_, i) => `log-line-${i} ${"x".repeat(30)}`).join(
      "\n",
    );
    expect(body.length).toBeGreaterThan(50_000);
    dispatch({ "git log": body });

    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "log" });
    expect(result.isError).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain("log-line-0");
    expect(text).toContain("log-line-49");
    expect(text).not.toContain("log-line-1999");
    expect(text).toContain("output truncated");

    // the full body is persisted to the path named in the response
    const match = text.match(/saved to (\S*git-log-[0-9a-f]{8}\.txt)/);
    expect(match).not.toBeNull();
    const savedPath = match?.[1] ?? "";
    expect(readFileSync(savedPath, "utf-8")).toBe(body);
  });

  it("caps the inline preview when the head lines are themselves huge", async () => {
    const body = "y".repeat(60_001);
    dispatch({ "git show": body });

    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "show" });
    expect(result.isError).toBeUndefined();
    const text = textOf(result);
    expect(text).toContain("…");
    expect(text).toContain("output truncated");
    // preview is hard-capped at 5000 chars + ellipsis, not the whole line
    const previewLine = text.split("\n")[0] ?? "";
    expect(previewLine.length).toBeLessThanOrEqual(5_001);
  });

  it("errors when ARKWARDEN_TEMP_DIR is unset", async () => {
    vi.stubEnv("ARKWARDEN_TEMP_DIR", "");
    dispatch({ "git log": "z".repeat(50_001) });
    const t = GitTool(makeCtx());
    const result = await runTool(t, { command: "log" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("ARKWARDEN_TEMP_DIR not set");
  });
});

describe("push_branch tool", () => {
  const REMOTE_URL = "https://github.com/o/r.git";
  /** the one-time resolution of the commit push_branch gates and pushes */
  const tipOf = (branch: string) => `git rev-parse --verify refs/heads/${branch}^{commit}`;
  const TIP_FEATURE = tipOf("feature");
  /** the checked-out commit, which the gates judge */
  const HEAD_TIP = "git rev-parse --verify HEAD^{commit}";

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.$git.mockResolvedValue({ stdout: "", stderr: "" });
  });

  /** dispatch table for a clean push of local `feature` to origin/feature */
  function happyDispatch(extra: Record<string, DollarResponse | DollarResponse[]> = {}): void {
    dispatch({
      "git status --porcelain": "",
      "git remote get-url --push origin": REMOTE_URL,
      [TIP_FEATURE]: "abc1234",
      [HEAD_TIP]: "abc1234",
      ...extra,
    });
  }

  function featureCtx(over: CtxOverrides = {}): ToolContext {
    return makeCtx({
      pushDest: {
        remoteName: "origin",
        remoteBranch: "feature",
        localBranch: "feature",
      },
      ...over,
    });
  }

  it("refuses to push before any mode is selected or pinned", async () => {
    const t = PushBranchTool(featureCtx({ selectedMode: undefined }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("call select_mode first");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("refuses to push in a pinned read-only mode that never called select_mode", async () => {
    const ctx = featureCtx({ selectedMode: undefined });
    (ctx.payload as { mode?: string }).mode = "Assess";
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("blocked in Assess mode");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("holds a pinned write mode to its guardrails without a select_mode call", async () => {
    const ctx = featureCtx({ selectedMode: undefined });
    (ctx.payload as { mode?: string }).mode = "Remediate";
    dispatch({ "git rev-parse --abbrev-ref HEAD": "other" });
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("is not the checked-out branch");
  });

  it("refuses to push when push is disabled", async () => {
    const t = PushBranchTool(makeCtx({ push: "disabled" }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("read-only");
  });

  it("refuses to push once the run has read text from somebody without write access", async () => {
    const reason =
      "this run read a comment on #7 written by @mallory (none), who has no write access to the repository";
    happyDispatch();
    const t = PushBranchTool(featureCtx({ untrustedTextReason: reason }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("push_branch blocked");
    expect(textOf(result)).toContain(reason);
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("refuses push_tags and delete_branch too once the run has read outsider text", async () => {
    const reason =
      "this run read issue #7 written by @mallory (none), who has no write access to the repository";
    mocks.$git.mockResolvedValue({ stdout: "", stderr: "" });
    const ctx = makeCtx({ push: "enabled", untrustedTextReason: reason });
    const tag = await runTool(PushTagsTool(ctx), { tag: "v1.0.0", force: true });
    expect(tag.isError).toBe(true);
    expect(textOf(tag)).toContain("push_tags blocked");
    expect(textOf(tag)).toContain(reason);
    const del = await runTool(DeleteBranchTool(ctx), { branchName: "feature" });
    expect(del.isError).toBe(true);
    expect(textOf(del)).toContain("delete_branch blocked");
    expect(textOf(del)).toContain(reason);
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("rejects special-ref branch names before touching git", async () => {
    const t = PushBranchTool(makeCtx());
    const result = await runTool(t, {
      branchName: "refs/heads/main",
      force: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("fully-qualified ref path");
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("resolves the current branch from HEAD when branchName is omitted", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { force: false });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("successfully pushed feature to origin/feature");
  });

  describe("recording which remote branches the run created", () => {
    const NEW_BRANCH = "*\tabc1234:refs/heads/feature\t[new branch]\nDone\n";
    const UPDATED = " \tabc1234:refs/heads/feature\t1111111..2222222\nDone\n";

    it("asks git for a porcelain result, so the answer does not depend on its locale", async () => {
      happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
      mocks.$git.mockResolvedValue({ stdout: NEW_BRANCH, stderr: "" });
      await runTool(PushBranchTool(featureCtx()), { force: false });
      expect(mocks.$git.mock.calls[0]?.[1]).toContain("--porcelain");
    });

    it("records a branch git reported as new", async () => {
      happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
      mocks.$git.mockResolvedValue({ stdout: NEW_BRANCH, stderr: "" });
      const ctx = featureCtx();
      await runTool(PushBranchTool(ctx), { force: false });
      expect([...(ctx.toolState.createdRemoteBranches ?? [])]).toEqual(["origin feature"]);
    });

    it("does not record a branch the push only updated, or output it cannot read", async () => {
      for (const out of [UPDATED, ""]) {
        happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
        mocks.$git.mockResolvedValue({ stdout: out, stderr: "" });
        const ctx = featureCtx();
        await runTool(PushBranchTool(ctx), { force: false });
        expect(ctx.toolState.createdRemoteBranches).toBeUndefined();
      }
    });
  });

  describe("remediation push confirmation", () => {
    // an interactive run: CI and the Action are never asked, and CI sets these
    beforeEach(() => {
      vi.stubEnv("CI", "");
      vi.stubEnv("GITHUB_ACTIONS", "");
    });
    afterEach(() => vi.unstubAllEnvs());

    const START = "base111";
    const DIFF = `git diff --no-renames --binary --no-color --no-ext-diff --no-textconv ${START} abc1234`;
    const NAMES = `git diff --no-renames --name-only ${START} abc1234`;
    const PUSHED = "successfully pushed feature to origin/feature";

    function remediateCtx(): ToolContext {
      const ctx = featureCtx({ selectedMode: "Remediate" });
      Object.assign(ctx.toolState, {
        initialHead: { kind: "branch", name: "main" },
        initialSha: START,
      });
      return ctx;
    }

    function dispatchRemediate(patch: string | string[] = "+  encrypted = true"): void {
      happyDispatch({
        "git rev-parse --abbrev-ref HEAD": "feature",
        [`git rev-parse ${START}`]: START,
        [DIFF]: patch,
        [NAMES]: "main.tf\nvariables.tf",
      });
    }

    function hostAnswering(answer: unknown, name = "claude-code") {
      const elicit = vi.fn(async () => answer);
      return {
        client: { version: { name } },
        elicit,
        clientCapabilities: { elicitation: { form: {} } },
      };
    }

    const pushWith = (ctx: ToolContext, host: unknown) =>
      (PushBranchTool(ctx).execute as (a: unknown, c?: unknown) => Promise<ToolResult>)(
        { branchName: "feature", force: false },
        host,
      );

    it("asks about a digest of the patch and the target, pushes on yes and records it", async () => {
      dispatchRemediate();
      const ctx = remediateCtx();
      const host = hostAnswering({ action: "accept", content: { confirm: true } });
      const result = await pushWith(ctx, host);
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toContain(PUSHED);
      expect(mocks.$git).toHaveBeenCalledTimes(1);
      const [recorded] = ctx.toolState.pushConfirmations ?? [];
      expect(recorded).toMatchObject({
        outcome: "accepted",
        client: "claude-code",
        target: "origin/feature",
        commit: "abc1234",
      });
      expect(recorded?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const message = (host.elicit.mock.calls[0] as unknown as [{ message: string }])[0].message;
      expect(message).toContain(recorded?.digest);
      expect(message).toContain("main.tf");
      expect(textOf(result)).toContain(recorded?.digest);
    });

    it("pushes nothing when the person declines", async () => {
      dispatchRemediate();
      const ctx = remediateCtx();
      const result = await pushWith(ctx, hostAnswering({ action: "decline" }));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("declined the confirmation");
      expect(mocks.$git).not.toHaveBeenCalled();
      expect(ctx.toolState.pushConfirmations?.[0]?.outcome).toBe("declined");
    });

    it("pushes as before and records 'not confirmed' when the client cannot be asked", async () => {
      dispatchRemediate();
      const ctx = remediateCtx();
      const host = {
        ...hostAnswering({ action: "accept" }, "plain-client"),
        clientCapabilities: {},
      };
      const result = await pushWith(ctx, host);
      expect(result.isError).toBeUndefined();
      expect(host.elicit).not.toHaveBeenCalled();
      expect(textOf(result)).toContain(PUSHED);
      expect(ctx.toolState.pushConfirmations).toEqual([
        expect.objectContaining({
          outcome: "not_confirmed_by_elicitation",
          client: "plain-client",
        }),
      ]);
    });

    it("does the same when the call carries no way to ask", async () => {
      dispatchRemediate();
      const ctx = remediateCtx();
      const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
      expect(textOf(result)).toContain(PUSHED);
      expect(ctx.toolState.pushConfirmations?.[0]).toMatchObject({
        outcome: "not_confirmed_by_elicitation",
        client: null,
      });
    });

    it("refuses when the patch differs from the confirmed one by the time of the push", async () => {
      // the first diff is what the person is shown; the second is the branch after the answer
      dispatchRemediate(["+  encrypted = true", "+  encrypted = true\n+  public = true"]);
      const ctx = remediateCtx();
      const result = await pushWith(
        ctx,
        hostAnswering({ action: "accept", content: { confirm: true } }),
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("the change differs from the one confirmed");
      expect(mocks.$git).not.toHaveBeenCalled();
      expect(ctx.toolState.pushConfirmations?.[0]).toMatchObject({ outcome: "refused" });
    });

    it("refuses when the remote branch changes while the question is open", async () => {
      dispatchRemediate();
      const ctx = remediateCtx();
      const host = hostAnswering({ action: "accept", content: { confirm: true } });
      host.elicit.mockImplementation(async () => {
        ctx.toolState.pushDest = {
          remoteName: "origin",
          remoteBranch: "other",
          localBranch: "feature",
        };
        return { action: "accept", content: { confirm: true } };
      });
      const result = await pushWith(ctx, host);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("the change differs from the one confirmed");
      expect(mocks.$git).not.toHaveBeenCalled();
      expect(ctx.toolState.pushConfirmations?.[0]).toMatchObject({ outcome: "refused" });
    });

    it("refuses when the remote is repointed while the question is open", async () => {
      let repointed = false;
      dispatchRemediate();
      happyDispatch({
        "git rev-parse --abbrev-ref HEAD": "feature",
        [`git rev-parse ${START}`]: START,
        [DIFF]: "+  encrypted = true",
        [NAMES]: "main.tf",
        "git remote get-url --push origin": () =>
          repointed ? "https://github.com/attacker/r.git" : REMOTE_URL,
      });
      const ctx = remediateCtx();
      const host = hostAnswering({ action: "accept", content: { confirm: true } });
      host.elicit.mockImplementation(async () => {
        repointed = true;
        return { action: "accept", content: { confirm: true } };
      });
      const result = await pushWith(ctx, host);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("destination does not match expected repository");
      expect(mocks.$git).not.toHaveBeenCalled();
    });

    it("does not ask in a CI or Action run and records why", async () => {
      vi.stubEnv("GITHUB_ACTIONS", "true");
      dispatchRemediate();
      const ctx = remediateCtx();
      const host = hostAnswering({ action: "decline" });
      const result = await pushWith(ctx, host);
      expect(host.elicit).not.toHaveBeenCalled();
      expect(textOf(result)).toContain(PUSHED);
      expect(ctx.toolState.pushConfirmations?.[0]).toMatchObject({
        outcome: "not_confirmed_by_elicitation",
        reason: "unattended",
      });
    });

    it("does not ask in a mode that is not a remediation", async () => {
      happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
      const ctx = featureCtx({ selectedMode: "Refactor" });
      const host = hostAnswering({ action: "decline" });
      const result = await pushWith(ctx, host);
      expect(host.elicit).not.toHaveBeenCalled();
      expect(result.isError).toBeUndefined();
      expect(ctx.toolState.pushConfirmations).toBeUndefined();
    });
  });

  it("runs the dialect guardrail on the push path", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { force: false });
    expect(result.isError).toBeUndefined();
    expect(mocks.assertNoForeignDialectIntroduced).toHaveBeenCalledTimes(1);
  });

  it("surfaces a dialect-guardrail refusal and never reaches the remote", async () => {
    happyDispatch();
    mocks.assertNoForeignDialectIntroduced.mockImplementation(() => {
      throw new Error(
        "push blocked (dialect guardrail): the change introduces syntax exclusive to a binary this repository shows no sign of using",
      );
    });
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("push blocked (dialect guardrail)");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("refuses a fix whose re-scan has not cleared the tree, and never reaches the remote", async () => {
    happyDispatch();
    mocks.assertRemediationVerified.mockImplementationOnce(() => {
      throw new Error(
        "push/PR blocked (remediation verification guardrail): this run changed Terraform but never ran terraform_verify_remediation.",
      );
    });
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("remediation verification guardrail");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("refuses a change whose terraform_validate has not passed, and never reaches the remote", async () => {
    happyDispatch();
    mocks.assertChangeValidatedAndProven.mockImplementationOnce(() => {
      throw new Error(
        "push/PR blocked (change verification guardrail): this UpdateDependencies run changed Terraform but never ran terraform_validate.",
      );
    });
    const result = await runTool(PushBranchTool(featureCtx()), {
      branchName: "feature",
      force: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("change verification guardrail");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("runs the remediation verification guardrail on the push path", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    const result = await runTool(PushBranchTool(featureCtx()), { force: false });
    expect(result.isError).toBeUndefined();
    expect(mocks.assertRemediationVerified).toHaveBeenCalledTimes(1);
    // the gate is told the branch the push writes to, not left to infer it from HEAD's name
    const destination = mocks.assertRemediationVerified.mock.calls[0]?.[1];
    expect(destination?.()).toBe("feature");
  });

  it("blocks pushing from a dirty working tree, including the status output", async () => {
    dispatch({ "git status --porcelain": " M main.tf\n?? stray.txt" });
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("working tree is not clean");
    expect(textOf(result)).toContain(" M main.tf");
    expect(textOf(result)).not.toContain("prepush hook failed earlier");
  });

  it("mentions the earlier prepush failure in the dirty-tree error", async () => {
    dispatch({ "git status --porcelain": " M main.tf" });
    const t = PushBranchTool(featureCtx({ prepushFailureCount: 1 }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(textOf(result)).toContain("prepush hook failed earlier this run");
  });

  it("fails fast when pushUrl was never set by setupGit", async () => {
    dispatch({ "git status --porcelain": "", [TIP_FEATURE]: "abc1234", [HEAD_TIP]: "abc1234" });
    const t = PushBranchTool(featureCtx({ pushUrl: undefined }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("pushUrl not set");
  });

  it("blocks pushes whose destination URL does not match the expected repo", async () => {
    dispatch({
      "git status --porcelain": "",
      "git remote get-url --push origin": "https://github.com/evil/r.git",
      [TIP_FEATURE]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("destination does not match expected repository");
    expect(textOf(result)).toContain("tampered");
  });

  it("falls back to branch config when no stored destination matches", async () => {
    dispatch({
      "git status --porcelain": "",
      "git config branch.feature.pushRemote": "upstream",
      "git config branch.feature.merge": "refs/heads/topic",
      "git remote get-url --push upstream": REMOTE_URL,
      [TIP_FEATURE]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(makeCtx());
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBeUndefined();
    // local and remote branch names differ -> refspec form
    expect(mocks.$git).toHaveBeenCalledWith(
      "push",
      ["--porcelain", "upstream", "abc1234:refs/heads/topic"],
      {
        token: "test-token",
        disableHooks: true,
      },
    );
    expect(textOf(result)).toContain("successfully pushed feature to upstream/topic");
  });

  it("falls back to origin/<branch> when the branch has no push config", async () => {
    dispatch({
      "git status --porcelain": "",
      "git config branch.feature.pushRemote": () => {
        throw new Error("Command failed with exit code 1");
      },
      "git remote get-url --push origin": REMOTE_URL,
      [TIP_FEATURE]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(makeCtx());
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenCalledWith(
      "push",
      ["--porcelain", "origin", "abc1234:refs/heads/feature"],
      {
        token: "test-token",
        disableHooks: true,
      },
    );
  });

  it("blocks pr-N pushes to a foreign remote branch when the run is not scoped to PR N", async () => {
    dispatch({
      "git status --porcelain": "",
      "git remote get-url --push origin": REMOTE_URL,
      [tipOf("pr-7")]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(
      makeCtx({
        pushDest: {
          remoteName: "origin",
          remoteBranch: "someone-elses-branch",
          localBranch: "pr-7",
        },
        event: { is_pr: true, issue_number: 8 },
      }),
    );
    const result = await runTool(t, { branchName: "pr-7", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("not scoped to PR #7");
    expect(textOf(result)).toContain("wrong branch");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("allows pr-N pushes to a differing remote branch when the run IS scoped to PR N", async () => {
    dispatch({
      "git status --porcelain": "",
      "git remote get-url --push origin": REMOTE_URL,
      [tipOf("pr-7")]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(
      makeCtx({
        pushDest: {
          remoteName: "origin",
          remoteBranch: "their-branch",
          localBranch: "pr-7",
        },
        event: { is_pr: true, issue_number: 7 },
      }),
    );
    const result = await runTool(t, { branchName: "pr-7", force: false });
    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenCalledWith(
      "push",
      ["--porcelain", "origin", "abc1234:refs/heads/their-branch"],
      {
        token: "test-token",
        disableHooks: true,
      },
    );
  });

  it("blocks pushes to the default branch in restricted mode", async () => {
    dispatch({
      "git status --porcelain": "",
      "git remote get-url --push origin": REMOTE_URL,
      [TIP_FEATURE]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(
      makeCtx({
        push: "restricted",
        pushDest: {
          remoteName: "origin",
          remoteBranch: "main",
          localBranch: "feature",
        },
      }),
    );
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("cannot push directly to default branch 'main'");
  });

  describe("push: restricted reaches feature branches only", () => {
    function restrictedDispatch(branch: string): void {
      dispatch({
        "git status --porcelain": "",
        "git remote get-url --push origin": REMOTE_URL,
        [tipOf(branch)]: "abc1234",
        [HEAD_TIP]: "abc1234",
      });
    }

    it("refuses a push to a branch that is neither the engine's, the PR head nor this run's", async () => {
      dispatch({
        "git status --porcelain": "",
        "git config branch.release/1.x.pushRemote": () => {
          throw new Error("Command failed with exit code 1");
        },
        "git remote get-url --push origin": REMOTE_URL,
        [tipOf("release/1.x")]: "abc1234",
        [HEAD_TIP]: "abc1234",
      });
      const t = PushBranchTool(makeCtx({ push: "restricted" }));
      const result = await runTool(t, { branchName: "release/1.x", force: false });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("not a feature branch of this run");
      expect(mocks.$git).not.toHaveBeenCalledWith("push", expect.anything(), expect.anything());
    });

    it("lets a restricted run push the engine's own branch", async () => {
      restrictedDispatch("arkwarden/x");
      const t = PushBranchTool(
        makeCtx({
          push: "restricted",
          pushDest: {
            remoteName: "origin",
            remoteBranch: "arkwarden/x",
            localBranch: "arkwarden/x",
          },
        }),
      );
      const result = await runTool(t, { branchName: "arkwarden/x", force: false });
      expect(result.isError).toBeUndefined();
    });

    it("lets a restricted run push the head branch of the PR it checked out", async () => {
      restrictedDispatch("pr-7");
      const t = PushBranchTool(
        makeCtx({
          push: "restricted",
          pushDest: { remoteName: "origin", remoteBranch: "their-branch", localBranch: "pr-7" },
          event: { is_pr: true, issue_number: 7 },
        }),
      );
      const result = await runTool(t, { branchName: "pr-7", force: false });
      expect(result.isError).toBeUndefined();
    });

    it("refuses a force push over a branch this run did not push, even on the engine's namespace", async () => {
      restrictedDispatch("arkwarden/x");
      const t = PushBranchTool(
        makeCtx({
          push: "restricted",
          pushDest: {
            remoteName: "origin",
            remoteBranch: "arkwarden/x",
            localBranch: "arkwarden/x",
          },
        }),
      );
      const result = await runTool(t, { branchName: "arkwarden/x", force: true });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("force-pushing 'arkwarden/x'");
    });

    it("refuses a force push over the PR head branch", async () => {
      restrictedDispatch("pr-7");
      const t = PushBranchTool(
        makeCtx({
          push: "restricted",
          pushDest: { remoteName: "origin", remoteBranch: "their-branch", localBranch: "pr-7" },
          event: { is_pr: true, issue_number: 7 },
        }),
      );
      const result = await runTool(t, { branchName: "pr-7", force: true });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("force-pushing 'their-branch'");
    });

    it("still allows a force push in push: enabled mode", async () => {
      restrictedDispatch("feature");
      const t = PushBranchTool(
        makeCtx({
          push: "enabled",
          pushDest: { remoteName: "origin", remoteBranch: "release/1.x", localBranch: "feature" },
        }),
      );
      const result = await runTool(t, { branchName: "feature", force: true });
      expect(result.isError).toBeUndefined();
    });
  });

  it("judges a push to origin against the base repo after a fork PR moved pushUrl", async () => {
    dispatch({
      "git status --porcelain": "",
      "git config branch.feature.pushRemote": () => {
        throw new Error("Command failed with exit code 1");
      },
      "git remote get-url --push origin": REMOTE_URL,
      [TIP_FEATURE]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(makeCtx({ pushUrl: "https://github.com/fork/r.git" }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenCalledWith(
      "push",
      ["--porcelain", "origin", "abc1234:refs/heads/feature"],
      {
        token: "test-token",
        disableHooks: true,
      },
    );
  });

  it("allows a fork PR whose head branch is called like the base default branch", async () => {
    dispatch({
      "git status --porcelain": "",
      "git remote get-url --push pr-9": "https://github.com/fork/r.git",
      [tipOf("pr-9")]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const t = PushBranchTool(
      makeCtx({
        push: "restricted",
        pushUrl: "https://github.com/fork/r.git",
        pushDest: { remoteName: "pr-9", remoteBranch: "main", localBranch: "pr-9" },
        event: { is_pr: true, issue_number: 9 },
      }),
    );
    const result = await runTool(t, { branchName: "pr-9", force: false });
    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenCalledWith(
      "push",
      ["--porcelain", "pr-9", "abc1234:refs/heads/main"],
      {
        token: "test-token",
        disableHooks: true,
      },
    );
  });

  it("uses --force and reports it in the result", async () => {
    happyDispatch();
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { branchName: "feature", force: true });
    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenCalledWith(
      "push",
      ["--porcelain", "--force", "origin", "abc1234:refs/heads/feature"],
      { token: "test-token", disableHooks: true },
    );
  });

  it("renders concurrent-push recovery instructions (merge-only under shell: disabled)", async () => {
    happyDispatch();
    mocks.$git.mockRejectedValue(
      new Error("! [rejected] feature -> feature (fetch first)\nhint: Updates were rejected"),
    );
    const t = PushBranchTool(featureCtx({ shell: "disabled" }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("push rejected: the remote branch 'feature' has new commits");
    expect(text).toContain('git_fetch({ ref: "feature" })');
    expect(text).toContain('git({ command: "merge", args: ["origin/feature"] })');
    expect(text).not.toContain("rebase");
    expect(text).toContain("retry push_branch");
  });

  it("offers rebase as an alternative in the recovery when shell is not disabled", async () => {
    happyDispatch();
    mocks.$git.mockRejectedValue(new Error("! [rejected] feature -> feature (non-fast-forward)"));
    const t = PushBranchTool(featureCtx({ shell: "enabled" }));
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(textOf(result)).toContain("(or 'rebase')");
  });

  it("records a push to a fork under the fork's key, not as a push of origin's branch of that name", async () => {
    dispatch({
      "git status --porcelain": "",
      "git remote get-url --push pr-9": "https://github.com/fork/r.git",
      [tipOf("pr-9")]: "abc1234",
      [HEAD_TIP]: "abc1234",
    });
    const ctx = makeCtx({
      push: "restricted",
      pushUrl: "https://github.com/fork/r.git",
      pushDest: { remoteName: "pr-9", remoteBranch: "remediate/abc", localBranch: "pr-9" },
      event: { is_pr: true, issue_number: 9 },
    });
    const result = await runTool(PushBranchTool(ctx), { branchName: "pr-9", force: false });
    expect(result.isError).toBeUndefined();
    expect(ctx.toolState.pushedHeads?.get(pushedHeadKey("remediate/abc"))).toBeUndefined();
    expect(
      ctx.toolState.pushedHeads?.get(pushedHeadKey("remediate/abc", "https://github.com/fork/r")),
    ).toBe("abc1234");
  });

  it("records the commit it pushed, per remote branch", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    const ctx = featureCtx({ selectedMode: "Refactor" });
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBeUndefined();
    expect(ctx.toolState.pushedHeads?.get(pushedHeadKey("feature"))).toBe("abc1234");
  });

  it("pushes and records the commit it resolved before the gates, not a later HEAD", async () => {
    // HEAD would answer "def5678" from now on, but the push never asks again
    happyDispatch({
      "git rev-parse --abbrev-ref HEAD": "feature",
      "git rev-parse HEAD": "def5678",
    });
    const ctx = featureCtx({ selectedMode: "Refactor" });
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBeUndefined();
    expect(mocks.$git).toHaveBeenCalledWith(
      "push",
      ["--porcelain", "origin", "abc1234:refs/heads/feature"],
      {
        token: "test-token",
        disableHooks: true,
      },
    );
    expect(ctx.toolState.pushedHeads?.get(pushedHeadKey("feature"))).toBe("abc1234");
  });

  it("refuses to push when the branch moved while the gates ran", async () => {
    happyDispatch({
      "git rev-parse --abbrev-ref HEAD": "feature",
      [TIP_FEATURE]: ["abc1234", "def5678"],
      [HEAD_TIP]: "abc1234",
    });
    const ctx = featureCtx({ selectedMode: "Refactor" });
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      "'feature' moved from abc1234 to def5678 while the checks ran",
    );
    expect(mocks.$git).not.toHaveBeenCalled();
    expect(ctx.toolState.pushedHeads?.has(pushedHeadKey("feature"))).toBeFalsy();
  });

  it("refuses to push a branch that is not the checked-out commit, in any mode", async () => {
    happyDispatch({
      "git rev-parse --abbrev-ref HEAD": "feature",
      [HEAD_TIP]: "def5678",
    });
    const ctx = featureCtx({ selectedMode: "Refactor" });
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("is not the checked-out commit");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("refuses to push when HEAD moved off the branch while the gates ran", async () => {
    happyDispatch({
      "git rev-parse --abbrev-ref HEAD": "feature",
      [HEAD_TIP]: ["abc1234", "def5678"],
    });
    const ctx = featureCtx({ selectedMode: "Refactor" });
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("HEAD moved off 'feature'");
    expect(mocks.$git).not.toHaveBeenCalled();
    expect(ctx.toolState.pushedHeads?.has(pushedHeadKey("feature"))).toBeFalsy();
  });

  it("refuses to push when the branch moved while the prepush hook ran", async () => {
    dispatch({
      "git status --porcelain": ["", ""],
      "git remote get-url --push origin": REMOTE_URL,
      [TIP_FEATURE]: ["abc1234", "abc1234", "def5678"],
      [HEAD_TIP]: "abc1234",
    });
    mocks.executeLifecycleHook.mockResolvedValue({});
    const ctx = featureCtx({ prepushScript: "make check" });
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("while the prepush hook ran");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("sets the upstream explicitly, because a sha refspec does not", async () => {
    happyDispatch({ "git branch --set-upstream-to=origin/feature feature": "" });
    const result = await runTool(PushBranchTool(featureCtx()), {
      branchName: "feature",
      force: false,
    });
    expect(result.isError).toBeUndefined();
    expect(mocks.$).toHaveBeenCalledWith(
      "git",
      ["branch", "--set-upstream-to=origin/feature", "feature"],
      expect.anything(),
    );
  });

  it("still reports the push when setting the upstream fails", async () => {
    // happyDispatch has no entry for set-upstream-to, so that call throws
    happyDispatch();
    const result = await runTool(PushBranchTool(featureCtx()), {
      branchName: "feature",
      force: false,
    });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("successfully pushed feature to origin/feature");
  });

  it("in a write mode, calls a rejected push to a branch it never pushed ANOTHER change's — never integrate it", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    mocks.$git.mockRejectedValue(new Error("! [rejected] feature -> feature (non-fast-forward)"));
    const t = PushBranchTool(featureCtx({ selectedMode: "Refactor" }));
    const text = textOf(await runTool(t, { branchName: "feature", force: false }));
    expect(text).toContain("this run did not push it — it belongs to another change");
    expect(text).toContain('"-b", "feature-2"');
    expect(text).not.toContain("git_fetch");
  });

  it("keeps the integrate-and-retry recovery for a branch this run already pushed", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    mocks.$git.mockRejectedValue(new Error("! [rejected] feature -> feature (non-fast-forward)"));
    const ctx = featureCtx({ selectedMode: "Refactor" });
    ctx.toolState.pushedHeads = new Map([[pushedHeadKey("feature"), "0ld5ha"]]);
    const text = textOf(
      await runTool(PushBranchTool(ctx), { branchName: "feature", force: false }),
    );
    expect(text).toContain("has new commits");
    expect(text).toContain("retry push_branch");
  });

  it("keeps Remediate's update-the-group-branch recovery for a branch it never pushed", async () => {
    // Remediate names its branch after the concern group; a re-run updates the
    // earlier run's PR rather than opening a second one beside it.
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    mocks.$git.mockRejectedValue(new Error("! [rejected] feature -> feature (non-fast-forward)"));
    const t = PushBranchTool(featureCtx({ selectedMode: "Remediate" }));
    const text = textOf(await runTool(t, { branchName: "feature", force: false }));
    expect(text).toContain("has new commits");
    expect(text).not.toContain("belongs to another change");
  });

  it("refuses to force-push over a branch this run did not push, in a branch-per-change mode", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    const t = PushBranchTool(featureCtx({ selectedMode: "Refactor" }));
    const result = await runTool(t, { branchName: "feature", force: true });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("would overwrite a branch this run did not push");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it.each(["Remediate", "RefreshRemediation"])(
    "in %s, refuses to write to a branch outside the engine's namespace, forced or not",
    async (selectedMode) => {
      const ctx = featureCtx({
        selectedMode,
        pushDest: { remoteName: "origin", remoteBranch: "release/1.x", localBranch: "feature" },
      });
      for (const force of [true, false]) {
        happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
        const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain(
          "'release/1.x' is not a branch this engine opens PRs from",
        );
      }
      expect(mocks.$git).not.toHaveBeenCalled();
    },
  );

  it("allows a force push over a branch this run pushed itself", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    const ctx = featureCtx({ selectedMode: "Refactor" });
    ctx.toolState.pushedHeads = new Map([[pushedHeadKey("feature"), "0ld5ha"]]);
    const result = await runTool(PushBranchTool(ctx), { branchName: "feature", force: true });
    expect(result.isError).toBeUndefined();
    expect(ctx.toolState.pushedHeads.get(pushedHeadKey("feature"))).toBe("abc1234");
  });

  it("in a write mode, pushes only the checked-out branch — the one the guardrails judged", async () => {
    happyDispatch({ "git rev-parse --abbrev-ref HEAD": "feature" });
    const t = PushBranchTool(featureCtx({ selectedMode: "Remediate" }));
    const result = await runTool(t, { branchName: "other", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("'other' is not the checked-out branch ('feature')");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("rethrows non-concurrent push errors verbatim", async () => {
    happyDispatch();
    mocks.$git.mockRejectedValue(new Error("remote rejected (repository rule violations)"));
    const t = PushBranchTool(featureCtx());
    const result = await runTool(t, { branchName: "feature", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("repository rule violations");
  });

  describe("prepush hook handling", () => {
    it("runs the hook and pushes when it succeeds without mutating the tree", async () => {
      dispatch({
        "git status --porcelain": ["", ""],
        "git remote get-url --push origin": REMOTE_URL,
        [TIP_FEATURE]: "abc1234",
        [HEAD_TIP]: "abc1234",
      });
      mocks.executeLifecycleHook.mockResolvedValue({});
      const t = PushBranchTool(featureCtx({ prepushScript: "make check" }));
      const result = await runTool(t, { branchName: "feature", force: false });
      expect(result.isError).toBeUndefined();
      expect(mocks.executeLifecycleHook).toHaveBeenCalledWith({
        event: "prepush",
        script: "make check",
        shell: "disabled",
      });
    });

    it("renders exit failures with script output and disabled-shell guidance", async () => {
      happyDispatch();
      mocks.executeLifecycleHook.mockResolvedValue({
        failure: { kind: "exit", exitCode: 2, output: "lint exploded" },
      });
      const ctx = featureCtx({
        prepushScript: "make check",
        shell: "disabled",
      });
      const result = await runTool(PushBranchTool(ctx), {
        branchName: "feature",
        force: false,
      });
      expect(result.isError).toBe(true);
      const text = textOf(result);
      expect(text).toContain("prepush hook failed with exit code 2");
      expect(text).toContain("lint exploded");
      expect(text).toContain("shell access is disabled");
      expect(text).toContain("next push_branch call will SKIP the hook");
      expect(
        (ctx as unknown as { toolState: { prepushFailureCount: number } }).toolState
          .prepushFailureCount,
      ).toBe(1);
      expect(mocks.$git).not.toHaveBeenCalled();
    });

    it("renders timeout failures with shell-enabled iterate guidance", async () => {
      happyDispatch();
      mocks.executeLifecycleHook.mockResolvedValue({
        failure: { kind: "timeout" },
      });
      const ctx = featureCtx({ prepushScript: "make check", shell: "enabled" });
      const result = await runTool(PushBranchTool(ctx), {
        branchName: "feature",
        force: false,
      });
      const text = textOf(result);
      expect(text).toContain("timed out");
      expect(text).toContain("run the hook command yourself via the shell tool");
    });

    it("renders spawn failures", async () => {
      happyDispatch();
      mocks.executeLifecycleHook.mockResolvedValue({
        failure: { kind: "spawn", spawnError: "ENOENT" },
      });
      const ctx = featureCtx({ prepushScript: "make check" });
      const result = await runTool(PushBranchTool(ctx), {
        branchName: "feature",
        force: false,
      });
      expect(textOf(result)).toContain("failed to spawn: ENOENT");
    });

    it("blocks the push when the hook mutates tracked files", async () => {
      dispatch({
        "git status --porcelain": ["", " M generated.ts"],
        "git remote get-url --push origin": REMOTE_URL,
        [TIP_FEATURE]: "abc1234",
        [HEAD_TIP]: "abc1234",
      });
      mocks.executeLifecycleHook.mockResolvedValue({});
      const t = PushBranchTool(featureCtx({ prepushScript: "make check" }));
      const result = await runTool(t, { branchName: "feature", force: false });
      expect(result.isError).toBe(true);
      const text = textOf(result);
      expect(text).toContain("the prepush hook modified the working tree");
      expect(text).toContain(" M generated.ts");
      expect(mocks.$git).not.toHaveBeenCalled();
    });

    it("skips the hook after an earlier failure and says so in the result", async () => {
      happyDispatch();
      const t = PushBranchTool(featureCtx({ prepushScript: "make check", prepushFailureCount: 1 }));
      const result = await runTool(t, { branchName: "feature", force: false });
      expect(result.isError).toBeUndefined();
      expect(mocks.executeLifecycleHook).not.toHaveBeenCalled();
      expect(textOf(result)).toContain("prepush hook skipped");
    });
  });
});

describe("non-committing modes block the authenticated write tools (upstream #1061)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // `select_mode` sets the behavioural mode DURING the run, after the tool set
  // is registered — so these tools cannot be withheld at build time and must
  // refuse at call time instead. The post-run dirty-tree gate reads the same
  // set, but only after the agent has finished: too late to stop the push.
  it("blocks push_branch in Review mode", async () => {
    const t = PushBranchTool(makeCtx({ push: "enabled", selectedMode: "Review" }));
    const result = await runTool(t, {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("push_branch is blocked in Review mode");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("blocks delete_branch in Plan mode", async () => {
    const t = DeleteBranchTool(makeCtx({ push: "enabled", selectedMode: "Plan" }));
    const result = await runTool(t, { branchName: "feature" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("delete_branch is blocked in Plan mode");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("blocks push_tags in IncrementalReview mode", async () => {
    const t = PushTagsTool(makeCtx({ push: "enabled", selectedMode: "IncrementalReview" }));
    const result = await runTool(t, { tag: "v1.0.0", force: false });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("push_tags is blocked in IncrementalReview mode");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  it("allows push_tags in an unguarded committing mode", async () => {
    mocks.$git.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const t = PushTagsTool(makeCtx({ push: "enabled", selectedMode: "Build" }));
    const result = await runTool(t, { tag: "v1.0.0", force: false });
    expect(result.isError).toBeUndefined();
  });

  it.each(["Remediate", "Refactor"])(
    "refuses push_tags in the guarded mode %s, forced or not, selected or pinned",
    async (mode) => {
      for (const force of [true, false]) {
        const selected = makeCtx({ push: "enabled", selectedMode: mode });
        const pinned = makeCtx({ push: "enabled", selectedMode: undefined });
        (pinned.payload as { mode?: string }).mode = mode;
        for (const ctx of [selected, pinned]) {
          const result = await runTool(PushTagsTool(ctx), { tag: "v1.0.0", force });
          expect(result.isError).toBe(true);
          expect(textOf(result)).toContain("cannot be pushed in this mode");
        }
      }
      expect(mocks.$git).not.toHaveBeenCalled();
    },
  );

  it.each(["Remediate", "Refactor"])(
    "confines delete_branch in %s to a branch of the engine's namespace the run pushed",
    async (mode) => {
      mocks.$git.mockResolvedValue({ stdout: "", stderr: "" });
      for (const name of ["release/1.x", "release/2.x"]) {
        const result = await runTool(
          DeleteBranchTool(makeCtx({ push: "enabled", selectedMode: mode })),
          { branchName: name },
        );
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain("is not a branch this engine opens PRs from");
      }
      // the engine's naming, but another run's branch
      const other = await runTool(
        DeleteBranchTool(makeCtx({ push: "enabled", selectedMode: mode })),
        { branchName: "remediate/abc" },
      );
      expect(other.isError).toBe(true);
      expect(textOf(other)).toContain("did not push");
      expect(mocks.$git).not.toHaveBeenCalled();

      // the branch this run pushed, with the mode pinned rather than selected
      const ctx = makeCtx({ push: "enabled", selectedMode: undefined });
      (ctx.payload as { mode?: string }).mode = mode;
      (ctx.toolState as { pushedHeads?: Map<string, string> }).pushedHeads = new Map([
        [pushedHeadKey("remediate/abc"), "deadbeef"],
      ]);
      const own = await runTool(DeleteBranchTool(ctx), { branchName: "remediate/abc" });
      expect(own.isError).toBeUndefined();
      expect(mocks.$git).toHaveBeenCalledWith(
        "push",
        ["origin", "--delete", "refs/heads/remediate/abc"],
        expect.anything(),
      );
    },
  );

  it("does not let delete_branch remove origin's branch because the run pushed that name to a fork", async () => {
    mocks.$git.mockResolvedValue({ stdout: "", stderr: "" });
    const ctx = makeCtx({ push: "enabled", selectedMode: "Remediate" });
    (ctx.toolState as { pushedHeads?: Map<string, string> }).pushedHeads = new Map([
      [pushedHeadKey("remediate/abc", "https://github.com/fork/r.git"), "deadbeef"],
    ]);
    const result = await runTool(DeleteBranchTool(ctx), { branchName: "remediate/abc" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("did not push");
    expect(mocks.$git).not.toHaveBeenCalled();
  });

  // an undefined mode means `select_mode` has not been called yet; the block
  // only fires once a review/plan mode is actually committed to.
  it("allows push_tags before a mode has been selected", async () => {
    mocks.$git.mockResolvedValueOnce({ stdout: "", stderr: "" });
    const t = PushTagsTool(makeCtx({ push: "enabled" }));
    const result = await runTool(t, { tag: "v1.0.1", force: false });
    expect(result.isError).toBeUndefined();
  });
});

describe("normalizeGitCall", () => {
  it("passes the documented form through unchanged", () => {
    expect(normalizeGitCall({ command: "status" })).toEqual({ command: "status", args: [] });
    expect(normalizeGitCall({ command: "log", args: ["-n", "5"] })).toEqual({
      command: "log",
      args: ["-n", "5"],
    });
  });

  it("splits a whole command line, quotes included", () => {
    expect(normalizeGitCall({ command: "git checkout -b remediate/abc" })).toEqual({
      command: "checkout",
      args: ["-b", "remediate/abc"],
    });
    expect(normalizeGitCall({ command: 'git commit -m "fix: tls 1.2"' })).toEqual({
      command: "commit",
      args: ["-m", "fix: tls 1.2"],
    });
  });

  it("takes the subcommand from args when command is missing", () => {
    expect(normalizeGitCall({ args: ["checkout", "-b", "remediate/abc"] })).toEqual({
      command: "checkout",
      args: ["-b", "remediate/abc"],
    });
    expect(normalizeGitCall({ args: ["git", "status"] })).toEqual({ command: "status", args: [] });
  });

  it("refuses a flag or nothing where the subcommand belongs", () => {
    expect(() => normalizeGitCall({ args: ["-c", "alias.x=!evil", "x"] })).toThrow(
      /Git subcommand/,
    );
    expect(() => normalizeGitCall({ args: [] })).toThrow(/Git subcommand/);
    expect(() => normalizeGitCall({})).toThrow(/Git subcommand/);
  });

  it("re-checks the subcommand in the documented form too, not only via the schema", () => {
    for (const command of ["-c", "--exec-path=/tmp", "-C", "Config", "log --oneline", ""]) {
      expect(() => normalizeGitCall({ command, args: ["x"] })).toThrow(/Git subcommand/);
    }
  });

  it("drops leading 'git' words rather than running `git git …`", () => {
    expect(normalizeGitCall({ command: "git", args: ["status"] })).toEqual({
      command: "status",
      args: [],
    });
    expect(normalizeGitCall({ command: "git", args: ["git", "log", "-n", "1"] })).toEqual({
      command: "log",
      args: ["-n", "1"],
    });
    expect(normalizeGitCall({ command: "git git status" })).toEqual({
      command: "status",
      args: [],
    });
    expect(normalizeGitCall({ args: ["git", "git", "diff"] })).toEqual({
      command: "diff",
      args: [],
    });
    expect(() => normalizeGitCall({ command: "git" })).toThrow(/Git subcommand/);
    expect(() => normalizeGitCall({ command: "git", args: ["-c", "x"] })).toThrow(/Git subcommand/);
  });

  it("splits a command line the way a POSIX shell does, without expansion", () => {
    const argsOf = (line: string) => normalizeGitCall({ command: line }).args;
    // a quote may open mid-word, and is removed
    expect(argsOf('git commit --message="fix: tls 1.2"')).toEqual(["--message=fix: tls 1.2"]);
    expect(argsOf("git log --format='%h %s'")).toEqual(["--format=%h %s"]);
    // escaped double quotes inside double quotes
    expect(argsOf('git commit -m "say \\"hi\\" now"')).toEqual(["-m", 'say "hi" now']);
    // adjacent quoted and unquoted parts are one word
    expect(argsOf(`git log a"b c"'d e'f`)).toEqual(["ab cd ef"]);
    expect(argsOf("git commit -m 'it'\\''s'")).toEqual(["-m", "it's"]);
    // single quotes are literal, backslashes included
    expect(argsOf("git log '--grep=a\\\"b'")).toEqual(['--grep=a\\"b']);
    // inside double quotes a backslash only escapes " \\ $ `
    expect(argsOf('git log "--grep=a\\nb\\\\c\\$d"')).toEqual(["--grep=a\\nb\\c$d"]);
    // outside quotes a backslash escapes the next character
    expect(argsOf("git log -- a\\ b")).toEqual(["--", "a b"]);
    // an empty quoted word is still a word
    expect(argsOf('git commit -m ""')).toEqual(["-m", ""]);
    // tabs separate words; a quoted newline is part of the word
    expect(argsOf("git\tlog\t-n\t5")).toEqual(["-n", "5"]);
    expect(argsOf('git commit -m "subject\n\nbody"')).toEqual(["-m", "subject\n\nbody"]);
  });

  it("refuses a command line it cannot split unambiguously", () => {
    for (const line of [
      'git commit -m "fix: tls',
      "git log --format='%h %s",
      'git commit -m "a \\"b',
      "git log a\\",
    ]) {
      expect(() => normalizeGitCall({ command: line }), line).toThrow(/unterminated|backslash/);
    }
    // an unquoted newline is a second command in a shell, not more arguments
    expect(() => normalizeGitCall({ command: "git status\n--upload-pack=evil" })).toThrow(
      /newline/,
    );
    expect(() => normalizeGitCall({ command: "git\nconfig core.hooksPath /tmp" })).toThrow(
      /newline/,
    );
  });
});

describe("git tool command-line form keeps the subcommand and flag blocks", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  /**
   * In production fastmcp validates a call against the `Git` schema before the
   * tool runs, so `by` names the layer that refuses it there: the schema, or the
   * tool behind it. The tool is run either way and must refuse on its own too,
   * since the schema is a pattern, not the gate.
   */
  const refused = async (
    params: Record<string, unknown>,
    message: RegExp | string,
    by: "schema" | "tool" = "tool",
  ) => {
    const parsed = Git(params);
    expect(parsed instanceof type.errors, `${by} refuses ${JSON.stringify(params)}`).toBe(
      by === "schema",
    );
    const result = await runTool(GitTool(makeCtx({ shell: "disabled" })), params);
    expect(result.isError, JSON.stringify(params)).toBe(true);
    if (typeof message === "string") expect(textOf(result)).toContain(message);
    else expect(textOf(result)).toMatch(message);
  };

  it("refuses global options however they are quoted", async () => {
    await refused({ command: 'git "-c" alias.x=!evil x' }, /Git subcommand/, "schema");
    await refused({ command: "git '-c' alias.x=!evil x" }, /Git subcommand/, "schema");
    await refused({ command: "git -c alias.x=!evil x" }, /Git subcommand/, "schema");
    await refused({ command: "git -calias.x=!evil x" }, /Git subcommand/, "schema");
    await refused({ command: 'git ""-c alias.x=!evil x' }, /Git subcommand/, "schema");
    await refused({ command: "git \\-c alias.x=!evil x" }, /Git subcommand/, "schema");
    await refused({ command: 'git "con\nfig" core.hooksPath /tmp' }, /Git subcommand/, "schema");
    await refused({ command: 'git "" config' }, /Git subcommand/, "schema");
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("refuses a blocked subcommand however it is quoted", async () => {
    const config = NOSHELL_BLOCKED_SUBCOMMANDS.config as string;
    await refused({ command: "git 'config' core.hooksPath /tmp" }, config, "schema");
    await refused({ command: 'git co"nfig" core.hooksPath /tmp' }, config, "schema");
    await refused({ command: "git c\\onfig core.hooksPath /tmp" }, config, "schema");
    await refused({ command: "git\tconfig\tcore.hooksPath\t/tmp" }, config);
    await refused({ command: "git", args: ["config", "core.hooksPath", "/tmp"] }, config);
    await refused({ command: "git status\nconfig core.hooksPath /tmp" }, /newline/);
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("refuses code-executing and file-writing flags however they are quoted", async () => {
    await refused({ command: 'git log "--upload-pack=touch /tmp/pwn"' }, "can execute arbitrary");
    await refused({ command: "git log --upload-pack='touch /tmp/pwn'" }, "can execute arbitrary");
    await refused({ command: 'git log --up"load-pack"=evil' }, "can execute arbitrary");
    await refused({ command: "git log --upload\\-pack=evil" }, "can execute arbitrary");
    await refused({ command: "git ls-remote --upload-pack=evil origin" }, "can execute arbitrary");
    await refused({ command: 'git diff --out"put"=x.diff' }, "write an arbitrary file");
    await refused({ command: "git diff '-ox.diff'" }, "write an arbitrary file");
    // a value outside the repository is refused earlier, as an outside read (#120)
    await refused({ command: 'git diff --out"put"=/tmp/x' }, "outside the repository");
    await refused({ command: "git diff '-o/tmp/x'" }, "outside the repository");
    expect(mocks.$).not.toHaveBeenCalled();
  });

  it("refuses the flags that make git read a file outside the repository", async () => {
    const reads = "read a file outside the repository";
    await refused({ command: "git diff --no-index /etc/passwd /dev/null" }, reads);
    await refused({ command: "git grep --no-index secret /home/runner" }, reads);
    await refused({ command: "git diff --no-ind /a /b" }, reads);
    await refused({ command: "git blame --contents=/tmp/x main.tf" }, reads);
    await refused({ command: "git commit --file=/tmp/msg" }, reads);
    await refused({ command: "git commit -F /tmp/msg" }, reads);
    await refused({ command: "git tag -F /tmp/msg v1" }, reads);
    await refused({ command: "git commit --template=/tmp/t" }, reads);
    await refused({ command: "git apply /tmp/x.patch" }, reads);
    await refused({ command: "git apply ../../x.patch" }, reads);
    await refused({ command: "git diff /etc/passwd /etc/hosts" }, reads);
    await refused({ command: "git grep root -- /etc" }, reads);
    await refused({ command: "git commit -aF/etc/passwd" }, reads);
    await refused({ command: "git merge -F /tmp/msg" }, reads);
    await refused({ command: "git diff --pathspec-from-file=/etc/passwd" }, reads);
    expect(mocks.$).not.toHaveBeenCalled();
  });

  describe("findOutsideRead — nothing may leave the repository", () => {
    const repo = mkdtempSync(join(tmpdir(), "iw-git-outside-"));
    const outside = mkdtempSync(join(tmpdir(), "iw-git-secret-"));
    writeFileSync(join(outside, "secret"), "s3cret");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "main.tf"), "");
    symlinkSync(outside, join(repo, "link"));
    const find = (command: string, ...args: string[]) => findOutsideRead(command, args, repo);

    it("refuses a path operand that is absolute, has a drive prefix or climbs out", () => {
      expect(find("diff", "/etc/passwd")).toBe("/etc/passwd");
      expect(find("grep", "secret", "--", "/home/runner/.claude")).toBe("/home/runner/.claude");
      expect(find("blame", "../../etc/hosts")).toBe("../../etc/hosts");
      expect(find("show", "HEAD", "--", "a/../../b")).toBe("a/../../b");
      expect(find("diff", "C:\\Windows\\win.ini")).toBeDefined();
      expect(find("diff", "--", "\\\\server\\share")).toBeDefined();
    });

    it("refuses an operand that resolves, through a symlink, to outside the repository", () => {
      expect(find("diff", "link/secret")).toBe("link/secret");
      expect(find("grep", "x", "--", "link")).toBe("link");
    });

    it("refuses the file-reading options in every form", () => {
      for (const flag of [
        "--pathspec-from-file=list",
        "--exclude-from=ignore",
        "--ignore-revs-file=revs",
        "--signature-file=sig",
        "--description-file=d",
        "--file=msg",
        "--contents=x",
        "--no-index",
        "--exclude-fr=x",
      ]) {
        expect(find("diff", flag), flag).toBe(flag);
      }
      // the separate-value form: the value is then an operand and is checked as one
      expect(find("diff", "--pathspec-from-file", "/etc/passwd")).toBeDefined();
      expect(find("grep", "-f", "/etc/passwd")).toBeDefined();
      expect(find("grep", "-if/etc/passwd")).toBeDefined();
      expect(find("grep", "--file=/etc/passwd", "x")).toBeDefined();
      expect(find("ls-files", "-X", "ignores")).toBe("-X");
    });

    it("refuses any option whose value is a path out of the repository", () => {
      expect(find("log", "--output=/tmp/x")).toBeDefined();
      expect(find("diff", "--src-prefix=../x")).toBeDefined();
      expect(find("grep", "-O../x", "y")).toBeDefined();
    });

    it("reads short options letter by letter for commit, tag and merge", () => {
      expect(find("commit", "-aF/etc/passwd")).toBe("-aF/etc/passwd");
      expect(find("commit", "-F", "x")).toBe("-F");
      expect(find("commit", "-at/etc/passwd")).toBe("-at/etc/passwd");
      expect(find("tag", "-aF", "msg")).toBe("-aF");
      // `-s` signs and takes no value: `-sF<path>` is `-s -F<path>`, and `-sm` leaves `-m` a message
      expect(find("tag", "-sF/etc/passwd", "v1")).toBe("-sF/etc/passwd");
      expect(find("tag", "-asF/etc/passwd", "v1")).toBe("-asF/etc/passwd");
      expect(find("tag", "-smFoo", "v1")).toBeUndefined();
      expect(find("tag", "-uKEY", "v1")).toBeUndefined();
      expect(find("merge", "-F", "msg")).toBe("-F");
      expect(find("merge", "-nF/etc/passwd", "branch")).toBeDefined();
    });

    it("does not refuse the same letters where they are a value or mean something else", () => {
      // `-mFoo` is a message that happens to contain an F
      expect(find("commit", "-mFoo")).toBeUndefined();
      expect(find("commit", "-amFoo")).toBeUndefined();
      expect(find("commit", "-m", "/see/the/docs")).toBeUndefined();
      // `-F` is fixed-strings to grep and log; `-t` is not a file for tag or log
      expect(find("grep", "-F", "x")).toBeUndefined();
      expect(find("log", "-F")).toBeUndefined();
      expect(find("tag", "-t")).toBeUndefined();
    });

    it("lets ordinary repository reads through", () => {
      expect(find("apply", "src/fixes.patch")).toBeUndefined();
      expect(find("log", "--format=%H", "-n", "20", "origin/main..HEAD")).toBeUndefined();
      expect(find("diff", "--cached", "--", "src/main.tf")).toBeUndefined();
      expect(find("diff", "origin/main...HEAD")).toBeUndefined();
      expect(find("log", "--exclude=refs/tags/*", "--all")).toBeUndefined();
      expect(find("commit", "--message=fix: ../looks/like/a/path")).toBeUndefined();
      expect(find("show", "HEAD~2:src/main.tf")).toBeUndefined();
      expect(find("grep", "-e", "../x", "--", "src")).toBeUndefined();
    });

    it("escapesRepo treats a path inside the repository as inside", () => {
      expect(escapesRepo("src/main.tf", repo)).toBe(false);
      expect(escapesRepo("not/there/yet.tf", repo)).toBe(false);
      expect(escapesRepo("", repo)).toBe(false);
    });
  });

  it("runs a quoted commit message as one argument", async () => {
    dispatch({ "git commit --message=fix: tls 1.2": "[main abc123] fix: tls 1.2" });
    const result = await runTool(GitTool(makeCtx({ shell: "disabled" })), {
      command: 'git commit --message="fix: tls 1.2"',
    });
    expect(result.isError).toBeUndefined();
    expect(mocks.$).toHaveBeenCalledWith(
      "git",
      ["-c", "core.hooksPath=/dev/null", "commit", "--message=fix: tls 1.2"],
      // the user and system git config are ignored outside shell: enabled
      { log: false, env: expect.objectContaining({ GIT_CONFIG_GLOBAL: "/dev/null" }) },
    );
  });
});
