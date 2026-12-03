import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Terraform is stubbed; what is observed is the plugin cache `init` is told about, and whether a
// directory is made for one. The sandbox replaces it with a cache of its own (see tfSandbox.ts), so
// a directory the engine makes, or one the workflow names, would only stay empty.
const state = vi.hoisted(() => ({
  sandboxed: true,
  initEnvs: [] as Array<Record<string, string> | undefined>,
}));

vi.mock("#app/mcp/terraform/tfSandbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/tfSandbox")>();
  return {
    ...actual,
    terraformRoute: (args: readonly string[]) =>
      state.sandboxed ? { kind: "sandbox", network: "shell" } : actual.terraformRoute(args),
  };
});

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  return {
    ...actual,
    runTfAsync: async (args: string[], _cwd: string, env?: Record<string, string>) => {
      if (args[0] === "init") state.initEnvs.push(env);
      return { status: 0, stdout: "{}", stderr: "", missing: false };
    },
  };
});

let root: string;
let dir: string;
let kept: string;

const pluginDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith("iw-tf-plugins-"));

async function validate(): Promise<void> {
  vi.resetModules();
  const { scanValidate, resetTerraformInitCache } = await import("#app/mcp/terraform/scanners");
  resetTerraformInitCache();
  await scanValidate(dir);
}

beforeEach(() => {
  state.initEnvs.length = 0;
  // a temp directory of its own: suites running in parallel make and remove "iw-tf-plugins-*" in the shared one,
  // which would show up in the listing taken before and after.
  root = mkdtempSync(join(tmpdir(), "iw-init-root-"));
  for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, root);
  dir = mkdtempSync(join(tmpdir(), "iw-init-cache-"));
  kept = join(dir, "kept-cache");
  mkdirSync(join(dir, "env/a"), { recursive: true });
  writeFileSync(
    join(dir, "env/a/main.tf"),
    'terraform {\n  required_providers {\n    aws = { source = "hashicorp/aws" }\n  }\n}\n',
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the plugin cache of init", () => {
  it("is the sandbox's own: no directory is made, and the workflow's is not used", async () => {
    vi.stubEnv("TF_PLUGIN_CACHE_DIR", kept);
    state.sandboxed = true;
    const before = pluginDirs();
    await validate();
    expect(state.initEnvs).toHaveLength(1);
    expect(state.initEnvs[0]).not.toHaveProperty("TF_PLUGIN_CACHE_DIR");
    expect(state.initEnvs[0]?.TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE).toBe("true");
    expect(pluginDirs()).toEqual(before);
    expect(() => readdirSync(kept)).toThrow();
  });

  it("is the workflow's, where init runs unsandboxed", async () => {
    vi.stubEnv("TF_PLUGIN_CACHE_DIR", kept);
    vi.stubEnv("CI", "false");
    state.sandboxed = false;
    await validate();
    expect(state.initEnvs[0]?.TF_PLUGIN_CACHE_DIR).toBe(kept);
    expect(readdirSync(kept)).toEqual([]);
  });

  it("is a directory of the engine's, removed on exit, where nothing names one and init runs unsandboxed", async () => {
    vi.stubEnv("TF_PLUGIN_CACHE_DIR", "");
    vi.stubEnv("CI", "false");
    state.sandboxed = false;
    await validate();
    const dirOfRun = state.initEnvs[0]?.TF_PLUGIN_CACHE_DIR ?? "";
    expect(dirOfRun).toContain("iw-tf-plugins-");
    expect(dirOfRun.startsWith(`${root}/`)).toBe(true);
    expect(pluginDirs()).toHaveLength(1);
  });
});
