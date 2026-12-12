import { describe, expect, it, vi } from "vitest";

// a runner with no fenced data dir (sudo cannot make one): the key must not land anywhere else
vi.mock("#app/utils/setup/fencedScratch", () => ({ fencedScratchDir: () => undefined }));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import { log } from "#app/utils/cli";
import { resolveModuleFetchEnv } from "#app/utils/setup/moduleFetch";

describe("resolveModuleFetchEnv without a fenced directory", () => {
  it("refuses the SSH key rather than writing it into the agent-readable run tmpdir", () => {
    const env = resolveModuleFetchEnv(
      { moduleFetchSshKey: "KEY" },
      { sshKeyDir: "/tmp/arkwarden-mcp-run" },
    );
    expect(env).toBeUndefined();
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining("module_fetch_ssh_key not used"),
    );
  });

  it("still gives the HTTPS token, which needs no file", () => {
    const env = resolveModuleFetchEnv(
      { moduleFetchToken: "tok", moduleFetchSshKey: "KEY" },
      { sshKeyDir: "/tmp/arkwarden-mcp-run" },
    );
    expect(env?.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(env?.GIT_SSH_COMMAND).toBeUndefined();
  });
});
