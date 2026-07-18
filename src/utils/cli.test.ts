import { describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.hoisted(() => vi.fn());
const existsSyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({ spawnSync: spawnSyncMock }));
vi.mock("node:fs", () => ({ existsSync: existsSyncMock }));

/**
 * findCliPath shells out to look a binary up on PATH. The lookup command is
 * platform-dependent — POSIX `which`, Windows `where` — which matters because the
 * action runs on Linux runners while this repo is developed on Windows, where
 * `which` does not exist and the lookup silently degrades to "not installed".
 * Re-imported per case so the platform stub is read fresh.
 */
async function load() {
  vi.resetModules();
  return await import("#app/utils/cli");
}

function stubPlatform(platform: NodeJS.Platform) {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
}

describe("findCliPath", () => {
  it("uses `which` on POSIX and returns the resolved path", async () => {
    stubPlatform("linux");
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "/usr/local/bin/tflint\n" });
    existsSyncMock.mockReturnValue(true);

    const { findCliPath } = await load();
    expect(findCliPath("tflint")).toBe("/usr/local/bin/tflint");
    expect(spawnSyncMock).toHaveBeenCalledWith("which", ["tflint"], { encoding: "utf-8" });
  });

  it("uses `where` on Windows and takes the FIRST of several matches", async () => {
    stubPlatform("win32");
    // `where` prints one match per line; the first is the one that would run.
    spawnSyncMock.mockReturnValue({
      status: 0,
      stdout: "C:\\tools\\git\\git.exe\r\nC:\\other\\git.exe\r\n",
    });
    existsSyncMock.mockReturnValue(true);

    const { findCliPath } = await load();
    expect(findCliPath("git")).toBe("C:\\tools\\git\\git.exe");
    expect(spawnSyncMock).toHaveBeenCalledWith("where", ["git"], { encoding: "utf-8" });
  });

  it("returns null when the lookup fails", async () => {
    stubPlatform("linux");
    spawnSyncMock.mockReturnValue({ status: 1, stdout: "" });

    const { findCliPath } = await load();
    expect(findCliPath("nope")).toBeNull();
  });

  it("returns null when the lookup reports a path that does not exist", async () => {
    stubPlatform("linux");
    spawnSyncMock.mockReturnValue({ status: 0, stdout: "/gone/tflint\n" });
    existsSyncMock.mockReturnValue(false);

    const { findCliPath } = await load();
    expect(findCliPath("tflint")).toBeNull();
  });
});
