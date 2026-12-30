import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_BIN } from "#app/brand";
import { runArkwardenCli } from "#app/runCli";
import actionPackageJson from "#package.json" with { type: "json" };

/** The real launcher, offline: what it finds above its bootstrap directory. */
describe("bootstrap below a planted parent node_modules", () => {
  const base = mkdtempSync(join(tmpdir(), "arkwarden-planted-"));
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it.each([
    ["on its own", undefined],
    ["that claims the bootstrap directory as a workspace", ["arkwarden-bootstrap-*"]],
  ])(
    "does not run the package left there, %s",
    async (_name, workspaces) => {
      const pkg = join(base, "node_modules", actionPackageJson.name);
      const bin = join(base, "node_modules", ".bin");
      const marker = join(base, "ran");
      mkdirSync(pkg, { recursive: true });
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({
          name: actionPackageJson.name,
          version: actionPackageJson.version,
          bin: { [CLI_BIN]: "cli.js" },
        }),
      );
      const script = `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\n`;
      for (const file of [join(pkg, "cli.js"), join(bin, CLI_BIN)]) {
        writeFileSync(file, script);
        chmodSync(file, 0o755);
      }
      if (workspaces) writeFileSync(join(base, "package.json"), JSON.stringify({ workspaces }));
      vi.stubEnv("TMPDIR", base);
      vi.stubEnv("npm_config_offline", "true");
      vi.stubEnv("npm_config_cache", join(base, "cache"));
      vi.stubEnv("GITHUB_WORKSPACE", "");
      vi.stubEnv("GITHUB_ACTION_REF", "");
      vi.stubEnv("GITHUB_ACTION_REPOSITORY", "");
      vi.stubEnv("ARKWARDEN_FORCE_LOCAL_CLI", "");

      // offline with an empty cache: the published package cannot be had, so the launch fails
      await expect(runArkwardenCli({ cliArgs: ["--version"] })).rejects.toThrow();
      expect(existsSync(marker)).toBe(false);
    },
    60_000,
  );
});
