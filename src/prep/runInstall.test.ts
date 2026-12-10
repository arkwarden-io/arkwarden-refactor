import { beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, runSandboxedMock, resolveEnvMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  runSandboxedMock: vi.fn(),
  resolveEnvMock: vi.fn(),
}));

vi.mock("@arkwarden/sandbox/subprocess", () => ({ spawn: spawnMock }));
vi.mock("@arkwarden/core/secrets", () => ({ resolveEnv: resolveEnvMock }));
vi.mock("#app/mcp/shell", () => ({ runSandboxed: runSandboxedMock }));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";
import { runInstall } from "#app/prep/runInstall";
import { InstallNotRunError } from "#app/prep/treeGuard";

beforeEach(() => {
  vi.clearAllMocks();
  resetTreeTrust();
  resolveEnvMock.mockReturnValue({ PATH: "/usr/bin", HOME: "/home/runner" });
});

describe("runInstall in the sandbox", () => {
  it("runs one quoted command through the shell tool's sandbox, with the scrubbed environment", async () => {
    runSandboxedMock.mockResolvedValue({ output: "done", exitCode: 0, timedOut: false });
    const outcome = await runInstall("sandbox", {
      cmd: "pip",
      args: ["install", "-r", "it's here.txt"],
      env: { PIP_ONLY_BINARY: ":all:" },
    });

    expect(spawnMock).not.toHaveBeenCalled();
    const call = runSandboxedMock.mock.calls[0]?.[0];
    expect(call.command).toBe("'pip' 'install' '-r' 'it'\\''s here.txt'");
    // the environment is the shell's (no tokens), plus only what the install asks for
    expect(call.env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      PIP_ONLY_BINARY: ":all:",
    });
    expect(call.timeout).toBe(15 * 60_000);
    expect(outcome).toEqual({ exitCode: 0, stdout: "done", stderr: "" });
  });

  it("never passes the process environment through unfiltered", async () => {
    vi.stubEnv("GH_TOKEN", "ghs_secret");
    runSandboxedMock.mockResolvedValue({ output: "", exitCode: 0, timedOut: false });
    await runInstall("sandbox", { cmd: "npm", args: ["ci"], env: { PATH: "/usr/bin" } });
    expect(JSON.stringify(runSandboxedMock.mock.calls[0]?.[0].env)).not.toContain("ghs_secret");
    vi.unstubAllEnvs();
  });

  it("drops the publish credentials the shell drops, even from an allow-listed environment", async () => {
    resolveEnvMock.mockReturnValue({
      PATH: "/usr/bin",
      YARN_NPM_AUTH_IDENT: "user:pass",
      NPM_CONFIG__AUTH: "abc",
      TWINE_PASSWORD: "pw",
      POETRY_HTTP_BASIC_PRIVATE_PASSWORD: "pw",
    });
    runSandboxedMock.mockResolvedValue({ output: "", exitCode: 0, timedOut: false });
    await runInstall("sandbox", { cmd: "npm", args: ["ci"], env: {} });
    expect(runSandboxedMock.mock.calls[0]?.[0].env).toEqual({ PATH: "/usr/bin" });
  });

  it("reports a command that never started through stderr", async () => {
    runSandboxedMock.mockResolvedValue({
      output: "",
      exitCode: -1,
      timedOut: false,
      spawnError: "spawn sudo ENOENT",
    });
    const outcome = await runInstall("sandbox", { cmd: "npm", args: ["ci"], env: {} });
    expect(outcome.exitCode).toBe(-1);
    expect(outcome.stderr).toBe("spawn sudo ENOENT");
  });
});

describe("runInstall on the host", () => {
  it("spawns the command directly with an overall bound and no idle bound", async () => {
    spawnMock.mockResolvedValue({ exitCode: 0, stdout: "out", stderr: "err" });
    const outcome = await runInstall("host", { cmd: "npm", args: ["ci"], env: { PATH: "/bin" } });

    expect(runSandboxedMock).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledWith({
      cmd: "npm",
      args: ["ci"],
      env: { PATH: "/bin" },
      timeout: 15 * 60_000,
      activityTimeout: 0,
      // a timeout must reach the lifecycle scripts the package manager started, not just it
      killGroup: true,
    });
    expect(outcome).toEqual({ exitCode: 0, stdout: "out", stderr: "err" });
  });
});

describe("runInstall working directory", () => {
  it("starts a host command where it is told, not in the repository", async () => {
    spawnMock.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    await runInstall("host", { cmd: "corepack", args: ["enable"], env: {}, cwd: "/tmp/run" });
    expect(spawnMock.mock.calls[0]?.[0].cwd).toBe("/tmp/run");
  });

  it("leaves the directory unset for an install, which runs in the repository", async () => {
    spawnMock.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    await runInstall("host", { cmd: "npm", args: ["ci"], env: {} });
    expect("cwd" in (spawnMock.mock.calls[0]?.[0] ?? {})).toBe(false);
  });

  it("passes the directory to the sandbox, and defaults to the repository", async () => {
    runSandboxedMock.mockResolvedValue({ output: "", exitCode: 0, timedOut: false });
    await runInstall("sandbox", { cmd: "npm", args: ["ci"], env: {}, cwd: "/tmp/run" });
    await runInstall("sandbox", { cmd: "npm", args: ["ci"], env: {} });
    expect(runSandboxedMock.mock.calls[0]?.[0].cwd).toBe("/tmp/run");
    expect(runSandboxedMock.mock.calls[1]?.[0].cwd).toBe(process.cwd());
  });
});

describe("runInstall when the tree becomes untrusted after the plan", () => {
  it.each(["host", "sandbox"] as const)(
    "starts no %s command once the tree is untrusted",
    async (mode) => {
      markTreeUntrusted("pull request #4 comes from a fork");
      await expect(runInstall(mode, { cmd: "npm", args: ["ci"], env: {} })).rejects.toThrow(
        InstallNotRunError,
      );
      expect(spawnMock).not.toHaveBeenCalled();
      expect(runSandboxedMock).not.toHaveBeenCalled();
    },
  );

  it("lets a command that started before the change finish, and stops the next one", async () => {
    let finish: (v: { exitCode: number; stdout: string; stderr: string }) => void = () => {};
    spawnMock.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const first = runInstall("host", { cmd: "npm", args: ["ci"], env: {} });
    markTreeUntrusted("pull request #4 comes from a fork");
    finish({ exitCode: 0, stdout: "", stderr: "" });
    await expect(first).resolves.toMatchObject({ exitCode: 0 });
    await expect(runInstall("host", { cmd: "npm", args: ["rebuild"], env: {} })).rejects.toThrow(
      InstallNotRunError,
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
