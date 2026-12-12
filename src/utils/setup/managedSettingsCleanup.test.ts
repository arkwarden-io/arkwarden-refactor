import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupManagedSettings,
  MANAGED_SETTINGS_PATH,
  MANAGED_SETTINGS_STATE_KEY,
  managedSettingsDigest,
  removeManagedSettingsFile,
} from "#app/utils/setup/managedSettingsCleanup";

// the programs the engine's own spawns name by absolute path, from root-owned directories: the
// answer on this machine is not the point
vi.mock("#app/utils/trustedBinary", () => ({
  trustedBinary: (name: string) => `/usr/bin/${name}`,
  requireTrustedBinary: (name: string) => `/usr/bin/${name}`,
  engineProgram: (name: string) => name,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn() };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: vi.fn(), readFileSync: vi.fn() };
});

const STATE_ENV = `STATE_${MANAGED_SETTINGS_STATE_KEY}`;
const OURS = '{"permissions":{"deny":["Bash"]},"hooks":"this run"}';

function saveOurState(content = OURS, path = MANAGED_SETTINGS_PATH): void {
  process.env[STATE_ENV] = JSON.stringify({ path, digest: managedSettingsDigest(content) });
}

/** the file on disk holds `content`, or is absent when undefined. */
function diskHolds(content: string | undefined): void {
  vi.mocked(existsSync).mockReturnValue(content !== undefined);
  vi.mocked(readFileSync).mockImplementation((() => {
    if (content === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return content;
  }) as never);
}

const removeCalls = () =>
  vi.mocked(execFileSync).mock.calls.filter((call) => call[1]?.includes("rm"));

beforeEach(() => {
  vi.mocked(execFileSync).mockReset();
  delete process.env[STATE_ENV];
});

afterEach(() => {
  delete process.env[STATE_ENV];
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("cleanupManagedSettings (post step)", () => {
  it("removes the file a cancelled main step left behind", () => {
    saveOurState();
    diskHolds(OURS);

    cleanupManagedSettings();

    expect(removeCalls()).toEqual([
      ["/usr/bin/sudo", ["-n", "rm", "-f", MANAGED_SETTINGS_PATH], expect.anything()],
    ]);
  });

  it("leaves a file another run has written since", () => {
    saveOurState();
    diskHolds('{"hooks":"the other job"}');

    cleanupManagedSettings();

    expect(removeCalls()).toEqual([]);
  });

  it("does nothing when the main step already removed it", () => {
    saveOurState();
    diskHolds(undefined);

    cleanupManagedSettings();

    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("does nothing when the main step never installed one", () => {
    diskHolds(OURS);

    cleanupManagedSettings();

    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("only ever removes the managed settings path", () => {
    saveOurState(OURS, "/etc/passwd");
    diskHolds(OURS);

    cleanupManagedSettings();

    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("ignores malformed state", () => {
    process.env[STATE_ENV] = "not json";
    diskHolds(OURS);

    expect(() => cleanupManagedSettings()).not.toThrow();
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("does not fail the post step when sudo refuses", () => {
    saveOurState();
    diskHolds(OURS);
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error("sudo: a password is required");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(() => cleanupManagedSettings()).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("::warning::"));
  });
});

describe("removeManagedSettingsFile", () => {
  it("removes unconditionally without a digest", () => {
    diskHolds("whatever");
    expect(removeManagedSettingsFile(MANAGED_SETTINGS_PATH).outcome).toBe("removed");
    expect(removeCalls()).toHaveLength(1);
  });

  it("reports a foreign file and keeps it", () => {
    diskHolds("whatever");
    const result = removeManagedSettingsFile(MANAGED_SETTINGS_PATH, managedSettingsDigest(OURS));
    expect(result.outcome).toBe("foreign");
    expect(removeCalls()).toEqual([]);
  });

  it("still tries rm -f when the file cannot be read", () => {
    diskHolds(undefined);
    const result = removeManagedSettingsFile(MANAGED_SETTINGS_PATH, managedSettingsDigest(OURS));
    expect(result.outcome).toBe("removed");
  });
});
