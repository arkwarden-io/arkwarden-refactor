import { dirname } from "node:path";
import * as core from "@actions/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "#app/main";
import { acquireInstallationToken, revokeInstallationToken } from "#app/utils/github/token";

vi.mock("@actions/core", () => ({
  getInput: vi.fn(() => ""),
  getState: vi.fn(() => ""),
  setFailed: vi.fn(),
  setSecret: vi.fn(),
  saveState: vi.fn(),
  setOutput: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("#app/main", () => ({ main: vi.fn(async () => ({ success: true })) }));
vi.mock("#app/utils/github/token", () => ({
  acquireInstallationToken: vi.fn(async () => "inst-token"),
  revokeInstallationToken: vi.fn(async () => {}),
}));

// gha.ts prepends the action runtime's node bin dir to PATH at import time —
// import dynamically so the original PATH can be captured and restored.
const SAVED_PATH = process.env.PATH;
let gha: typeof import("#app/commands/gha");

beforeAll(async () => {
  gha = await import("#app/commands/gha");
});

afterAll(() => {
  process.env.PATH = SAVED_PATH;
});

type ConsoleSpy = { mock: { calls: unknown[][] } };

let logSpy: ConsoleSpy;
let errorSpy: ConsoleSpy;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function loggedLines(spy: ConsoleSpy): string {
  return spy.mock.calls.map((call) => call.join(" ")).join("\n");
}

describe("gha module import", () => {
  it("prepends the action runtime's node bin dir to PATH", () => {
    expect(process.env.PATH).toContain(dirname(process.execPath));
  });
});

describe("runCli – help and arg handling", () => {
  it("prints gha usage when showHelp is set", async () => {
    await gha.runCli({ args: [], prog: "arkwarden-refactor", showHelp: true });

    expect(loggedLines(logSpy)).toContain("usage: arkwarden-refactor gha [subcommand]");
    expect(main).not.toHaveBeenCalled();
  });

  it("prints gha usage on --help", async () => {
    await gha.runCli({ args: ["--help"], prog: "arkwarden-refactor" });

    expect(loggedLines(logSpy)).toContain("usage: arkwarden-refactor gha [subcommand]");
  });

  it("errors with usage and exits 1 on an unknown option", async () => {
    await expect(gha.runCli({ args: ["--bogus"], prog: "arkwarden-refactor" })).rejects.toThrow(
      "process.exit:1",
    );
    expect(loggedLines(errorSpy)).toContain("usage: arkwarden-refactor gha [subcommand]");
  });

  it("errors and exits 1 on an unknown subcommand", async () => {
    await expect(gha.runCli({ args: ["frobnicate"], prog: "arkwarden-refactor" })).rejects.toThrow(
      "process.exit:1",
    );
    expect(loggedLines(errorSpy)).toContain("unknown gha subcommand: frobnicate");
  });

  it("runs the main action flow when no subcommand is given", async () => {
    await gha.runCli({ args: [], prog: "arkwarden-refactor" });

    expect(main).toHaveBeenCalledOnce();
    expect(core.setFailed).not.toHaveBeenCalled();
  });
});

describe("runCli – gha token", () => {
  it("prints token usage on gha token --help", async () => {
    await gha.runCli({ args: ["token", "--help"], prog: "arkwarden-refactor" });

    expect(loggedLines(logSpy)).toContain("usage: arkwarden-refactor gha token [--post]");
    expect(acquireInstallationToken).not.toHaveBeenCalled();
  });

  it("rejects unexpected positional arguments", async () => {
    await expect(
      gha.runCli({ args: ["token", "extra"], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit:1");
    expect(loggedLines(errorSpy)).toContain("unexpected positional arguments for gha token: extra");
  });

  it("errors with token usage on an unknown token option", async () => {
    await expect(
      gha.runCli({ args: ["token", "--bogus"], prog: "arkwarden-refactor" }),
    ).rejects.toThrow("process.exit:1");
    expect(loggedLines(errorSpy)).toContain("usage: arkwarden-refactor gha token [--post]");
  });

  it("acquires a token scoped to the current repo by default", async () => {
    await gha.runCli({ args: ["token"], prog: "arkwarden-refactor" });

    expect(acquireInstallationToken).toHaveBeenCalledWith({ repos: [] });
    expect(core.setSecret).toHaveBeenCalledWith("inst-token");
    expect(core.saveState).toHaveBeenCalledWith("token", "inst-token");
    expect(core.setOutput).toHaveBeenCalledWith("token", "inst-token");
    expect(core.info).toHaveBeenCalledWith("» installation token acquired (current repo only)");
  });

  it("acquires a token for additional repos from the repos input", async () => {
    vi.mocked(core.getInput).mockReturnValueOnce("octo/a, octo/b ,");

    await gha.runCli({ args: ["token"], prog: "arkwarden-refactor" });

    expect(acquireInstallationToken).toHaveBeenCalledWith({
      repos: ["octo/a", "octo/b"],
    });
    expect(core.info).toHaveBeenCalledWith(
      "» installation token acquired (current repo + octo/a, octo/b)",
    );
  });

  it("revokes the saved token in the post step", async () => {
    vi.mocked(core.getState).mockReturnValueOnce("saved-token");

    await gha.runCli({ args: ["token", "--post"], prog: "arkwarden-refactor" });

    expect(revokeInstallationToken).toHaveBeenCalledWith("saved-token");
    expect(core.info).toHaveBeenCalledWith("» installation token revoked");
  });

  it("skips revocation when no token was saved", async () => {
    await gha.runCli({ args: ["token", "--post"], prog: "arkwarden-refactor" });

    expect(revokeInstallationToken).not.toHaveBeenCalled();
    expect(core.debug).toHaveBeenCalledWith("no token found in state, skipping revocation");
  });
});

describe("run – failure reporting", () => {
  it("setFailed when main reports an unsuccessful run", async () => {
    vi.mocked(main).mockResolvedValueOnce({
      success: false,
      error: "agent gave up",
    });

    await gha.run([]);

    expect(core.setFailed).toHaveBeenCalledWith("action failed: agent gave up");
  });

  it("setFailed with a fallback message when main fails without an error", async () => {
    vi.mocked(main).mockResolvedValueOnce({ success: false });

    await gha.run([]);

    expect(core.setFailed).toHaveBeenCalledWith("action failed: agent execution failed");
  });

  it("setFailed when main throws", async () => {
    vi.mocked(main).mockRejectedValueOnce(new Error("boom"));

    await gha.run([]);

    expect(core.setFailed).toHaveBeenCalledWith("action failed: boom");
  });

  it("setFailed when token acquisition throws", async () => {
    vi.mocked(acquireInstallationToken).mockRejectedValueOnce(new Error("no app key"));

    await gha.run(["token"]);

    expect(core.setFailed).toHaveBeenCalledWith("no app key");
  });
});

describe("run – refuses to start the agent runtime on another CI", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  for (const [host, name, value] of [
    ["azure-devops", "TF_BUILD", "True"],
    ["gitlab", "GITLAB_CI", "true"],
    ["bitbucket", "BITBUCKET_PIPELINE_UUID", "{1}"],
  ] as const) {
    it(`on ${host}, before main runs`, async () => {
      vi.stubEnv("GITHUB_ACTIONS", "");
      vi.stubEnv(name, value);

      await gha.run([]);

      expect(main).not.toHaveBeenCalled();
      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`GitHub Actions only: on ${host} .* refused`)),
      );
    });
  }

  it("still runs on GitHub Actions and off CI", async () => {
    vi.stubEnv("TF_BUILD", "");
    vi.stubEnv("GITLAB_CI", "");
    vi.stubEnv("BITBUCKET_PIPELINE_UUID", "");
    vi.stubEnv("GITHUB_ACTIONS", "true");
    await gha.run([]);
    vi.stubEnv("GITHUB_ACTIONS", "");
    await gha.run([]);
    expect(main).toHaveBeenCalledTimes(2);
    expect(core.setFailed).not.toHaveBeenCalled();
  });
});
