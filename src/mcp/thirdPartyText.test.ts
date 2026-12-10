import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  noteModulesFetched,
  noteReadThirdPartyText,
  resetThirdPartyText,
  thirdPartyTextReason,
} from "#app/mcp/thirdPartyText";

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "arkwarden-3p-"));
  resetThirdPartyText();
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function fetchedModule(root: string): void {
  const dir = join(root, ".terraform", "modules", "vpc");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "hello");
  writeFileSync(join(root, ".terraform", "modules", "modules.json"), "{}");
}

describe("thirdPartyTextReason", () => {
  it("is undefined for a clean workspace", () => {
    expect(thirdPartyTextReason({}, cwd)).toBeUndefined();
  });

  it("keeps a reason a tool recorded", () => {
    const state: { thirdPartyTextReason?: string } = {};
    noteReadThirdPartyText(state, "a registry listing");
    expect(thirdPartyTextReason(state, cwd)).toMatch(/a registry listing/);
  });

  it("finds modules fetched into the workspace root", () => {
    fetchedModule(cwd);
    expect(thirdPartyTextReason({}, cwd)).toMatch(/terraform init/);
  });

  it("finds modules fetched into a nested root of a multi-root repository", () => {
    fetchedModule(join(cwd, "envs", "prod"));
    expect(thirdPartyTextReason({}, cwd)).toMatch(/terraform init/);
  });

  it("ignores a module cache that holds only the manifest", () => {
    mkdirSync(join(cwd, "envs", "dev", ".terraform", "modules"), { recursive: true });
    writeFileSync(join(cwd, "envs", "dev", ".terraform", "modules", "modules.json"), "{}");
    expect(thirdPartyTextReason({}, cwd)).toBeUndefined();
  });

  it("does not look inside node_modules or .git, and does not follow symlinks", () => {
    fetchedModule(join(cwd, "node_modules", "pkg"));
    fetchedModule(join(cwd, ".git", "x"));
    const outside = mkdtempSync(join(tmpdir(), "arkwarden-3p-out-"));
    try {
      fetchedModule(outside);
      symlinkSync(outside, join(cwd, "linked"));
      expect(thirdPartyTextReason({}, cwd)).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("remembers modules the engine's own init installed, even if the files were moved away", () => {
    // noteModulesFetched looks at the root it is given, right after init
    fetchedModule(join(cwd, "envs", "stage"));
    noteModulesFetched(join(cwd, "envs", "stage"));
    rmSync(join(cwd, "envs"), { recursive: true, force: true });
    expect(thirdPartyTextReason({}, cwd)).toMatch(/terraform init/);
  });

  it("does not note a root whose init installed no module", () => {
    mkdirSync(join(cwd, "envs", "stage", ".terraform"), { recursive: true });
    noteModulesFetched(join(cwd, "envs", "stage"));
    expect(thirdPartyTextReason({}, cwd)).toBeUndefined();
  });
});
