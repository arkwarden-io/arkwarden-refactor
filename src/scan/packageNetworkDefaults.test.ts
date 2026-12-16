import { describe, expect, it } from "vitest";
import { DEFAULT_SHELL_NETWORK_HOSTS } from "#app/mcp/allowListDefaults";

// This file never loads this Action's own host (`#app/mcp/sandboxHost`), so the package binds
// the defaults it ships. The scanner's Terraform and Checkov runs read the package's list and the
// agent's shell reads this Action's: a host one has and the other lacks would let a command reach
// it in one sandbox and not the other.

describe("the shell network defaults", () => {
  it("are the ones @arkwarden/scan binds for its own sandbox", async () => {
    const { installScanSandbox } = await import("#app/scan/host");
    installScanSandbox();
    const { shellNetworkPolicy } = await import("@arkwarden/sandbox/network");
    const policy = shellNetworkPolicy();
    expect(policy.mode).toBe("allowlist");
    expect(policy.extra).toEqual([]);
    expect([...policy.hosts].sort()).toEqual([...DEFAULT_SHELL_NETWORK_HOSTS].sort());
  });
});
