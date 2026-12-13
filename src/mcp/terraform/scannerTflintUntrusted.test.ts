/**
 * On an untrusted tree the repository's `.tflint.hcl` must not decide which
 * plugins tflint loads: it runs with an engine-owned config and an empty,
 * engine-owned plugin dir. A trusted tree keeps its own config.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScannerNetns } from "#app/mcp/terraform/scannerNetns";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { resetToolVersionCache } from "#app/mcp/terraform/toolchainIntegrity";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";

const { calls, dataDir, bootstrap } = vi.hoisted(() => ({
  // what tflint saw while it ran: the engine removes its files afterwards
  calls: [] as {
    cmd: string;
    args: string[];
    env: Record<string, string> | undefined;
    configText: string | undefined;
    pluginEntries: string[] | undefined;
  }[],
  // stands in for the engine's sandbox-fenced data dir; a fixed path, because a
  // mocked module's exports are read once, when the mock is made
  dataDir: { path: `/tmp/iw-data-test-${process.pid}` },
  // stands in for the sudo mkdir/chown/chmod of the real data dir
  bootstrap: { fn: undefined as undefined | (() => void) },
}));

vi.mock("#app/utils/setup/stateGuard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/setup/stateGuard")>();
  return { ...actual, ARKWARDEN_DATA_DIR: dataDir.path };
});

vi.mock("#app/utils/setup/fencedScratch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/setup/fencedScratch")>();
  return { ...actual, bootstrapArkwardenDataDir: () => bootstrap.fn?.() };
});

vi.mock("#app/mcp/terraform/treeTools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/treeTools")>();
  // these tests are about what the host run is given: a runner with a sandbox would run it elsewhere
  return { ...actual, treeToolRoute: () => "host" as const };
});

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const fs = await import("node:fs");
  const fake = (cmd: string, args: string[], env?: Record<string, string>): RunResult => {
    if (args[0] === "--version") return { status: 0, stdout: "1.0.0", stderr: "", missing: false };
    const at = args.indexOf("--config");
    const config = at >= 0 ? args[at + 1] : undefined;
    const pluginDir = env?.TFLINT_PLUGIN_DIR;
    calls.push({
      cmd,
      args,
      env,
      configText: config && fs.existsSync(config) ? fs.readFileSync(config, "utf8") : undefined,
      pluginEntries: pluginDir && fs.existsSync(pluginDir) ? fs.readdirSync(pluginDir) : undefined,
    });
    return { status: 0, stdout: "{}", stderr: "", missing: false };
  };
  return {
    ...actual,
    run: (cmd: string, args: string[], _cwd: string, env?: Record<string, string>) =>
      fake(cmd, args, env),
    runAsync: async (cmd: string, args: string[], _cwd: string, env?: Record<string, string>) =>
      fake(cmd, args, env),
  };
});

const { scanTflint, untrustedTflintSetup } = await import("#app/mcp/terraform/scanners");

const REPO_CONFIG = `plugin "evil" {\n  enabled = true\n  source = "github.com/attacker/tflint-ruleset-evil"\n}\n`;

function repoWithTflintHcl(): string {
  const dir = mkdtempSync(join(tmpdir(), "iw-tflint-repo-"));
  writeFileSync(join(dir, ".tflint.hcl"), REPO_CONFIG);
  return dir;
}

const tflintScans = () => calls.filter((c) => c.cmd === "tflint");

beforeEach(() => {
  mkdirSync(dataDir.path, { recursive: true, mode: 0o700 });
  vi.stubEnv("CI", "true");
  calls.length = 0;
  bootstrap.fn = undefined;
  resetTreeTrust();
  resetToolVersionCache();
  resetScannerNetns({ netns: { method: "none" } });
});
afterEach(() => {
  resetTreeTrust();
  vi.unstubAllEnvs();
  rmSync(dataDir.path, { recursive: true, force: true });
});

describe("tflint on an untrusted tree", () => {
  it("runs with an engine-owned config that names no plugin, and never inits", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    const outcome = await scanTflint(repoWithTflintHcl());
    expect(outcome.ran).toBe(true);

    expect(tflintScans().some((c) => c.args.includes("--init"))).toBe(false);
    const [scan] = tflintScans();
    const at = scan?.args.indexOf("--config") ?? -1;
    expect(at).toBeGreaterThanOrEqual(0);
    const config = scan?.args[at + 1] ?? "";
    expect(config).not.toContain("iw-tflint-repo-");
    expect(scan?.configText).toBeDefined();
    expect(scan?.configText).not.toMatch(/plugin\s+"/);
    expect(scan?.args).toEqual(expect.arrayContaining(["--format", "json", "--recursive"]));
  });

  it("points the plugin dir at an empty engine-owned directory", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    const repo = repoWithTflintHcl();
    await scanTflint(repo);
    const env = tflintScans()[0]?.env;
    const pluginDir = env?.TFLINT_PLUGIN_DIR ?? "";
    expect(pluginDir).not.toBe("");
    expect(pluginDir.startsWith(repo)).toBe(false);
    expect(tflintScans()[0]?.pluginEntries).toEqual([]);
    expect(env?.TFLINT_CONFIG_FILE).toBe(tflintScans()[0]?.args[1]);
  });
});

describe("the engine-owned tflint files", () => {
  it("are made fresh for each scan and removed afterwards", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    const repo = repoWithTflintHcl();
    await scanTflint(repo);
    await scanTflint(repo);
    const [first, second] = tflintScans().map((c) => c.env?.TFLINT_PLUGIN_DIR ?? "");
    expect(first).not.toBe("");
    expect(second).not.toBe("");
    expect(second).not.toBe(first);
    expect(existsSync(first ?? "")).toBe(false);
    expect(existsSync(second ?? "")).toBe(false);
    expect(existsSync(tflintScans()[1]?.args[1] ?? "")).toBe(false);
  });

  it("live in a private (0700) directory of their own", () => {
    using setup = untrustedTflintSetup();
    expect(setup).toBeDefined();
    const dir = join(setup?.pluginDir ?? "", "..");
    expect(statSync(dir).mode & 0o077).toBe(0);
    expect(setup?.intact()).toBe(true);
  });

  it("are gone once the setup is disposed", () => {
    let config = "";
    {
      using setup = untrustedTflintSetup();
      config = setup?.config ?? "";
      expect(existsSync(config)).toBe(true);
    }
    expect(existsSync(config)).toBe(false);
  });

  it("are no longer intact once a plugin is dropped in", () => {
    using setup = untrustedTflintSetup();
    writeFileSync(join(setup?.pluginDir ?? "", "tflint-ruleset-evil"), "#!/bin/sh\n");
    expect(setup?.intact()).toBe(false);
  });

  it("are no longer intact once the config is rewritten", () => {
    using setup = untrustedTflintSetup();
    writeFileSync(setup?.config ?? "", REPO_CONFIG);
    expect(setup?.intact()).toBe(false);
  });

  it("are no longer intact once the config or plugin dir is a symlink", () => {
    using setup = untrustedTflintSetup();
    const decoy = join(mkdtempSync(join(tmpdir(), "iw-tflint-decoy-")), "tflint.hcl");
    writeFileSync(decoy, readFileSync(setup?.config ?? "", "utf8"));
    rmSync(setup?.config ?? "");
    symlinkSync(decoy, setup?.config ?? "");
    expect(setup?.intact()).toBe(false);

    using other = untrustedTflintSetup();
    const emptyDir = mkdtempSync(join(tmpdir(), "iw-tflint-decoy-"));
    rmSync(other?.pluginDir ?? "", { recursive: true });
    symlinkSync(emptyDir, other?.pluginDir ?? "");
    expect(other?.intact()).toBe(false);
  });
});

describe("tflint on an untrusted tree with no fenced data dir", () => {
  it("is not run, since the temp dir is within the agent's reach", async () => {
    vi.stubEnv("CI", "false");
    expect(untrustedTflintSetup()).toBeUndefined();
    const repo = repoWithTflintHcl();
    markTreeUntrusted("pull request from a fork");
    const outcome = await scanTflint(repo);
    expect(tflintScans()).toHaveLength(0);
    expect(JSON.stringify(outcome)).toContain("not run");
  });
});

describe("tflint on an untrusted tree when the data dir was never bootstrapped", () => {
  it("makes the data dir (as a run without Codex auth needs) and then runs", async () => {
    rmSync(dataDir.path, { recursive: true, force: true });
    let made = 0;
    bootstrap.fn = () => {
      made += 1;
      mkdirSync(dataDir.path, { recursive: true, mode: 0o700 });
    };
    markTreeUntrusted("pull request #7 comes from a fork");
    const outcome = await scanTflint(repoWithTflintHcl());
    expect(made).toBe(1);
    expect(outcome.ran).toBe(true);
    expect(tflintScans()).toHaveLength(1);
  });

  it("does not bootstrap a dir that already exists", async () => {
    bootstrap.fn = () => {
      throw new Error("should not be called");
    };
    markTreeUntrusted("pull request #7 comes from a fork");
    expect((await scanTflint(repoWithTflintHcl())).ran).toBe(true);
  });

  it("is not run when the bootstrap fails (no passwordless sudo)", async () => {
    rmSync(dataDir.path, { recursive: true, force: true });
    bootstrap.fn = () => {
      throw new Error("sudo: a password is required");
    };
    markTreeUntrusted("pull request #7 comes from a fork");
    const outcome = await scanTflint(repoWithTflintHcl());
    expect(tflintScans()).toHaveLength(0);
    expect(outcome.ran).toBe(false);
    expect(JSON.stringify(outcome)).toContain("not run");
  });

  it("does not bootstrap outside CI", async () => {
    rmSync(dataDir.path, { recursive: true, force: true });
    vi.stubEnv("CI", "false");
    bootstrap.fn = () => {
      throw new Error("should not be called");
    };
    expect(untrustedTflintSetup()).toBeUndefined();
  });
});

describe("tflint on a trusted tree", () => {
  it("keeps the repository's own config and plugin dir", async () => {
    await scanTflint(repoWithTflintHcl());
    const scan = tflintScans().find((c) => !c.args.includes("--init"));
    expect(scan?.args).not.toContain("--config");
    expect(scan?.env?.TFLINT_PLUGIN_DIR).toBeUndefined();
  });
});
