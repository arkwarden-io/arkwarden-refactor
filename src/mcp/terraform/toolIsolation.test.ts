// A tool that is given a credential and evaluates the checked-out tree (infracost) runs in the
// sandbox with a home of its own and a PATH of its own, so nothing the agent planted in the
// shell's home (`~/.gitconfig`, `~/.config/<tool>`) or on a writable PATH entry runs with the key.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareToolIsolation } from "#app/mcp/terraform/toolIsolation";
import { TRUSTED_DIRS } from "#app/utils/trustedBinary";

let tempDir: string;
let outside: string;

function install(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\n");
  chmodSync(file, 0o755);
  return file;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "iw-isolation-temp-"));
  outside = mkdtempSync(join(tmpdir(), "iw-isolation-bin-"));
  vi.stubEnv("ARKWARDEN_TEMP_DIR", tempDir);
  vi.stubEnv("GITHUB_WORKSPACE", "/work/repo");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function ready(cmd = "infracost") {
  const prepared = prepareToolIsolation(cmd);
  if (!("isolation" in prepared)) throw new Error(`not prepared: ${prepared.result.stderr}`);
  return prepared.isolation;
}

describe("prepareToolIsolation", () => {
  it("limits PATH to the root-owned system directories and the tool's own directory", () => {
    install(outside, "infracost");
    // a writable entry ahead of it, and a shim of the same name inside the run's temp dir
    install(join(tempDir, "shims"), "infracost");
    vi.stubEnv(
      "PATH",
      `${join(tempDir, "shims")}:/work/repo/node_modules/.bin:${outside}:/usr/bin`,
    );
    const isolation = ready();
    expect(isolation.path.split(":")).toEqual([...TRUSTED_DIRS, outside]);
    isolation.dispose();
  });

  it("gives a home of its own: a new 0700 directory in the run's temp dir, gone after dispose", () => {
    install(outside, "infracost");
    vi.stubEnv("PATH", `${outside}:/usr/bin`);
    const first = ready();
    const second = ready();
    expect(first.home).not.toBe(second.home);
    expect(first.home.startsWith(tempDir)).toBe(true);
    expect(statSync(first.home).mode & 0o777).toBe(0o700);
    first.dispose();
    first.dispose();
    expect(() => statSync(first.home)).toThrow();
    expect(statSync(second.home).isDirectory()).toBe(true);
    second.dispose();
  });

  it("does not find a tool that only a directory the agent can write has", () => {
    install(join(tempDir, "shims"), "infracost");
    vi.stubEnv("PATH", `${join(tempDir, "shims")}:/usr/bin`);
    const prepared = prepareToolIsolation("infracost");
    expect(prepared).toMatchObject({ result: { status: -1, missing: true } });
    expect(JSON.stringify(prepared)).toContain("not found on PATH");
  });

  it("is not run, rather than run with a shared home, where the private one cannot be made", () => {
    install(outside, "infracost");
    vi.stubEnv("PATH", `${outside}:/usr/bin`);
    vi.stubEnv("ARKWARDEN_TEMP_DIR", join(tempDir, "does", "not", "exist"));
    const prepared = prepareToolIsolation("infracost");
    expect(prepared).toMatchObject({ result: { status: -1, missing: false, refused: true } });
    expect(JSON.stringify(prepared)).toContain("not run");
  });
});
