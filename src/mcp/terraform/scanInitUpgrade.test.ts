import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initUpgradeFor } from "#app/mcp/terraform/initUpgrade";

// Terraform is stubbed; what is observed is the argument list `init` is given.
const state = vi.hoisted(() => ({ inits: [] as string[][] }));

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  return {
    ...actual,
    runTfAsync: async (args: string[]) => {
      if (args[0] === "init") state.inits.push(args);
      return { status: 0, stdout: "{}", stderr: "", missing: false };
    },
  };
});

let dir: string;

beforeEach(() => {
  state.inits.length = 0;
  dir = mkdtempSync(join(tmpdir(), "iw-init-upgrade-"));
  mkdirSync(join(dir, "env/a"), { recursive: true });
  writeFileSync(
    join(dir, "env/a/main.tf"),
    'terraform {\n  required_providers {\n    aws = { source = "hashicorp/aws", version = "~> 6.0" }\n  }\n}\n',
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function validate(upgrade: boolean | undefined): Promise<void> {
  vi.resetModules();
  const { scanValidate, resetTerraformInitCache } = await import("#app/mcp/terraform/scanners");
  resetTerraformInitCache();
  await scanValidate(dir, undefined, upgrade);
}

describe("the engine's init under UpdateDependencies", () => {
  it("passes -upgrade, so the bumped constraint is judged on the versions it names", async () => {
    await validate(true);
    expect(state.inits).toHaveLength(1);
    expect(state.inits[0]).toEqual([
      "init",
      "-backend=false",
      "-input=false",
      "-no-color",
      "-upgrade",
    ]);
  });

  it("keeps the lock file for every other mode", async () => {
    await validate(false);
    await validate(undefined);
    expect(state.inits).toHaveLength(2);
    for (const args of state.inits) expect(args).not.toContain("-upgrade");
  });
});

describe("initUpgradeFor", () => {
  const ctx = (selectedMode?: string, mode?: string) => ({
    toolState: selectedMode === undefined ? {} : { selectedMode },
    payload: mode === undefined ? {} : { mode },
  });

  it("is on for the selected or the pinned UpdateDependencies mode only", () => {
    expect(initUpgradeFor(ctx("UpdateDependencies"))).toBe(true);
    expect(initUpgradeFor(ctx(undefined, "UpdateDependencies"))).toBe(true);
    for (const mode of ["Remediate", "Refactor", "ModernizeDeprecated", "TerraformCodeReview"]) {
      expect(initUpgradeFor(ctx(mode))).toBe(false);
    }
    expect(initUpgradeFor(ctx())).toBe(false);
  });
});
