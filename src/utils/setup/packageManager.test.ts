import { beforeEach, describe, expect, it, vi } from "vitest";

const { sharedEnsureMock, spawnMock } = vi.hoisted(() => ({
  sharedEnsureMock: vi.fn(),
  spawnMock: vi.fn(),
}));

vi.mock("@arkwarden/core/packageManager", () => ({
  ensurePackageManager: sharedEnsureMock,
  packageManagerBinDir: vi.fn(),
  resolvePackageManagerSpec: vi.fn(),
}));
vi.mock("@arkwarden/sandbox/subprocess", () => ({ spawn: spawnMock }));

import { ensurePackageManager, provisioningCwd } from "#app/utils/setup/packageManager";

const spec = { name: "pnpm", version: "11.1.1", concrete: true, source: "packageManager" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  sharedEnsureMock.mockResolvedValue(true);
  spawnMock.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
});

describe("provisioningCwd", () => {
  it("is the run's temp directory, the parent of the shim directory", () => {
    expect(provisioningCwd("/tmp/run/pm-bin")).toBe("/tmp/run");
  });
});

describe("ensurePackageManager", () => {
  it("runs the version probe and corepack from outside the repository by default", async () => {
    await ensurePackageManager({ spec, binDir: "/tmp/run/pm-bin" });

    const [params] = sharedEnsureMock.mock.calls[0] ?? [];
    await params.run({ cmd: "yarn", args: ["--version"], env: { PATH: "/usr/bin" } });

    expect(spawnMock).toHaveBeenCalledWith({
      cmd: "yarn",
      args: ["--version"],
      env: { PATH: "/usr/bin" },
      cwd: "/tmp/run",
    });
  });

  it("runs a command in the directory the shared code names for it", async () => {
    await ensurePackageManager({ spec, binDir: "/tmp/run/pm-bin" });

    const [params] = sharedEnsureMock.mock.calls[0] ?? [];
    await params.run({ cmd: "yarn", args: ["--version"], cwd: "/" });

    expect(spawnMock).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/" }));
  });

  it("uses the runner it is given instead", async () => {
    const run = vi.fn();
    await ensurePackageManager({ spec, binDir: "/tmp/run/pm-bin", run });

    expect(sharedEnsureMock.mock.calls[0]?.[0].run).toBe(run);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
