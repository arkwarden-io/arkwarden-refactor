import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxHost } from "@arkwarden/sandbox/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FEDERATION_ENV_NAMES, FEDERATION_TOKEN_FILE_ENV } from "#app/utils/federationEnvNames";

/**
 * The sandbox keeps one host per process, and two code paths start commands under it: the
 * agent's shell (and the hooks, Terraform's install step) through `src/mcp/sandboxHost.ts`,
 * and the scanners through `src/scan/index.ts`. Both must end on the same host, with the
 * scanner's settings and the agent shell's together, whichever loads first.
 */
const SHELL_PATH = "#app/mcp/shellTool";
const SCAN_ADAPTER = "#app/scan/index";

let tempDir: string;
beforeEach(() => {
  vi.resetModules();
  tempDir = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-one-host-")));
  vi.stubEnv("ARKWARDEN_TEMP_DIR", tempDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

async function currentHost(): Promise<SandboxHost> {
  return (await import("@arkwarden/sandbox/host")).getSandboxHost();
}

function expectUnion(
  host: SandboxHost,
  credentials: { names: readonly string[]; pointers: readonly string[] },
) {
  // what the agent's shell adds
  expect(credentials.names).toEqual(
    expect.arrayContaining([
      ...FEDERATION_ENV_NAMES,
      "ARKWARDEN_GITLAB_TOKEN",
      "VERTEX_SERVICE_ACCOUNT_JSON",
    ]),
  );
  expect(credentials.pointers).toEqual([FEDERATION_TOKEN_FILE_ENV]);
  expect(host.sealedPaths?.(tempDir)).toContain(join(tempDir, ".claude"));
  expect(host.hiddenPaths).toBeTypeOf("function");
  // what the scanner's base carries
  expect(host.label).toBe("arkwarden");
  expect(host.dataDirs).toEqual(["/var/lib/arkwarden"]);
  expect(host.tempDir()).toBe(tempDir);
  expect(host.networkOptOutHint).toContain("shell_network: open");
}

describe("one sandbox host for the agent's shell and the scanners", () => {
  it.each([
    ["the shell path first", [SHELL_PATH, SCAN_ADAPTER]],
    ["the scan adapter first", [SCAN_ADAPTER, SHELL_PATH]],
  ] as const)("binds a single host with the union of both settings, %s", async (_name, order) => {
    const hosts: SandboxHost[] = [];
    for (const path of order) {
      await import(/* @vite-ignore */ path);
      hosts.push(await currentHost());
    }
    expect(hosts[1]).toBe(hosts[0]);
    const { hostCredentialEnv } = await import("@arkwarden/sandbox/host");
    expectUnion(hosts[0] as SandboxHost, hostCredentialEnv());
  });

  it("starts the shell's network at the default allow-list, as the scanners' Terraform run sees it", async () => {
    await import(SCAN_ADAPTER);
    const { shellNetworkPolicy } = await import("@arkwarden/sandbox/network");
    const { DEFAULT_SHELL_NETWORK_HOSTS } = await import("#app/mcp/allowListDefaults");
    const policy = shellNetworkPolicy();
    expect(policy.mode).toBe("allowlist");
    expect(policy.hosts).toEqual([...DEFAULT_SHELL_NETWORK_HOSTS]);
  });
});
